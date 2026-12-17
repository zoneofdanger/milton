// The voice services' Google adapters against a stand-in fetch: what each
// sends and how it reads the answer. No network; fictional ids only.
import { expect, test } from "bun:test";
import { cloudStorage, DELETE_CONCURRENCY } from "../src/voice/gcs";
import {
  GoogleError,
  metadataAccessToken,
  metadataIdToken,
  type Fetch,
} from "../src/voice/google";
import {
  cloudTasks,
  DISPATCH_DEADLINE,
  WORKER_SECRET_HEADER,
} from "../src/voice/tasks";
import { voicePurgeClient } from "../src/voice/purge-client";
import { voiceApiConfig, voiceWorkerConfig } from "../src/voice/config";
import { StoreError } from "../src/store/errors";

const USER = "user_fictional01";

/** A bucket of named objects behind the JSON API's list and delete calls,
 * counting the deletes in flight. */
function fakeBucket(names: string[], failDelete?: string) {
  const objects = new Set(names);
  const seen = { inFlight: 0, maxInFlight: 0, requests: [] as string[] };
  const fetch: Fetch = async (input, init) => {
    const url = new URL(input);
    seen.requests.push(`${init.method ?? "GET"} ${url.pathname}`);
    if ((init.method ?? "GET") === "DELETE") {
      const name = decodeURIComponent(url.pathname.split("/o/")[1]!);
      seen.inFlight++;
      seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
      await new Promise((r) => setTimeout(r, 2));
      seen.inFlight--;
      if (name === failDelete) return new Response("no", { status: 503 });
      objects.delete(name);
      return new Response(null, { status: 204 });
    }
    const prefix = url.searchParams.get("prefix")!;
    const max = Number(url.searchParams.get("maxResults"));
    // Like Cloud Storage's, a page token resumes after the last name given,
    // so deleting a page does not shift the next.
    const after = url.searchParams.get("pageToken") ?? "";
    const all = [...objects]
      .filter((n) => n.startsWith(prefix) && n > after)
      .sort();
    const page = all.slice(0, max);
    return Response.json({
      items: page.map((name) => ({ name })),
      ...(all.length > max ? { nextPageToken: page.at(-1) } : {}),
    });
  };
  return { objects, seen, fetch };
}

test("a prefix clear deletes a bounded number at once, and fails if any delete fails", async () => {
  const names = Array.from(
    { length: 1_500 },
    (_, n) =>
      `audio/${USER}/${String(n).padStart(8, "0")}-0000-4000-8000-000000000000/mic.flac`,
  );
  const ok = fakeBucket(names);
  const gcs = cloudStorage({
    bucket: "fictional-bucket",
    accessToken: async () => "token",
    fetch: ok.fetch,
  });
  expect(await gcs.deletePrefix(`audio/${USER}/`)).toEqual({
    deleted: 1_500,
    remaining: 0,
  });
  expect(ok.objects.size).toBe(0);
  expect(ok.seen.maxInFlight).toBe(DELETE_CONCURRENCY);

  // One refused delete fails the clear, so no caller counts it done.
  const bad = fakeBucket(names, names[700]);
  const failing = cloudStorage({
    bucket: "fictional-bucket",
    accessToken: async () => "token",
    fetch: bad.fetch,
  });
  const error = await failing.deletePrefix(`audio/${USER}/`).catch((e) => e);
  expect(error).toBeInstanceOf(GoogleError);
  expect(error.message).toBe("storage_error_503");
  expect(bad.objects.has(names[700]!)).toBe(true);
  // It stopped there: no later page was listed or deleted.
  expect(bad.objects.has(names[1_499]!)).toBe(true);
  expect(bad.seen.maxInFlight).toBeLessThanOrEqual(DELETE_CONCURRENCY);
});

/** A stand-in fetch that answers each request from `answer` and records it. */
function recorder(answer: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetch: Fetch = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    return answer(url, init);
  };
  return { calls, fetch };
}
const header = (init: RequestInit, name: string) =>
  new Headers(init.headers).get(name);

