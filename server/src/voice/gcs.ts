// The voice bucket (milton-voice-app): where the Mac app uploads, where kept
// audio lives, and where the worker writes provider windows. Every object name
// is built here from an account id, a recording id and a track role, never
// from a caller's text, under one of three prefixes the bucket's lifecycle
// rules know: staging/ (1-day TTL), audio/ and stt-raw/ (1-day TTL: provider
// windows and the transcript each returned).
import { ACCOUNT_ID, UUID, type TrackRole } from "@milton/voice/types";
import { GoogleError, type Fetch } from "./google";
import { inPool } from "./pool";

const checked = (userId: string, recordingId?: string) => {
  if (!ACCOUNT_ID.test(userId)) throw new Error("invalid account id");
  if (recordingId !== undefined && !UUID.test(recordingId))
    throw new Error("invalid recording id");
};

/** Where the Mac app uploads a track; finalize moves it to audioObject. */
export function stagingObject(
  userId: string,
  recordingId: string,
  role: TrackRole,
) {
  checked(userId, recordingId);
  return `staging/${userId}/${recordingId}/${role}.flac`;
}
/** Where a finalized track is kept, as the recording's retention says. */
export function audioObject(
  userId: string,
  recordingId: string,
  role: TrackRole,
) {
  checked(userId, recordingId);
  return `audio/${userId}/${recordingId}/${role}.flac`;
}
/** A window's name in stt-raw/: its index in the track's plan, and for a
 * piece of a window split after a cut-off reply (transcribe.ts), the piece's
 * number, from 1. */
const windowName = (role: TrackRole, window: number, part?: number) => {
  if (!Number.isInteger(window) || window < 0)
    throw new Error("invalid window");
  if (part !== undefined && (!Number.isInteger(part) || part < 1))
    throw new Error("invalid window part");
  return `${role}-${window}${part ? `.${part}` : ""}`;
};
/** A window's object in stt-raw/. `key` hashes the track's bytes, the
 * provider and the window's bounds, so another recording, track, window or
 * stored file never matches, and a piece never shares its parent's name
 * (pieces of each split are numbered from 1 again). */
const windowObject = (
  userId: string,
  recordingId: string,
  role: TrackRole,
  window: number,
  key: string,
  part: number | undefined,
  extension: "flac" | "json",
) => {
  checked(userId, recordingId);
  if (!/^[0-9a-f]{32}$/.test(key)) throw new Error("invalid window key");
  return `stt-raw/${userId}/${recordingId}/${windowName(role, window, part)}-${key}.${extension}`;
};
/** One provider window of a long track, deleted once transcribed. */
export const sttRawObject = (
  userId: string,
  recordingId: string,
  role: TrackRole,
  window: number,
  key: string,
  part?: number,
) => windowObject(userId, recordingId, role, window, key, part, "flac");
/** One window's transcript as the provider returned it, kept so a retry of
 * the same audio and window re-uses it instead of paying again. It holds
 * transcript text: removed once the transcript is published, with the
 * recording's or account's storage, and by the bucket's one-day rule. */
export const sttResultObject = (
  userId: string,
  recordingId: string,
  role: TrackRole,
  window: number,
  key: string,
  part?: number,
) => windowObject(userId, recordingId, role, window, key, part, "json");
/** Every stt-raw/ object of one recording: its windows and their results. */
export function sttRawPrefix(userId: string, recordingId: string) {
  checked(userId, recordingId);
  return `stt-raw/${userId}/${recordingId}/`;
}
/** The bucket's top-level prefixes, each {prefix}/{account}/{recording}/:
 * every object the voice services write is under one. */
export const VOICE_PREFIXES = ["staging", "audio", "stt-raw"] as const;
/** Every prefix holding one account's objects. */
export function accountPrefixes(userId: string) {
  checked(userId);
  return VOICE_PREFIXES.map((prefix) => `${prefix}/${userId}/`);
}
/** Every prefix holding one recording's objects. */
export function recordingPrefixes(userId: string, recordingId: string) {
  checked(userId, recordingId);
  return accountPrefixes(userId).map((p) => `${p}${recordingId}/`);
}

export interface GcsObject {
  name: string;
  size: number;
  /** Base64 of the big-endian CRC32C, as Cloud Storage reports it. */
  crc32c?: string;
  /** The object's generation: reads and copies pinned to it see these
   * bytes, never a later upload's. */
  generation: string;
}

