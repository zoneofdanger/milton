// One recording's transcription (docs/voice.md): each track is checked against
// what finalize recorded, decoded, gated for speech (a silent track is never
// sent) and cut into windows of at most 25 minutes; both tracks' windows are
// transcribed a few at a time in one pool, and each track's speakers stitched
// across its windows. Then every track's utterances are split into turns at
// word-time silences (where another track spoke, or a long pause). The mic is
// always the person who recorded; on a dual-track call, mic turns the system
// track overlapped are tagged as bleed. Each window's transcript is kept under
// stt-raw/ as it returns, so a retry re-uses it instead of paying again.
import { createHash } from "node:crypto";
import { z } from "zod";
import { FlacError, parseFlac } from "@milton/voice/flac";
import { decodeFlac, encodeFlacVerbatim } from "@milton/voice/flac-codec";
import {
  detectSpeech,
  overlapTags,
  planWindows,
  splitTurns,
  stitchSpeakers,
  tagBleed,
  type TranscribeWindow,
} from "@milton/voice/stt/energy-gate";
import type {
  TranscribedUtterance,
  TranscriptionProvider,
} from "@milton/voice/stt/provider";
import {
  SAMPLE_RATE_HZ,
  type CaptureMode,
  type TimeRange,
} from "@milton/voice/types";
import { sttRawObject, sttResultObject, type GcsClient } from "./gcs";
import type { AudioTrack, TranscriptResult } from "./store";

const SAMPLES_PER_MS = SAMPLE_RATE_HZ / 1000;
/** Windows transcribed at once, both tracks' windows in one pool. A 4-hour
 * track is about 10 windows when its cuts fall near the 25-minute bound, and
 * up to about 20 when every cut comes at the first pause past half a window,
 * so a 4-hour dual-track call is 20 to 40 windows: 5 to 10 rounds of provider
 * calls. Whether that finishes inside the stage's 840 s has not been
 * measured: no call that long has been run. Four keeps memory bounded (each
 * window in flight holds about 96 MB, below) and Vertex AI's per-minute
 * request rate low. */
export const WINDOW_CONCURRENCY = 4;

/** A window's kept transcript, as stored under stt-raw/ (sttResultObject). */
const keptWindow = z.strictObject({
  v: z.literal(1),
  audioSeconds: z.number().min(0),
  utterances: z.array(
    z.strictObject({
      speakerLabel: z.string(),
      startMs: z.number(),
      endMs: z.number(),
      text: z.string(),
      words: z.array(
        z.strictObject({
          text: z.string(),
          startMs: z.number(),
          endMs: z.number(),
        }),
      ),
    }),
  ),
});
type KeptWindow = z.infer<typeof keptWindow>;

/** A window's kept transcript, or undefined when there is none or it cannot
 * be read (gone to the bucket's one-day rule meanwhile, or damaged): then the
 * window is transcribed again. Its text is never logged. */