test("the Cloud Storage adapter reads, pins, copies and refuses as the JSON API expects, and its errors carry only a status", async () => {
  const at = (url: URL) => decodeURIComponent(url.pathname);
  let rewrites = 0;
  const { calls, fetch } = recorder((url, init) => {
    const path = at(url);
    if (path.endsWith("/o/audio/missing.flac"))
      return new Response("gone", { status: 404 });
    if (path.endsWith("/o/audio/held.flac") && !url.searchParams.has("alt"))
      return Response.json({
        name: "audio/held.flac",
        size: "2048",
        crc32c: "AAAAAA==",
        generation: 1765000000000001,
      });
    if (url.searchParams.get("alt") === "media" && path.endsWith("held.flac"))
      return new Response(new Uint8Array([1, 2, 3]));
    if (path.includes("/rewriteTo/"))
      return Response.json(
        ++rewrites < 2 ? { done: false, rewriteToken: "next" } : { done: true },
      );
    if (url.searchParams.get("uploadType") === "resumable")
      return new Response(null, {
        status: 200,
        headers: { location: "https://elsewhere.example/upload" },
      });
    if (path.endsWith("/o/audio/secret.flac"))
      return new Response("a provider body with private words", {
        status: 403,
      });
    return new Response("unexpected", { status: 500 });
  });
  const gcs = cloudStorage({
    bucket: "fictional-bucket",
    accessToken: async () => "token-1",
    fetch,
  });
  expect(await gcs.head("audio/missing.flac")).toBeNull();
  expect(await gcs.head("audio/held.flac")).toEqual({
    name: "audio/held.flac",
    size: 2048,
    crc32c: "AAAAAA==",
    generation: "1765000000000001",
  });
  // A range is end-exclusive here and inclusive on the wire, pinned to a
  // generation when given.
  await gcs.readRange("audio/held.flac", 10, 20, {
    generation: "1765000000000001",
  });
  const ranged = calls.at(-1)!;
  expect(header(ranged.init, "range")).toBe("bytes=10-19");
  expect(ranged.url.searchParams.get("generation")).toBe("1765000000000001");
  expect(header(ranged.init, "authorization")).toBe("Bearer token-1");
  expect(ranged.init.redirect).toBe("error");
  // A rewrite that needs a second call follows its token, pinned to the
  // source generation.
  await gcs.copy("audio/held.flac", "audio/copy.flac", {
    sourceGeneration: "1765000000000001",
  });
  const second = calls.at(-1)!;
  expect(second.url.searchParams.get("rewriteToken")).toBe("next");
  expect(second.url.searchParams.get("ifSourceGenerationMatch")).toBe(
    "1765000000000001",
  );
  // An upload session must resume at Cloud Storage itself.
  expect(
    await gcs
      .createUploadSession("staging/u/r/mic.flac", { size: 10 })
      .catch((e) => e.message),
  ).toBe("storage_session_missing");
  // A refusal names its status, never the body.
  const refused = await gcs.read("audio/secret.flac").catch((e) => e);
  expect(refused).toBeInstanceOf(GoogleError);
  expect(refused.message).toBe("storage_error_403");
  expect(refused.retryable).toBe(false);
  // A request that timed out at Cloud Storage may pass, as an outage may.
  expect(new GoogleError("storage_error", 408).retryable).toBe(true);
});

test("a stage task is named for its recording, stage and version, carries the worker secret and OIDC audience and its due time, and an existing one is no error", async () => {
  let status = 200;
  const { calls, fetch } = recorder(() => new Response("{}", { status }));
  const queue = cloudTasks({
    queue: "projects/fictional-proj/locations/us-east4/queues/milton-voice",
    workerUrl: "https://milton-voice-worker-fictional.a.run.app",
    workerSecret: "w".repeat(40),
    invoker: "voice-invoker@fictional-proj.iam.gserviceaccount.com",
    accessToken: async () => "token-2",
    fetch,
  });
  const task = {
    user_id: USER,
    recording_id: "3f2b8c1e-7a4d-4e2f-9b6a-0c1d2e3f4a5b",
    stage_version: 2,
  };
  expect(await queue.enqueue("transcribe", task)).toBe(true);
  const sent = JSON.parse(String(calls[0]!.init.body)).task;
  expect(calls[0]!.url.href).toBe(
    "https://cloudtasks.googleapis.com/v2/projects/fictional-proj/locations/us-east4/queues/milton-voice/tasks",
  );
  expect(sent.name).toBe(
    "projects/fictional-proj/locations/us-east4/queues/milton-voice/tasks/3f2b8c1e-7a4d-4e2f-9b6a-0c1d2e3f4a5b-transcribe-2",
  );
  expect(sent.dispatchDeadline).toBe(DISPATCH_DEADLINE);
  expect(sent.httpRequest.url).toBe(
    "https://milton-voice-worker-fictional.a.run.app/internal/voice/tasks/transcribe",
  );
  expect(sent.httpRequest.headers[WORKER_SECRET_HEADER]).toBe("w".repeat(40));
  expect(sent.httpRequest.oidcToken).toEqual({
    serviceAccountEmail: "voice-invoker@fictional-proj.iam.gserviceaccount.com",
    audience: "https://milton-voice-worker-fictional.a.run.app",
  });
  expect(
    JSON.parse(Buffer.from(sent.httpRequest.body, "base64").toString()),
  ).toEqual(task);
  expect(sent.scheduleTime).toBeUndefined();
  // A later try is delivered at its due time.
  await queue.enqueue("transcribe", task, {
    at: new Date("2026-12-16T20:30:00Z"),
  });
  expect(JSON.parse(String(calls[1]!.init.body)).task.scheduleTime).toBe(
    "2026-12-16T20:30:00.000Z",
  );
  // One of its name stands: no error, and not created.
  status = 409;
  expect(await queue.enqueue("transcribe", task)).toBe(false);
  status = 503;
  const error = await queue.enqueue("summarize", task).catch((e) => e);
  expect(error.message).toBe("tasks_error_503");
  expect(error.retryable).toBe(true);
});