/** Per-call options: a caller's signal (reads and copies also take the
 * generation they must see, in their own options). Every call also has its
 * own deadline. */
export interface CallOptions {
  signal?: AbortSignal;
}

export interface GcsClient {
  /** gs://bucket/object, for a provider that reads the bucket itself. */
  uri(object: string): string;
  /** A resumable upload session that declares `size` bytes; the returned URI
   * is the upload's only credential. Nothing here relies on Cloud Storage
   * holding the session to that size (x-upload-content-length): a holder of
   * the URI may upload more, which finalize refuses (its declared size) and
   * the bucket's one-day rule on staging/ deletes (docs/voice.md). */
  createUploadSession(
    object: string,
    options: { size: number; crc32c?: string },
  ): Promise<string>;
  /** Ends an upload session; one already finished or ended is no error.
   * Anything else (a refusal, a rate limit, an outage) throws, so a caller
   * never forgets a session that may still accept bytes. */
  abortUploadSession(sessionUri: string, options?: CallOptions): Promise<void>;
  head(object: string, options?: CallOptions): Promise<GcsObject | null>;
  /** Bytes [start, end) of an object (fewer when it is shorter), of the
   * given generation when one is named. */
  readRange(
    object: string,
    start: number,
    end: number,
    options?: CallOptions & { generation?: string },
  ): Promise<Uint8Array>;
  /** The whole object, in a buffer of its own that the caller owns and may
   * free (transcribe.ts frees a track's file once it is decoded). */
  read(object: string, options?: CallOptions): Promise<Uint8Array>;
  /** Stores an object, as audio/flac unless another type is named. */
  write(
    object: string,
    bytes: Uint8Array,
    options?: CallOptions & { contentType?: string },
  ): Promise<void>;
  /** Copies `from` to `to`; with sourceGeneration, only that generation. */
  copy(
    from: string,
    to: string,
    options?: CallOptions & { sourceGeneration?: string },
  ): Promise<void>;
  /** Deletes one object; a missing one is no error. */
  deleteObject(object: string, options?: CallOptions): Promise<void>;
  /** Deletes up to DELETE_PREFIX_LIMIT objects under `prefix` and says how
   * many remain (0 only once a full listing finds none). `signal` stops it
   * between calls and aborts those in flight; `onDeleted` is told of each
   * delete as it lands, so a caller stopped part-way knows it got somewhere. */
  deletePrefix(
    prefix: string,
    options?: CallOptions & { onDeleted?: () => void },
  ): Promise<{ deleted: number; remaining: number }>;
  /** One page of objects under `prefix`, in name order, with when each last
   * changed; from `startOffset` (that name or any after it) when given. */
  listObjects(
    prefix: string,
    options?: CallOptions & {
      maxResults?: number;
      pageToken?: string;
      startOffset?: string;
    },
  ): Promise<{ items: { name: string; updated?: string }[]; next?: string }>;
}

/** Deadlines: a full read moves a whole track (up to about 484 MB); every
 * other call moves metadata, one window or one rewrite step. */
export const GCS_CALL_TIMEOUT_MS = 60_000;
export const GCS_READ_TIMEOUT_MS = 120_000;
const deadline = (signal: AbortSignal | undefined, ms: number) =>
  signal
    ? AbortSignal.any([signal, AbortSignal.timeout(ms)])
    : AbortSignal.timeout(ms);

/** Deletes one prefix clear runs at once. One at a time, at roughly 50 ms a
 * delete (typical, not measured here), 10,000 objects take over 8 minutes;
 * 16 at once take about 30 s. Cloud Storage
 * advises ramping past about 1,000 writes a second per bucket gradually, and
 * 16 in flight stays well under that. */
export const DELETE_CONCURRENCY = 16;
/** Objects one prefix clear deletes before it reports what remains: about
 * 30 s at DELETE_CONCURRENCY (above), so a reap item, a cleanup or one pass
 * of a purge ends within its own deadline. A caller that finds some left
 * calls again (the purge's next pass, the reaper's next pass). */
export const DELETE_PREFIX_LIMIT = 10_000;

const API = "https://storage.googleapis.com";
/** Upload sessions may only be resumed at Cloud Storage itself. */
export const UPLOAD_SESSION_PREFIX = `${API}/upload/storage/v1/b/`;

/** The Cloud Storage JSON API with the service account's token. Errors carry
 * the HTTP status only, never a response body. */
