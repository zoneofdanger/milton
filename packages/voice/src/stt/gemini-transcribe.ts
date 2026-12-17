// Milton's default speech-to-text: Vertex AI gemini-3.5-transcribe, called
// through generateContent on v1beta1 in locations/global, with verbatim
// text, diarization and word timestamps. One request carries one window of at
// most GEMINI_CHUNK_MAX_MS (energy-gate.ts plans them); the audio is a Cloud Storage
// object (fileData). Fetch and the access token
// are injected, so tests and the worker supply their own.
import {
  GEMINI_AUDIO_TOKENS_PER_SECOND,
  GEMINI_CHUNK_MAX_MS,
} from "../types.ts";
import { overlapsSpeech } from "./energy-gate.ts";
import {
  ReplyAbortedError,
  TranscriptionError,
  type AudioSource,
  type TranscribeTrackInput,
  type TranscribedUtterance,
  type TranscribedWord,
  type TrackTranscript,
  type TranscriptionProvider,
} from "./provider.ts";

export const GEMINI_TRANSCRIBE_MODEL = "gemini-3.5-transcribe";
export const GEMINI_PROVIDER_ID = "gemini";

export interface GeminiTranscribeOptions {
  /** GCP project id. */
  project: string;
  /** An OAuth access token for Vertex AI (the worker's service account). */
  accessToken: () => Promise<string>;
  model?: string;
  fetch?: typeof fetch;
  /** Per-request deadline; the worker's task timeout bounds the rest. */
  timeoutMs?: number;
}

