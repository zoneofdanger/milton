// The speech-to-text seam: one track in, timed diarized utterances and billed
// audio seconds out. Milton's only provider is Vertex AI
// gemini-3.5-transcribe (gemini-transcribe.ts); another would be a new module
// behind the same interface.
import type { TimeRange, TrackRole } from "../types.ts";

/** Where a track's audio is: a Cloud Storage object the provider reads. */
export type AudioSource = { uri: string };

export interface TranscribeTrackInput {
  audio: AudioSource;
  mimeType: "audio/flac";
  trackRole: TrackRole;
  /** Length of this audio, which may be one window of a longer track. */
  durationMs: number;
  /** Where this audio starts in the whole track; results are shifted by it. */
  offsetMs: number;
  /** Speech regions from the energy gate, in whole-track time. */
  speechRegions: readonly TimeRange[];
  signal?: AbortSignal;
}

export interface TranscribedWord {
  text: string;
  startMs: number;
  endMs: number;
}

/** One utterance, in whole-track time. Labels are the provider's, unique only
 * within one request; stitchSpeakers makes them unique across a track. */
export interface TranscribedUtterance {
  speakerLabel: string;
  startMs: number;
  endMs: number;
  text: string;
  words: TranscribedWord[];
}

export interface TrackTranscript {
  provider: string;
  model: string;
  utterances: TranscribedUtterance[];
  /** Audio seconds the provider counted, for settling a reservation. */
  audioSeconds: number;
}

export interface TranscriptionProvider {
  /** Names the provider in a stored window's key (transcribe.ts). */
  readonly id: string;
  /** Longest audio one request may carry, if the provider has a limit. */
  readonly maxRequestMs?: number;
  transcribeTrack(input: TranscribeTrackInput): Promise<TrackTranscript>;
}

export type TranscriptionErrorCode =
  | "invalid_input"
  | "too_long"
  | "http_error"
  | "malformed_response"
  /** The reply stopped at the model's output limit (MAX_TOKENS). */
  | "cut_off"
  | "blocked";

export class TranscriptionError extends Error {
  readonly code: TranscriptionErrorCode;
  /** True when the same request may succeed later (rate limit, outage). */
  readonly retryable: boolean;
  readonly status: number | undefined;
  /** True when the provider's successful reply arrived and was then found
   * wanting (cut off, blocked, unreadable): the provider bills it. */
  readonly replied: boolean;
  constructor(
    code: TranscriptionErrorCode,
    retryable = false,
    status?: number,
    replied = false,
  ) {
    super(`transcription_${code}${status ? `_${status}` : ""}`);
    this.name = "TranscriptionError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.replied = replied;
  }
}

/** A successful reply's body stopped by a deadline or abort while it was
 * read: the provider billed it. It keeps the abort's name, so callers
 * still see the deadline. */
export class ReplyAbortedError extends Error {
  readonly replied = true;
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = cause.name;
  }
}

/** Whether a provider call's error came after its successful reply arrived,
 * so the call was paid for. */
export const replyArrived = (error: unknown) =>
  (error instanceof TranscriptionError && error.replied) ||
  error instanceof ReplyAbortedError;
