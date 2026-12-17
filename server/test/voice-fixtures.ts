// Stand-ins for the voice services' outside calls: Cloud Storage, Cloud
// Tasks, the transcription provider and the summarizer. No network call and
// no paid call; fictional people and words only.
import { randomUUID } from "node:crypto";
import { encodeFlacVerbatim } from "@milton/voice/flac-codec";
import type {
  TranscribeTrackInput,
  TranscriptionProvider,
} from "@milton/voice/stt/provider";
import type { Summary } from "@milton/voice/types";
import type { SummarizeInput } from "@milton/voice/summarize/gemini-summarize";
import { UPLOAD_SESSION_PREFIX, type GcsClient } from "../src/voice/gcs";
import { GoogleError } from "../src/voice/google";
import {
  taskName,
  type Stage,
  type StageTask,
  type TaskQueue,
} from "../src/voice/tasks";

export const WORKER_SECRET = "fictional-voice-worker-secret-0123456789";
export const PURGE_SECRET = "fictional-voice-purge-secret-9876543210ab";

/** Samples of a 440 Hz tone at -12 dBFS inside `[fromMs, toMs)` spans, and
 * digital silence elsewhere, 16 kHz mono. */
export function tonePcm(durationMs: number, spans: [number, number][]) {
  const pcm = new Int16Array(durationMs * 16);
  for (const [from, to] of spans)
    for (let i = from * 16; i < Math.min(pcm.length, to * 16); i++)
      pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000));
  return pcm;
}
export const toneFlac = (durationMs: number, spans: [number, number][]) =>
  encodeFlacVerbatim(tonePcm(durationMs, spans));

export function fakeGcs() {
  const objects = new Map<string, Uint8Array>();
  const generations = new Map<string, number>();
  const updated = new Map<string, Date>();
  let generation = 0;
  const put = (object: string, bytes: Uint8Array) => {
    objects.set(object, bytes);
    generations.set(object, ++generation);
    updated.set(object, new Date());
  };
  const sessions = new Map<
    string,
    { object: string; size: number; aborted: boolean }
  >();
  /** Set to make every abort fail, as an outage would; `stall` makes every
   * delete and abort never answer, ending only when its signal aborts, as a
   * stalled fetch does. */
  const faults = { abort: false, stall: false };
  const stalled = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal?.throwIfAborted();
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  /** Objects one deletePrefix call deletes before it reports what remains
   * (the real client's DELETE_PREFIX_LIMIT); set lower to leave some. */
  const limits = { deletePrefix: Number.POSITIVE_INFINITY };
  const client: GcsClient = {
    uri: (object) => `gs://fixture-voice-bucket/${object}`,
    async createUploadSession(object, { size }) {
      const uri = `${UPLOAD_SESSION_PREFIX}fixture-voice-bucket/o?uploadType=resumable&upload_id=${randomUUID()}`;
      sessions.set(uri, { object, size, aborted: false });
      return uri;
    },
    async abortUploadSession(uri, { signal } = {}) {
      if (faults.stall) await stalled(signal);
      if (faults.abort) throw new GoogleError("storage_error", 503);
      const session = sessions.get(uri);
      if (session) session.aborted = true;
    },
    async head(object) {
      const bytes = objects.get(object);
      return bytes
        ? {
            name: object,
            size: bytes.length,
            generation: String(generations.get(object)),
          }
        : null;
    },
    async readRange(object, start, end) {
      const bytes = objects.get(object);
      if (!bytes) throw new GoogleError("storage_error", 404);
      return bytes.slice(start, end);
    },
    async read(object) {
      const bytes = objects.get(object);
      if (!bytes) throw new GoogleError("storage_error", 404);
      // The caller owns what it reads (GcsClient.read), as from a response.
      return bytes.slice();
    },
    async write(object, bytes) {
      put(object, bytes);
    },
    async copy(from, to, options = {}) {
      const bytes = objects.get(from);
      if (!bytes) throw new GoogleError("storage_error", 404);
      if (
        options.sourceGeneration &&
        options.sourceGeneration !== String(generations.get(from))
      )
        throw new GoogleError("storage_error", 412);
      put(to, bytes);
    },
    async deleteObject(object, { signal } = {}) {
      if (faults.stall) await stalled(signal);
      objects.delete(object);
    },
    async listObjects(
      prefix,
      { maxResults = 1000, pageToken, startOffset } = {},
    ) {
      const names = [...objects.keys()]
        .filter(
          (name) =>
            name.startsWith(prefix) && (!startOffset || name >= startOffset),
        )
        .sort();
      const start = pageToken ? Number(pageToken) : 0;
      const slice = names.slice(start, start + maxResults);
      const next =
        start + slice.length < names.length
          ? String(start + slice.length)
          : undefined;
      return {
        items: slice.map((name) => ({
          name,
          updated: updated.get(name)!.toISOString(),
        })),
        ...(next ? { next } : {}),
      };
    },
    async deletePrefix(prefix, { signal, onDeleted } = {}) {
      // Stopped by its signal before each delete, as the real client's
      // calls are.
      if (faults.stall) await stalled(signal);
      let deleted = 0;
      for (const name of [...objects.keys()].sort())
        if (name.startsWith(prefix) && deleted < limits.deletePrefix) {
          signal?.throwIfAborted();
          objects.delete(name);
          deleted++;
          onDeleted?.();
        }
      return {
        deleted,
        remaining: [...objects.keys()].filter((n) => n.startsWith(prefix))
          .length,
      };
    },
  };
  return {
    client,
    objects,
    sessions,
    faults,
    limits,
    /** Backdates an object, as one written before the reaper's grace. */
    age(object: string, ms: number) {
      updated.set(object, new Date(Date.now() - ms));
    },
    /** Stores an object directly, as a write outside the API would. */
    put,
    /** The Mac app's upload through a session it was given. */
    upload(uri: string, bytes: Uint8Array) {
      const session = sessions.get(uri);
      if (!session || session.aborted) throw new Error("session ended");
      put(session.object, bytes);
    },
    under: (prefix: string) =>
      [...objects.keys()].filter((name) => name.startsWith(prefix)),
  };
}