export function geminiTranscribeUrl(project: string, model: string): string {
  return `https://aiplatform.googleapis.com/v1beta1/projects/${encodeURIComponent(project)}/locations/global/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

export function transcribeRequestBody(audio: AudioSource) {
  const part = { fileData: { mimeType: "audio/flac", fileUri: audio.uri } };
  return {
    contents: [{ role: "user", parts: [part] }],
    generationConfig: {
      audioTranscriptionConfig: {
        mode: "VERBATIM",
        diarization: true,
        wordTimestamp: true,
      },
    },
  };
}

interface RawWord {
  word?: unknown;
  startOffset?: unknown;
  endOffset?: unknown;
}
interface RawPart {
  audioTranscription?: {
    text?: unknown;
    speakerLabel?: unknown;
    words?: unknown;
  };
}

/** A fetch or body read stopped by its signal (a deadline or the stage's
 * abort), which callers tell apart from a bad reply. */
export const aborted = (error: unknown) =>
  error instanceof Error &&
  (error.name === "AbortError" || error.name === "TimeoutError");

/** The finish reasons by which the model refused the content itself, as
 * Vertex AI's FinishReason documents them (read 2026-12-16): a safety
 * filter, prohibited content, a configured blocklist term, sensitive
 * personal data, a likely recitation of a source, or Model Armor. The same
 * audio would be refused again, so these are `blocked` and never retried.
 * Every other reason that is not STOP or MAX_TOKENS (OTHER, unspecified, a
 * malformed tool call, or one added later) says nothing about the content
 * and is a malformed reply that may pass on a retry. */
const REFUSALS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "RECITATION",
  "MODEL_ARMOR",
]);
export const refusedFinish = (finish: unknown) =>
  typeof finish === "string" && REFUSALS.has(finish);

/** Whether an HTTP error from Vertex AI may pass on a later try: 408 (the
 * request timed out at the server), 429 (a rate limit or quota) and 5xx (an
 * outage). Any other 4xx is the request's
 * own fault and would be again. */
export const httpMayPass = (status: number) =>
  status === 408 || status === 429 || status >= 500;

/** "1.250s" -> 1250. */
function offsetMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d+(\.\d+)?s$/.test(value)) return;
  return Math.round(Number.parseFloat(value) * 1000);
}

/** Provider text made safe for Postgres text and jsonb: no NUL, no lone
 * surrogate. */
const clean = (text: string) => text.replaceAll("\u0000", "").toWellFormed();

/** Text left after punctuation and spaces: a stray artifact has at most 2. */
const meaningful = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "").length;

/** Word timestamps, filled in where the reply left some out: a word missing
 * one end takes the other, and a word missing both takes the end of the word
 * before it (or the start of the word after it, if it comes first), so it
 * keeps its place with no length. That adds no silence and removes none, so
 * no turn split or window cut moves. Undefined when no word in the part is
 * timed: the part is then untimed. */
function timedWords(raw: RawWord[], offset: number) {
  const words = raw.map((w) => {
    if (typeof w?.word !== "string")
      throw new TranscriptionError("malformed_response", true);
    const start = offsetMs(w.startOffset) ?? offsetMs(w.endOffset);
    const end = offsetMs(w.endOffset) ?? start;
    return { text: clean(w.word), start, end };
  });
  if (!words.some((w) => w.start !== undefined)) return undefined;
  let before: number | undefined;
  const next = (i: number) => words.slice(i).find((w) => w.start !== undefined);
  return words.map((w, i): TranscribedWord => {
    const start = w.start ?? before ?? next(i)!.start!;
    const end = w.start === undefined ? start : Math.max(start, w.end!);
    before = end;
    return { text: w.text, startMs: start + offset, endMs: end + offset };
  });
}

/** Parses one generateContent response into utterances in whole-track time.
 * A blocked prompt or a content refusal (refusedFinish) is refused; no
 * candidate, any other finish reason than STOP, no AUDIO token count or a
 * body of the wrong shape is malformed and retryable (the same request may come back whole); a STOP with
 * no parts is silence (no utterances). A part without word timestamps keeps
 * its text, timed at the end of the utterance before it. An utterance of at
 * most 2 letters or digits outside every speech region is an artifact and is
 * dropped. */
export function parseTranscribeResponse(
  json: unknown,
  {
    offsetMs: offset,
    windowStartMs = offset,
    speechRegions,
  }: {
    offsetMs: number;
    windowStartMs?: number;
    speechRegions: TranscribeTrackInput["speechRegions"];
  },
): { utterances: TranscribedUtterance[]; audioSeconds: number } {
  if (!json || typeof json !== "object")
    throw new TranscriptionError("malformed_response", true);
  const body = json as {
    promptFeedback?: { blockReason?: unknown };
    candidates?: unknown;
    usageMetadata?: {
      promptTokensDetails?: { modality?: string; tokenCount?: number }[];
    };
  };
  if (body.promptFeedback?.blockReason)
    throw new TranscriptionError("blocked", false);
  if (!Array.isArray(body.candidates) || body.candidates.length === 0)
    throw new TranscriptionError("malformed_response", true);
  const candidate = body.candidates[0] as
    { finishReason?: unknown; content?: { parts?: unknown } } | undefined;
  const finish = candidate?.finishReason;
  if (finish === "MAX_TOKENS") throw new TranscriptionError("cut_off", false);
  if (refusedFinish(finish)) throw new TranscriptionError("blocked", false);
  if (finish !== "STOP")
    throw new TranscriptionError("malformed_response", true);
  const parts = candidate?.content?.parts ?? [];
  if (!Array.isArray(parts))
    throw new TranscriptionError("malformed_response", true);
  const utterances: TranscribedUtterance[] = [];
  let cursor = windowStartMs;
  for (const part of parts as RawPart[]) {
    const t = part?.audioTranscription;
    if (!t) continue;
    if (typeof t.text !== "string" || typeof t.speakerLabel !== "string")
      throw new TranscriptionError("malformed_response", true);
    const text = clean(t.text).trim();
    if (!text) continue;
    const words =
      timedWords(
        (Array.isArray(t.words) ? t.words : []) as RawWord[],
        offset,
      ) ?? [];
    const startMs = words[0]?.startMs ?? cursor;
    const endMs = words.at(-1)?.endMs ?? cursor;
    cursor = Math.max(cursor, endMs);
    if (
      meaningful(text) <= 2 &&
      !overlapsSpeech({ startMs, endMs }, speechRegions)
    )
      continue;
    utterances.push({
      // Stored as the speaker's raw label: as safe as the text.
      speakerLabel: clean(t.speakerLabel),
      startMs,
      endMs,
      text,
      words,
    });
  }
  // The audio Gemini counted settles the period's usage: a response without
  // it cannot be billed or trusted, so it is retried.
  const details = body.usageMetadata?.promptTokensDetails;
  const audioTokens = Array.isArray(details)
    ? details.find((d) => d?.modality === "AUDIO")?.tokenCount
    : undefined;
  if (
    typeof audioTokens !== "number" ||
    !Number.isFinite(audioTokens) ||
    audioTokens <= 0
  )
    throw new TranscriptionError("malformed_response", true);
  return {
    utterances,
    audioSeconds: audioTokens / GEMINI_AUDIO_TOKENS_PER_SECOND,
  };
}

/** The gemini provider. It refuses a window over GEMINI_CHUNK_MAX_MS (types.ts
 * says why), which also keeps it under the 30-minute diarization limit. */
export function createGeminiTranscriptionProvider(
  options: GeminiTranscribeOptions,
): TranscriptionProvider {
  const model = options.model ?? GEMINI_TRANSCRIBE_MODEL;
  const doFetch = options.fetch ?? fetch;
  const url = geminiTranscribeUrl(options.project, model);
  return {
    id: GEMINI_PROVIDER_ID,
    async transcribeTrack(input): Promise<TrackTranscript> {
      if (input.durationMs > GEMINI_CHUNK_MAX_MS)
        throw new TranscriptionError("too_long");
      if (!/^gs:\/\/[^/]+\/.+/.test(input.audio.uri))
        throw new TranscriptionError("invalid_input");
      const signals = [
        input.signal,
        options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
      ].filter((s): s is AbortSignal => s !== undefined);
      const response = await doFetch(url, {
        method: "POST",
        // The bearer token goes to Vertex AI's own address only.
        redirect: "error",
        headers: {
          authorization: `Bearer ${await options.accessToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(transcribeRequestBody(input.audio)),
        signal: signals.length ? AbortSignal.any(signals) : undefined,
      });
      // The status alone: a provider's error body is never logged or kept,
      // and is cancelled so its connection is not held open.
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new TranscriptionError(
          "http_error",
          httpMayPass(response.status),
          response.status,
        );
      }
      // From here the reply arrived and is billed: every error says so.
      let json: unknown;
      try {
        json = await response.json();
      } catch (error) {
        // A deadline or abort while the body streams keeps its own name; a
        // body cut off or not JSON may come back whole on a retry.
        if (aborted(error)) throw new ReplyAbortedError(error as Error);
        throw new TranscriptionError(
          "malformed_response",
          true,
          undefined,
          true,
        );
      }
      try {
        const parsed = parseTranscribeResponse(json, {
          offsetMs: input.offsetMs,
          speechRegions: input.speechRegions,
        });
        return { provider: GEMINI_PROVIDER_ID, model, ...parsed };
      } catch (error) {
        // Anything the parse throws is a reply it could not read.
        if (!(error instanceof TranscriptionError))
          throw new TranscriptionError(
            "malformed_response",
            true,
            undefined,
            true,
          );
        throw new TranscriptionError(
          error.code,
          error.retryable,
          error.status,
          true,
        );
      }
    },
  };
}
