// One recording's transcription (docs/voice.md): each track is checked against
// what finalize recorded, decoded, gated for speech (a silent track is never
// sent), cut into windows of at most 25 minutes, transcribed a few windows at
// a time, and its speakers stitched across windows. Then every track's
// utterances are split into turns at word-time silences (where another track
// spoke, or a long pause). The mic is always the person who recorded; on a
// dual-track call, mic turns the system track overlapped are tagged as bleed.
import { FlacError, parseFlac } from "@milton/voice/flac";
import { decodeFlac, encodeFlacVerbatim } from "@milton/voice/flac-codec";
import {
  detectSpeech,
  overlapTags,
  planWindows,
  splitTurns,
  stitchSpeakers,
  tagBleed,
} from "@milton/voice/stt/energy-gate";
import type {
  TranscribedUtterance,
  TranscriptionProvider,
} from "@milton/voice/stt/provider";
import { SAMPLE_RATE_HZ, type CaptureMode } from "@milton/voice/types";
import { sttRawObject, type GcsClient } from "./gcs";
import type { AudioTrack, TranscriptResult } from "./store";

const SAMPLES_PER_MS = SAMPLE_RATE_HZ / 1000;
/** Windows transcribed at once: a 4-hour dual-track call (20 windows) then
 * needs 5 rounds of provider calls, well inside the stage's 840 s. */
export const WINDOW_CONCURRENCY = 4;

/** The stage's lease stopped holding (the recording was deleted, the account
 * began closing, or another stage took over): nothing more is spent. */
export class LeaseLostError extends Error {
  constructor() {
    super("lease_lost");
    this.name = "LeaseLostError";
  }
}