export function cloudStorage(options: {
  bucket: string;
  accessToken: () => Promise<string>;
  fetch?: Fetch;
}): GcsClient {
  const doFetch = options.fetch ?? fetch;
  const bucket = encodeURIComponent(options.bucket);
  const objectUrl = (name: string) =>
    `${API}/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}`;
  const call = async (
    url: string,
    init: RequestInit & { ok?: number[]; timeoutMs?: number } = {},
  ) => {
    const { ok, timeoutMs, signal, ...rest } = init;
    const response = await doFetch(url, {
      ...rest,
      signal: deadline(signal ?? undefined, timeoutMs ?? GCS_CALL_TIMEOUT_MS),
      redirect: "error",
      headers: {
        authorization: `Bearer ${await options.accessToken()}`,
        ...(init.headers as Record<string, string>),
      },
    });
    if (!response.ok && !(ok ?? []).includes(response.status)) {
      await response.body?.cancel();
      throw new GoogleError("storage_error", response.status);
    }
    return response;
  };
  const listPage = async (
    prefix: string,
    {
      maxResults = 1000,
      pageToken,
      startOffset,
      signal,
    }: {
      maxResults?: number;
      pageToken?: string;
      startOffset?: string;
      signal?: AbortSignal;
    } = {},
  ) => {
    const query = new URLSearchParams({
      prefix,
      maxResults: String(maxResults),
      fields: "items(name,updated),nextPageToken",
      ...(pageToken ? { pageToken } : {}),
      ...(startOffset ? { startOffset } : {}),
    });
    const body = (await (
      await call(`${API}/storage/v1/b/${bucket}/o?${query}`, { signal })
    ).json()) as {
      items?: { name: string; updated?: string }[];
      nextPageToken?: string;
    };
    return {
      items: (body.items ?? []).map((i) => ({
        name: i.name,
        ...(i.updated ? { updated: i.updated } : {}),
      })),
      next: body.nextPageToken,
    };
  };
  const client: GcsClient = {
    uri: (object) => `gs://${options.bucket}/${object}`,
    async createUploadSession(object, { size, crc32c }) {
      const response = await call(
        `${API}/upload/storage/v1/b/${bucket}/o?uploadType=resumable&name=${encodeURIComponent(object)}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-upload-content-type": "audio/flac",
            "x-upload-content-length": String(size),
          },
          body: JSON.stringify({
            name: object,
            contentType: "audio/flac",
            ...(crc32c ? { crc32c } : {}),
          }),
        },
      );
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location?.startsWith(UPLOAD_SESSION_PREFIX))
        throw new GoogleError("storage_session_missing");
      return location;
    },
    async abortUploadSession(sessionUri, options = {}) {
      if (!sessionUri.startsWith(UPLOAD_SESSION_PREFIX)) return;
      // Cloud Storage answers 499 to a cancelled session, 404 or 410 to one
      // already gone, 200 or 204 to one that had finished. Anything else
      // means the session may still take bytes.
      const response = await doFetch(sessionUri, {
        method: "DELETE",
        redirect: "error",
        headers: { "content-length": "0" },
        signal: deadline(options.signal, GCS_CALL_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (![200, 204, 404, 410, 499].includes(response.status))
        throw new GoogleError("storage_error", response.status);
    },
    async head(object, options = {}) {
      const response = await call(
        `${objectUrl(object)}?fields=name,size,crc32c,generation`,
        { ok: [404], signal: options.signal },
      );
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      const body = (await response.json()) as {
        name: string;
        size: string;
        crc32c?: string;
        generation: string;
      };
      return {
        name: body.name,
        size: Number(body.size),
        generation: String(body.generation),
        ...(body.crc32c ? { crc32c: body.crc32c } : {}),
      };
    },
    async readRange(object, start, end, options = {}) {
      const query = new URLSearchParams({ alt: "media" });
      if (options.generation) query.set("generation", options.generation);
      const response = await call(`${objectUrl(object)}?${query}`, {
        headers: { range: `bytes=${start}-${end - 1}` },
        signal: options.signal,
      });
      return new Uint8Array(await response.arrayBuffer());
    },
    async read(object, options = {}) {
      const response = await call(`${objectUrl(object)}?alt=media`, {
        signal: options.signal,
        timeoutMs: GCS_READ_TIMEOUT_MS,
      });
      return new Uint8Array(await response.arrayBuffer());
    },
    async write(object, bytes, options = {}) {
      const response = await call(
        `${API}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(object)}`,
        {
          method: "POST",
          headers: { "content-type": options.contentType ?? "audio/flac" },
          // The bytes themselves, not a Blob of them: a Blob copies a
          // window's 19 MB once more while it uploads.
          body: bytes as Uint8Array<ArrayBuffer>,
          signal: options.signal,
        },
      );
      await response.body?.cancel();
    },
    async copy(from, to, options = {}) {
      // A rewrite inside one bucket and storage class finishes in one call;
      // a large or cross-class one returns a token to continue with. Pinned
      // to a generation, a later upload to `from` is never what is copied.
      // A track is at most MAX_TRACK_BYTES (484 MB), so even a rewrite that
      // moved only 8 MB a call would finish in 61; the cap only ends a
      // service that keeps answering "not done".
      let token: string | undefined;
      for (let round = 0; round < 64; round++) {
        const query = new URLSearchParams();
        if (options.sourceGeneration) {
          query.set("sourceGeneration", options.sourceGeneration);
          query.set("ifSourceGenerationMatch", options.sourceGeneration);
        }
        if (token) query.set("rewriteToken", token);
        const response = await call(
          `${objectUrl(from)}/rewriteTo/b/${bucket}/o/${encodeURIComponent(to)}${query.size ? `?${query}` : ""}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
            signal: options.signal,
          },
        );
        const body = (await response.json()) as {
          done?: boolean;
          rewriteToken?: string;
        };
        if (body.done) return;
        token = body.rewriteToken;
        if (!token) throw new GoogleError("storage_rewrite_incomplete");
      }
      throw new GoogleError("storage_rewrite_incomplete");
    },
    async deleteObject(object, options = {}) {
      const response = await call(objectUrl(object), {
        method: "DELETE",
        ok: [404],
        signal: options.signal,
      });
      await response.body?.cancel();
    },
    async deletePrefix(prefix, { signal, onDeleted } = {}) {
      if (!prefix.endsWith("/") || prefix.split("/").length < 3)
        throw new Error("prefix must name an account or recording");
      let deleted = 0;
      let page: string | undefined;
      let first = true;
      do {
        const { items, next } = await listPage(prefix, {
          pageToken: page,
          signal,
        });
        // A first listing that is empty and ends there: nothing to delete
        // and nothing to check again.
        if (first && !items.length && !next)
          return { deleted: 0, remaining: 0 };
        first = false;
        const batch = items.slice(0, DELETE_PREFIX_LIMIT - deleted);
        // The first failed delete starts no more and is thrown once those
        // in flight finish, so a caller never counts a prefix cleared unless
        // every delete succeeded.
        await inPool(batch.length, DELETE_CONCURRENCY, async (n) => {
          await client.deleteObject(batch[n]!.name, { signal });
          onDeleted?.();
        });
        deleted += batch.length;
        page = next;
      } while (page && deleted < DELETE_PREFIX_LIMIT);
      // Empty only when a listing followed to its end finds nothing: a page
      // can come back empty while later pages still hold objects.
      let remaining = 0;
      page = undefined;
      do {
        const { items, next } = await listPage(prefix, {
          pageToken: page,
          signal,
        });
        remaining += items.length;
        page = next;
      } while (remaining === 0 && page);
      return { deleted, remaining };
    },
    listObjects: (prefix, options = {}) => listPage(prefix, options),
  };
  return client;
}

/** Whether `error` is a call stopped because its budget ran out, rather
 * than a fault: a timed-out or aborted call once the budget is `spent`.
 * With budget left the same errors are faults: a metadata token's own 5 s
 * timeout (google.ts), for one. */
export const stoppedByBudget = (error: unknown, spent: boolean) =>
  spent &&
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  (error.name === "TimeoutError" || error.name === "AbortError");

/** Clears one removed recording's storage: ends every upload session it
 * tracked, then deletes every object under its prefixes. True only when a
 * full listing then finds none; any failed call throws, so the caller keeps
 * what it tracked and tries again. */
export async function clearRecordingStorage(
  gcs: GcsClient,
  userId: string,
  recordingId: string,
  sessionUris: readonly string[],
  options: CallOptions = {},
) {
  for (const uri of sessionUris) await gcs.abortUploadSession(uri, options);
  let remaining = 0;
  for (const prefix of recordingPrefixes(userId, recordingId))
    remaining += (await gcs.deletePrefix(prefix, options)).remaining;
  return remaining === 0;
}