const jwt = (exp: number) =>
  [
    Buffer.from('{"alg":"RS256"}').toString("base64url"),
    Buffer.from(JSON.stringify({ exp })).toString("base64url"),
    "c2lnbmF0dXJl",
  ].join(".");

test("metadata tokens are cached until five minutes before they expire, and a bad answer is refused", async () => {
  let now = 1_765_000_000_000;
  let served = 0;
  let idToken = jwt(now / 1000 + 3600);
  const { calls, fetch } = recorder((url) => {
    served++;
    if (url.pathname.endsWith("/token"))
      return served > 2
        ? new Response("down", { status: 500 })
        : Response.json({ access_token: `access-${served}`, expires_in: 3600 });
    return new Response(idToken);
  });
  const access = metadataAccessToken(fetch, () => now);
  expect(await access()).toBe("access-1");
  expect(header(calls[0]!.init, "metadata-flavor")).toBe("Google");
  now += 54 * 60_000;
  expect(await access()).toBe("access-1");
  now += 2 * 60_000;
  expect(await access()).toBe("access-2");
  now += 60 * 60_000;
  expect((await access().catch((e) => e)).message).toBe(
    "metadata_token_unavailable_500",
  );

  const audience = "https://milton-voice-worker-fictional.a.run.app";
  const id = metadataIdToken(fetch, audience, () => now);
  idToken = jwt(now / 1000 + 3600);
  expect(await id()).toBe(idToken);
  expect(calls.at(-1)!.url.searchParams.get("audience")).toBe(audience);
  const before = calls.length;
  expect(await id()).toBe(idToken);
  expect(calls.length).toBe(before);
  // Not a token, or one already expired: refused, never cached.
  const fresh = metadataIdToken(fetch, audience, () => now);
  idToken = "not-a-jwt";
  expect((await fresh().catch((e) => e)).message).toBe("identity_unavailable");
  idToken = jwt(now / 1000 - 1);
  expect((await fresh().catch((e) => e)).message).toBe("identity_unavailable");
});

