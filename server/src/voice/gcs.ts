// The voice bucket (milton-voice-app): where the Mac app uploads, where kept
// audio lives, and where the worker writes provider windows. Every object name
// is built here from an account id, a recording id and a track role, never
// from a caller's text, under one of three prefixes the bucket's lifecycle
// rules know: staging/ (1-day TTL), audio/ and stt-raw/ (1-day TTL).
import type { TrackRole } from "@milton/voice/types";
import { GoogleError, type Fetch } from "./google";

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RECORDING_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const checked = (userId: string, recordingId?: string) => {
  if (!ACCOUNT_ID.test(userId)) throw new Error("invalid account id");
  if (recordingId !== undefined && !RECORDING_ID.test(recordingId))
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
/** One provider window of a long track, deleted once transcribed. */
export function sttRawObject(
  userId: string,
  recordingId: string,
  role: TrackRole,
  window: number,
) {
  checked(userId, recordingId);
  return `stt-raw/${userId}/${recordingId}/${role}-${window}.flac`;
}
/** Every prefix holding one account's objects. */
export function accountPrefixes(userId: string) {
  checked(userId);
  return [`staging/${userId}/`, `audio/${userId}/`, `stt-raw/${userId}/`];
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
}

export interface GcsClient {
  /** gs://bucket/object, for a provider that reads the bucket itself. */
  uri(object: string): string;
  /** A resumable upload session for exactly `size` bytes; the returned URI is
   * the upload's only credential. */
  createUploadSession(
    object: string,
    options: { size: number; crc32c?: string },
  ): Promise<string>;
  /** Ends an upload session; one already finished or ended is no error. */
  abortUploadSession(sessionUri: string): Promise<void>;
  head(object: string): Promise<GcsObject | null>;
  /** Bytes [start, end) of an object (fewer when it is shorter). */
  readRange(object: string, start: number, end: number): Promise<Uint8Array>;
  read(object: string): Promise<Uint8Array>;
  write(object: string, bytes: Uint8Array): Promise<void>;
  copy(from: string, to: string): Promise<void>;
  /** Deletes one object; a missing one is no error. */
  deleteObject(object: string): Promise<void>;
  /** Deletes up to `limit` objects under `prefix` and says how many remain
   * (counted up to 1,000). */
  deletePrefix(
    prefix: string,
    limit?: number,
  ): Promise<{ deleted: number; remaining: number }>;
}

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
    init: RequestInit & { ok?: number[] } = {},
  ) => {
    const response = await doFetch(url, {
      ...init,
      redirect: "error",
      headers: {
        authorization: `Bearer ${await options.accessToken()}`,
        ...(init.headers as Record<string, string>),
      },
    });
    if (!response.ok && !(init.ok ?? []).includes(response.status)) {
      await response.body?.cancel();
      throw new GoogleError("storage_error", response.status);
    }
    return response;
  };
  const list = async (prefix: string, pageToken?: string) => {
    const query = new URLSearchParams({
      prefix,
      maxResults: "1000",
      fields: "items(name),nextPageToken",
      ...(pageToken ? { pageToken } : {}),
    });
    const body = (await (
      await call(`${API}/storage/v1/b/${bucket}/o?${query}`)
    ).json()) as { items?: { name: string }[]; nextPageToken?: string };
    return {
      names: (body.items ?? []).map((i) => i.name),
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
    async abortUploadSession(sessionUri) {
      if (!sessionUri.startsWith(UPLOAD_SESSION_PREFIX)) return;
      // Cloud Storage answers 499 to a cancelled session, 404 or 410 to one
      // already gone.
      const response = await doFetch(sessionUri, {
        method: "DELETE",
        redirect: "error",
        headers: { "content-length": "0" },
      });
      await response.body?.cancel();
      if (response.status >= 500 || response.status === 429)
        throw new GoogleError("storage_error", response.status);
    },
    async head(object) {
      const response = await call(
        `${objectUrl(object)}?fields=name,size,crc32c`,
        {
          ok: [404],
        },
      );
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      const body = (await response.json()) as {
        name: string;
        size: string;
        crc32c?: string;
      };
      return { name: body.name, size: Number(body.size), crc32c: body.crc32c };
    },
    async readRange(object, start, end) {
      const response = await call(`${objectUrl(object)}?alt=media`, {
        headers: { range: `bytes=${start}-${end - 1}` },
      });
      return new Uint8Array(await response.arrayBuffer());
    },
    async read(object) {
      const response = await call(`${objectUrl(object)}?alt=media`);
      return new Uint8Array(await response.arrayBuffer());
    },
    async write(object, bytes) {
      const response = await call(
        `${API}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(object)}`,
        {
          method: "POST",
          headers: { "content-type": "audio/flac" },
          body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
        },
      );
      await response.body?.cancel();
    },
    async copy(from, to) {
      // A rewrite inside one bucket and storage class finishes in one call;
      // a large or cross-class one returns a token to continue with.
      let token: string | undefined;
      for (let round = 0; round < 64; round++) {
        const response = await call(
          `${objectUrl(from)}/rewriteTo/b/${bucket}/o/${encodeURIComponent(to)}${token ? `?rewriteToken=${encodeURIComponent(token)}` : ""}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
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
    async deleteObject(object) {
      const response = await call(objectUrl(object), {
        method: "DELETE",
        ok: [404],
      });
      await response.body?.cancel();
    },
    async deletePrefix(prefix, limit = 10_000) {
      if (!prefix.endsWith("/") || prefix.split("/").length < 3)
        throw new Error("prefix must name an account or recording");
      let deleted = 0;
      let page: string | undefined;
      do {
        const { names, next } = await list(prefix, page);
        for (const name of names) {
          if (deleted >= limit) break;
          await client.deleteObject(name);
          deleted++;
        }
        page = next;
      } while (page && deleted < limit);
      return { deleted, remaining: (await list(prefix)).names.length };
    },
  };
  return client;
}