export async function transcribeRecording(
  deps: {
    gcs: GcsClient;
    provider: TranscriptionProvider;
    signal?: AbortSignal;
    /** Whether the stage's lease still holds; asked before every window
     * written and every provider call. */
    verifyActive?: () => Promise<boolean>;
    /** Called with each provider call's audio seconds as it returns, so the
     * period counts what was spent even if the stage later fails. */
    onProviderUsage?: (audioSeconds: number) => Promise<void>;
    concurrency?: number;
  },
  recording: {
    userId: string;
    recordingId: string;
    captureMode: CaptureMode;
    tracks: AudioTrack[];
  },
): Promise<TranscriptResult> {
  const result: TranscriptResult = {
    speakers: [],
    segments: [],
    billed_seconds: 0,
    gemini_seconds: 0,
  };
  const ensureActive = async () => {
    if (deps.verifyActive && !(await deps.verifyActive()))
      throw new LeaseLostError();
  };
  // The system track first: its bleed tags are kept, its samples dropped,
  // before the mic is decoded, so at most one track's samples are held.
  const order = [...recording.tracks].sort((a, b) =>
    a.role === b.role ? 0 : a.role === "system" ? -1 : 1,
  );
  let bleedTags: boolean[] | undefined;
  const heardByTrack: {
    role: AudioTrack["role"];
    utterances: TranscribedUtterance[];
  }[] = [];
  for (const track of order) {
    // A recording deleted meanwhile has no audio left to read.
    await ensureActive();
    // The bytes finalize verified, or nothing: checked before decoding, and
    // the FLAC released before the windows are cut, so the file and its
    // samples are never both held.
    let flac: Uint8Array | undefined = await deps.gcs.read(track.object, {
      signal: deps.signal,
    });
    if (flac.byteLength !== track.bytes) throw new FlacError("truncated");
    if (parseFlac(flac).durationMs !== track.duration_ms)
      throw new FlacError("unsupported_format");
    const pcm = decodeFlac(flac);
    flac = undefined;
    const durationMs = Math.floor(pcm.length / SAMPLES_PER_MS);
    if (track.role === "system" && recording.captureMode === "dual_track")
      bleedTags = overlapTags(pcm);
    const gate = detectSpeech(pcm);
    if (!gate.hasSpeech) continue;
    const windows = planWindows(durationMs, gate.regions);
    let trackSeconds = 0;
    const one = async (
      n: number,
      signal: AbortSignal,
    ): Promise<TranscribedUtterance[]> => {
      const w = windows[n]!;
      if (!w.hasSpeech) return [];
      // A whole track in one window is sent as uploaded; a window of a
      // longer one is written as its own file for the provider to read.
      const whole = w.startMs === 0 && w.endMs >= durationMs;
      const object = whole
        ? track.object
        : sttRawObject(recording.userId, recording.recordingId, track.role, n);
      try {
        if (!whole) {
          await ensureActive();
          await deps.gcs.write(
            object,
            encodeFlacVerbatim(
              pcm.subarray(
                w.startMs * SAMPLES_PER_MS,
                w.endMs * SAMPLES_PER_MS,
              ),
            ),
            { signal },
          );
        }
        await ensureActive();
        const transcript = await deps.provider.transcribeTrack({
          audio: { kind: "gcs", uri: deps.gcs.uri(object) },
          mimeType: "audio/flac",
          trackRole: track.role,
          durationMs: w.endMs - w.startMs,
          offsetMs: w.startMs,
          speechRegions: gate.regions,
          signal,
        });
        trackSeconds += transcript.audioSeconds;
        await deps.onProviderUsage?.(transcript.audioSeconds);
        return transcript.utterances;
      } finally {
        if (!whole) await deps.gcs.deleteObject(object).catch(() => {});
      }
    };
    const heard = await inPool(
      windows.length,
      deps.concurrency ?? WINDOW_CONCURRENCY,
      one,
      deps.signal,
    );
    result.gemini_seconds += trackSeconds;
    result.billed_seconds = Math.max(result.billed_seconds, trackSeconds);
    heardByTrack.push({
      role: track.role,
      utterances: stitchSpeakers(
        heard.map((utterances, n) => ({
          window: windows[n]!,
          utterances,
        })),
      ).filter((u) => u.text.trim()),
    });
  }
  // Turns are split once every track is stitched, since a split on one track
  // depends on when the others spoke. Bleed is tagged after, on each piece:
  // tagging asks whether half a range lies under system audio, and a 52 s
  // mic block spanning both parties' turns would be judged as a whole, its
  // own speech and any picked-up remote speech averaged together. Tagged
  // per turn, a piece the person said while the system was quiet is kept
  // and a piece the mic heard from the system is suppressed. The split reads
  // only words, so the order never changes where a split falls.
  const turns = splitTurns(heardByTrack.map((t) => t.utterances));
  heardByTrack.forEach(({ role }, k) => {
    const utterances = turns[k]!.filter((u) => u.text.trim());
    if (role === "mic") {
      if (!utterances.length) return;
      result.speakers.push({ key: "mic", raw_label: "self", role: "self" });
      const bleed = bleedTags
        ? tagBleed(utterances, bleedTags)
        : utterances.map(() => false);
      utterances.forEach((u, i) =>
        result.segments.push({
          speaker: "mic",
          start_ms: u.startMs,
          end_ms: u.endMs,
          text: u.text,
          bleed_suppressed: bleed[i]!,
        }),
      );
    } else {
      for (const label of new Set(utterances.map((u) => u.speakerLabel)))
        result.speakers.push({
          key: `system:${label}`,
          raw_label: label,
          role: "remote",
        });
      for (const u of utterances)
        result.segments.push({
          speaker: `system:${u.speakerLabel}`,
          start_ms: u.startMs,
          end_ms: u.endMs,
          text: u.text,
          bleed_suppressed: false,
        });
    }
  });
  // Both tracks' turns, interleaved by when they began.
  result.segments.sort(
    (a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms,
  );
  return result;
}

/** Runs `work` for 0..count-1, at most `limit` at once, in order of index.
 * The first failure stops new work and aborts the rest through their signal;
 * it is thrown once everything started has settled (and cleaned up). */
async function inPool<T>(
  count: number,
  limit: number,
  work: (n: number, signal: AbortSignal) => Promise<T>,
  outer?: AbortSignal,
): Promise<T[]> {
  const stop = new AbortController();
  const signal = outer ? AbortSignal.any([outer, stop.signal]) : stop.signal;
  const out: T[] = new Array(count);
  let next = 0;
  let failed = false;
  let failure: unknown;
  const runner = async () => {
    while (!failed && next < count) {
      const n = next++;
      try {
        out[n] = await work(n, signal);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
          stop.abort();
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, count)) }, runner),
  );
  if (failed) throw failure;
  return out;
}