async function readKept(gcs: GcsClient, object: string, signal: AbortSignal) {
  try {
    if (!(await gcs.head(object, { signal }))) return undefined;
    const bytes = await gcs.read(object, { signal });
    const parsed = keptWindow.safeParse(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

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
     * period counts what was spent even if the stage later fails. A throw
     * here fails the window and throws its paid transcript away, so the
     * worker's retries a failed write and never throws (USAGE_WRITE_TRIES). */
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
  // Each track is read, checked and decoded in turn, the system track first
  // (its bleed tags come from its samples), and then every window of both
  // tracks goes through one pool. Memory, against the worker's 4 GiB: a
  // 4-hour track is 230.4 million 16-bit samples, about 460 MB, and both
  // tracks' samples are held while the pool runs (about 920 MB). A track's
  // file (at most about 484 MB) is held beside its samples only while it
  // decodes, and its read may hold the bytes twice for a moment as the body
  // is joined; so the peak is reading and decoding the second track beside
  // the first's samples, about 1.4 GB. Each window in flight holds its
  // verbatim FLAC (25 minutes, about 48 MB) and the copy its upload sends,
  // about 96 MB, so four add about 400 MB to the 920. Arithmetic from the
  // formats, not a measurement.
  const order = [...recording.tracks].sort((a, b) =>
    a.role === b.role ? 0 : a.role === "system" ? -1 : 1,
  );
  let bleedTags: boolean[] | undefined;
  const planned: {
    role: AudioTrack["role"];
    object: string;
    pcm: Int16Array;
    /** SHA-256 of the file as read: a kept window matches these bytes only. */
    hash: string;
    durationMs: number;
    regions: TimeRange[];
    windows: TranscribeWindow[];
    /** Provider seconds of every window, kept ones included: what the
     * recording's reservation settles on. */
    seconds: number;
    /** Provider seconds paid in this run: kept windows cost nothing. */
    spent: number;
  }[] = [];
  for (const track of order) {
    // A recording deleted meanwhile has no audio left to read.
    await ensureActive();
    // The bytes finalize verified, or nothing: checked before decoding. The
    // file is let go once decoded, before the next track is read.
    let flac: Uint8Array | undefined = await deps.gcs.read(track.object, {
      signal: deps.signal,
    });
    if (flac.byteLength !== track.bytes) throw new FlacError("truncated");
    if (parseFlac(flac).durationMs !== track.duration_ms)
      throw new FlacError("unsupported_format");
    const hash = createHash("sha256").update(flac).digest("hex");
    const pcm = decodeFlac(flac);
    flac = undefined;
    const durationMs = Math.floor(pcm.length / SAMPLES_PER_MS);
    if (track.role === "system" && recording.captureMode === "dual_track")
      bleedTags = overlapTags(pcm);
    const gate = detectSpeech(pcm);
    // A silent track is never sent; its samples are let go here.
    if (!gate.hasSpeech) continue;
    planned.push({
      role: track.role,
      object: track.object,
      pcm,
      hash,
      durationMs,
      regions: gate.regions,
      windows: planWindows(durationMs, gate.regions),
      seconds: 0,
      spent: 0,
    });
  }
  const jobs = planned.flatMap((p, t) =>
    p.windows.flatMap((w, n) => (w.hasSpeech ? [{ t, n }] : [])),
  );
  const one = async (
    j: number,
    signal: AbortSignal,
  ): Promise<TranscribedUtterance[]> => {
    const { t, n } = jobs[j]!;
    const track = planned[t]!;
    const w = track.windows[n]!;
    // The same file, provider and window bounds: nothing else may match.
    const kept = sttResultObject(
      recording.userId,
      recording.recordingId,
      track.role,
      n,
      createHash("sha256")
        .update(`${track.hash}\n${deps.provider.id}\n${w.startMs}\n${w.endMs}`)
        .digest("hex")
        .slice(0, 32),
    );
    const reused = await readKept(deps.gcs, kept, signal);
    if (reused) {
      // Paid and counted on an earlier try: no provider call, no usage.
      track.seconds += reused.audioSeconds;
      return reused.utterances;
    }
    // A whole track in one window is sent as uploaded; a window of a
    // longer one is written as its own file for the provider to read.
    const whole = w.startMs === 0 && w.endMs >= track.durationMs;
    const object = whole
      ? track.object
      : sttRawObject(recording.userId, recording.recordingId, track.role, n);
    try {
      if (!whole) {
        await ensureActive();
        await deps.gcs.write(
          object,
          encodeFlacVerbatim(
            track.pcm.subarray(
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
        speechRegions: track.regions,
        signal,
      });
      track.seconds += transcript.audioSeconds;
      track.spent += transcript.audioSeconds;
      // Kept before anything else can fail, so a later failure (another
      // window, a usage write, the publish) does not throw this one away. A
      // failed write only means a retry pays for this window again.
      const body: KeptWindow = {
        v: 1,
        audioSeconds: transcript.audioSeconds,
        utterances: transcript.utterances,
      };
      await deps.gcs
        .write(kept, new TextEncoder().encode(JSON.stringify(body)), {
          signal,
          contentType: "application/json",
        })
        .catch(() => {});
      await deps.onProviderUsage?.(transcript.audioSeconds);
      return transcript.utterances;
    } finally {
      if (!whole) await deps.gcs.deleteObject(object).catch(() => {});
    }
  };
  const heard = await inPool(
    jobs.length,
    deps.concurrency ?? WINDOW_CONCURRENCY,
    one,
    deps.signal,
  );
  const byWindow = planned.map((p) =>
    p.windows.map((): TranscribedUtterance[] => []),
  );
  jobs.forEach(({ t, n }, j) => (byWindow[t]![n] = heard[j]!));
  const heardByTrack = planned.map((track, t) => {
    result.gemini_seconds += track.spent;
    result.billed_seconds = Math.max(result.billed_seconds, track.seconds);
    return {
      role: track.role,
      utterances: stitchSpeakers(
        byWindow[t]!.map((utterances, n) => ({
          window: track.windows[n]!,
          utterances,
        })),
      ).filter((u) => u.text.trim()),
    };
  });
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
