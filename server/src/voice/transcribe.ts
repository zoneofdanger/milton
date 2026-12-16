// One recording's transcription (docs/voice.md): each track is decoded, gated
// for speech (a silent track is never sent), cut into windows of at most 25
// minutes, transcribed, and its speakers stitched across windows. The mic is
// always the person who recorded; on a dual-track call, mic speech the system
// track overlapped is tagged as bleed.
import { decodeFlac } from "@milton/voice/flac-codec";
import { encodeFlacVerbatim } from "@milton/voice/flac-codec";
import {
  detectSpeech,
  overlapTags,
  planWindows,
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

export async function transcribeRecording(
  deps: {
    gcs: GcsClient;
    provider: TranscriptionProvider;
    signal?: AbortSignal;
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
  // The system track first: its bleed tags are kept, its samples dropped,
  // before the mic is decoded, so at most one track's samples are held.
  const order = [...recording.tracks].sort((a, b) =>
    a.role === b.role ? 0 : a.role === "system" ? -1 : 1,
  );
  let bleedTags: boolean[] | undefined;
  for (const track of order) {
    let pcm: Int16Array | undefined = decodeFlac(
      await deps.gcs.read(track.object),
    );
    const durationMs = Math.floor(pcm.length / SAMPLES_PER_MS);
    if (track.role === "system" && recording.captureMode === "dual_track")
      bleedTags = overlapTags(pcm);
    const gate = detectSpeech(pcm);
    if (!gate.hasSpeech) continue;
    const windows = planWindows(durationMs, gate.regions);
    const heard: {
      window: (typeof windows)[number];
      utterances: TranscribedUtterance[];
    }[] = [];
    let trackSeconds = 0;
    for (const [n, w] of windows.entries()) {
      if (!w.hasSpeech) {
        heard.push({ window: w, utterances: [] });
        continue;
      }
      // A whole track in one window is sent as uploaded; a window of a
      // longer one is written as its own file for the provider to read.
      const whole = w.startMs === 0 && w.endMs >= durationMs;
      const object = whole
        ? track.object
        : sttRawObject(recording.userId, recording.recordingId, track.role, n);
      if (!whole)
        await deps.gcs.write(
          object,
          encodeFlacVerbatim(
            pcm.subarray(w.startMs * SAMPLES_PER_MS, w.endMs * SAMPLES_PER_MS),
          ),
        );
      try {
        const transcript = await deps.provider.transcribeTrack({
          audio: { kind: "gcs", uri: deps.gcs.uri(object) },
          mimeType: "audio/flac",
          trackRole: track.role,
          durationMs: w.endMs - w.startMs,
          offsetMs: w.startMs,
          speechRegions: gate.regions,
          signal: deps.signal,
        });
        heard.push({ window: w, utterances: transcript.utterances });
        trackSeconds += transcript.audioSeconds;
      } finally {
        if (!whole) await deps.gcs.deleteObject(object).catch(() => {});
      }
    }
    pcm = undefined;
    result.gemini_seconds += trackSeconds;
    result.billed_seconds = Math.max(result.billed_seconds, trackSeconds);
    const utterances = stitchSpeakers(heard).filter((u) => u.text.trim());
    if (track.role === "mic") {
      if (!utterances.length) continue;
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
  }
  result.segments.sort(
    (a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms,
  );
  return result;
}