test("account deletion's purge call carries its secret and a run.app worker's ID token; not finished is an answer, and any failure is the same retryable refusal", async () => {
  const now = Date.now();
  let answer: () => Response = () => Response.json({ remaining: 0 });
  const { calls, fetch } = recorder((url) =>
    url.hostname === "metadata.google.internal"
      ? new Response(jwt(Math.floor(now / 1000) + 3600))
      : answer(),
  );
  const config = {
    url: "https://milton-voice-worker-fictional.a.run.app",
    secret: "p".repeat(40),
    fetch,
  };
  const purge = voicePurgeClient(config);
  expect(await purge("op-1", USER, "pre-erase")).toEqual({ finished: true });
  const sent = calls.at(-1)!;
  expect(sent.url.href).toBe(
    "https://milton-voice-worker-fictional.a.run.app/internal/voice/purge-user",
  );
  expect(header(sent.init, "authorization")).toBe(`Bearer ${"p".repeat(40)}`);
  expect(header(sent.init, "x-serverless-authorization")).toBe(
    `Bearer ${jwt(Math.floor(now / 1000) + 3600)}`,
  );
  expect(JSON.parse(String(sent.init.body))).toEqual({
    operation_id: "op-1",
    user_id: USER,
    phase: "pre-erase",
  });
  // Not finished: out of budget or objects left, worth another call now;
  // writes settling or no worker instance free (Cloud Run's 429), not.
  for (const [reply, more] of [
    [() => Response.json({ finished: false, more: true }), true],
    [() => Response.json({ remaining: 3 }), true],
    [() => Response.json({ finished: false }), false],
    [() => new Response("Rate exceeded.", { status: 429 }), false],
  ] as const) {
    answer = reply;
    expect(await purge("op-1", USER, "post-erase")).toEqual({
      finished: false,
      ...(more ? { more } : {}),
    });
  }
  for (const failing of [
    () => new Response("worker body", { status: 500 }),
    () => Response.json({ finished: true }),
    () => Response.json({ remaining: -1 }),
    () => new Response("not json"),
  ]) {
    answer = failing;
    const error = await purge("op-1", USER, "post-erase").catch((e) => e);
    expect(error).toBeInstanceOf(StoreError);
    expect(error.code).toBe("voice_purge_unavailable");
  }
});

test("each voice service refuses to start on a missing or malformed setting", () => {
  const api = {
    NODE_ENV: "production",
    AUTH_ISSUER: "https://auth.fictional.example/api/auth",
    VOICE_ORIGIN: "https://voice.fictional.example",
    VOICE_BUCKET: "fictional-voice-bucket",
    VOICE_TASKS_QUEUE:
      "projects/fictional-proj/locations/us-east4/queues/milton-voice",
    VOICE_TASKS_INVOKER: "voice-invoker@fictional-proj.iam.gserviceaccount.com",
    VOICE_WORKER_URL: "https://milton-voice-worker-fictional.a.run.app",
    VOICE_WORKER_SECRET: "w".repeat(40),
  };
  const worker = {
    ...api,
    VOICE_PURGE_SECRET: "p".repeat(40),
    VOICE_VERTEX_PROJECT: "fictional-proj",
  };
  // Its tokens' audience is its own origin, never MCP's.
  expect(voiceApiConfig(api)).toMatchObject({
    origin: "https://voice.fictional.example",
    resource: "https://voice.fictional.example",
  });
  expect(voiceWorkerConfig(worker).vertexProject).toBe("fictional-proj");
  const refused = (run: () => unknown) => {
    try {
      run();
      return "started";
    } catch (error) {
      return (error as StoreError).code;
    }
  };
  for (const bad of [
    { VOICE_BUCKET: "Bad_Bucket" },
    { VOICE_TASKS_QUEUE: "milton-voice" },
    { VOICE_TASKS_INVOKER: "someone@fictional.example" },
    { VOICE_WORKER_URL: "http://milton-voice-worker-fictional.a.run.app" },
    { VOICE_WORKER_URL: "http://127.0.0.1:8080" },
    { VOICE_WORKER_SECRET: "short" },
    { VOICE_WORKER_SECRET: undefined },
  ]) {
    expect(refused(() => voiceApiConfig({ ...api, ...bad }))).toBe(
      "configuration",
    );
    expect(refused(() => voiceWorkerConfig({ ...worker, ...bad }))).toBe(
      "configuration",
    );
  }
  for (const bad of [
    { AUTH_ISSUER: "https://auth.fictional.example/api/auth/" },
    { VOICE_ORIGIN: "https://voice.fictional.example/app" },
    { VOICE_ORIGIN: "http://voice.fictional.example" },
  ])
    expect(refused(() => voiceApiConfig({ ...api, ...bad }))).toBe(
      "configuration",
    );
  for (const bad of [
    { VOICE_PURGE_SECRET: undefined },
    { VOICE_PURGE_SECRET: "w".repeat(40) },
    { VOICE_WORKER_SECRET_PREVIOUS: "short" },
    { VOICE_WORKER_SECRET_PREVIOUS: "p".repeat(40) },
    { VOICE_PURGE_SECRET_PREVIOUS: "short" },
    { VOICE_PURGE_SECRET_PREVIOUS: "w".repeat(40) },
    { VOICE_VERTEX_PROJECT: "Fictional" },
  ])
    expect(refused(() => voiceWorkerConfig({ ...worker, ...bad }))).toBe(
      "configuration",
    );
});