/** Every task created, with the name Cloud Tasks gives it. A name already
 * used is refused (false) and queues nothing, as Cloud Tasks answers 409 for
 * a name it holds or held recently. */
export function fakeTasks() {
  const queued: { stage: Stage; task: StageTask; at?: Date; name: string }[] =
    [];
  // Kept apart from `queued`, which a caller may drain as tasks run.
  const names = new Set<string>();
  const queue: TaskQueue = {
    async enqueue(stage, task, { at, round } = {}) {
      const name = taskName(stage, task, round);
      if (names.has(name)) return false;
      names.add(name);
      queued.push({ stage, task, ...(at ? { at } : {}), name });
      return true;
    },
  };
  return { queue, queued };
}

/** A provider that hears fixed fictional words on each track, and counts the
 * audio it was sent. */
export function fakeProvider(
  words: Record<
    "mic" | "system",
    { startMs: number; endMs: number; text: string; label?: string }[]
  >,
) {
  const calls: TranscribeTrackInput[] = [];
  const provider: TranscriptionProvider = {
    id: "gemini",
    async transcribeTrack(input) {
      calls.push(input);
      return {
        provider: "gemini",
        model: "fixture-transcribe",
        audioSeconds: input.durationMs / 1000,
        utterances: words[input.trackRole].map((w) => ({
          speakerLabel: w.label ?? "A",
          startMs: w.startMs,
          endMs: w.endMs,
          text: w.text,
          words: [],
        })),
      };
    },
  };
  return { provider, calls };
}

export function fakeSummarizer(make: (input: SummarizeInput) => Summary) {
  const calls: SummarizeInput[] = [];
  return {
    calls,
    summarizer: {
      model: "fixture-summarize",
      async summarize(input: SummarizeInput) {
        calls.push(input);
        return make(input);
      },
    },
  };
}
