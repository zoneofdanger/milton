// The speech-to-text seam. Milton's default provider is Vertex AI
// gemini-3.5-transcribe (gemini-transcribe.ts); a person's own provider key
// (voice_byok_keys) selects another registered under its id, so adding one
// (Deepgram, ElevenLabs, OpenAI, Speechmatics, gemini-transcribe-1, ...) is a
// new module and a registry entry, with no schema change.
import {
  PROVIDER_ID_PATTERN,
  type TimeRange,
  type TrackRole,
} from "../types.ts";

/** Where a track's audio is: a Cloud Storage object, or the bytes themselves. */
export type AudioSource =
  { kind: "gcs"; uri: string } | { kind: "inline"; data: Uint8Array };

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
  /** Matches PROVIDER_ID_PATTERN, as stored in voice_stt_jobs.provider. */
  readonly id: string;
  /** Longest audio one request may carry, if the provider has a limit. */
  readonly maxRequestMs?: number;
  transcribeTrack(input: TranscribeTrackInput): Promise<TrackTranscript>;
}

/** Builds a provider from a person's decrypted key, for BYOK providers. */
export type ProviderFactory = (credentials: {
  apiKey: string;
}) => TranscriptionProvider;

export type TranscriptionErrorCode =
  | "unknown_provider"
  | "invalid_input"
  | "too_long"
  | "http_error"
  | "malformed_response"
  | "truncated"
  | "blocked";

export class TranscriptionError extends Error {
  readonly code: TranscriptionErrorCode;
  /** True when the same request may succeed later (rate limit, outage). */
  readonly retryable: boolean;
  readonly status: number | undefined;
  constructor(
    code: TranscriptionErrorCode,
    retryable = false,
    status?: number,
  ) {
    super(`transcription_${code}${status ? `_${status}` : ""}`);
    this.name = "TranscriptionError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

/** Providers by id: ready ones (Milton's own credentials) and factories for
 * providers that need the person's key. One id names one provider. */
export class TranscriptionProviderRegistry {
  readonly #ready = new Map<string, TranscriptionProvider>();
  readonly #factories = new Map<string, ProviderFactory>();

  register(provider: TranscriptionProvider): this {
    this.#claim(provider.id);
    this.#ready.set(provider.id, provider);
    return this;
  }

  registerFactory(id: string, factory: ProviderFactory): this {
    this.#claim(id);
    this.#factories.set(id, factory);
    return this;
  }

  /** The provider for id: a ready one, or one built from the person's key. */
  resolve(id: string, credentials?: { apiKey: string }): TranscriptionProvider {
    const ready = this.#ready.get(id);
    if (ready) return ready;
    const factory = this.#factories.get(id);
    if (factory && credentials) {
      const provider = factory(credentials);
      if (provider.id !== id) throw new TranscriptionError("unknown_provider");
      return provider;
    }
    throw new TranscriptionError("unknown_provider");
  }

  ids(): string[] {
    return [...this.#ready.keys(), ...this.#factories.keys()].sort();
  }

  #claim(id: string) {
    if (!PROVIDER_ID_PATTERN.test(id))
      throw new Error(`invalid provider id: ${id}`);
    if (this.#ready.has(id) || this.#factories.has(id))
      throw new Error(`provider already registered: ${id}`);
  }
}
