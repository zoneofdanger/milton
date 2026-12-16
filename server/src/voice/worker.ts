// milton-voice-worker: the private service that runs voice stages and purges
// (docs/voice.md). Cloud Run's invoker check admits only Cloud Tasks, Cloud
// Scheduler and the deletion services' accounts; the worker secret, compared
// in constant time, is its own second check. Cloud Tasks writes its OIDC
// token into Authorization, so its deliveries carry the secret in
// X-Voice-Worker-Secret; the purge client sends it in Authorization.
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { FlacError } from "@milton/voice/flac";
import {
  TranscriptionError,
  type TranscriptionProvider,
} from "@milton/voice/stt/provider";
import type { SummarizeInput } from "@milton/voice/summarize/gemini-summarize";
import type { Summary } from "@milton/voice/types";
import { bodyJson, boundRequest, loggedFront, rebuildRequest } from "../http";
import { database, type StoreBindings } from "../store";
import { logUnexpected } from "../error-log";
import { GoogleError } from "./google";
import { accountPrefixes, recordingPrefixes, type GcsClient } from "./gcs";
import { WORKER_SECRET_HEADER, type TaskQueue } from "./tasks";
import { MAX_TRANSCRIBE_ATTEMPTS, voiceWorkerStore, type Lease } from "./store";
import { transcribeRecording } from "./transcribe";
import { speakerName } from "./names";
import { MAX_SUMMARIZE_ATTEMPTS } from "@milton/voice/types";

export interface VoiceWorkerDeps {
  gcs: GcsClient;
  tasks: TaskQueue;
  provider: TranscriptionProvider;
  summarizer: {
    model: string;
    summarize(input: SummarizeInput): Promise<Summary>;
  };
}

/** A stage's own deadline, inside Cloud Run's 900 s request timeout. */
export const STAGE_TIMEOUT_MS = 840_000;
/** Post-erase sweeps of every prefix before it reports what remains. */
export const POST_ERASE_SWEEPS = 5;
/** Recordings one reap pass looks at, of each kind. */
export const REAP_BATCH = 50;

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const taskInput = z.strictObject({
  user_id: z.string().regex(ACCOUNT_ID),
  recording_id: z.string().regex(UUID),
  stage_version: z.int().min(0),
});
const purgeInput = z.strictObject({
  user_id: z.string().regex(ACCOUNT_ID),
  phase: z.enum(["pre-erase", "post-erase"]),
});

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Whether a stage error may pass on a later try (rate limits, outages). */
const retryable = (error: unknown) =>
  (error instanceof TranscriptionError && error.retryable) ||
  (error instanceof GoogleError && error.retryable) ||
  (typeof error === "object" &&
    error !== null &&
    "retryable" in error &&
    error.retryable === true) ||
  (error instanceof Error && error.name === "TimeoutError");
const errorCode = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  /^[a-z0-9_]{1,40}$/.test(error.code)
    ? error.code
    : "stage_error";

export function createVoiceWorker(
  config: StoreBindings & { workerSecret: string },
  deps: VoiceWorkerDeps,
) {
  const store = voiceWorkerStore(database(config));
  const expected = Buffer.from(config.workerSecret);
  const admitted = (request: Request) => {
    const header = request.headers.get(WORKER_SECRET_HEADER);
    const authorization = request.headers.get("Authorization");
    const received = Buffer.from(
      header ??
        (authorization?.startsWith("Bearer ") ? authorization.slice(7) : ""),
    );
    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  };
  const read = async <T>(request: Request, schema: z.ZodType<T>) => {
    const bounded = await boundRequest(request, 4096);
    if (bounded instanceof Response) return undefined;
    const parsed = schema.safeParse(bodyJson(await bounded.arrayBuffer()));
    return parsed.success ? parsed.data : undefined;
  };

  async function transcribe(lease: Lease) {
    const tracks = lease.recording.audio_tracks ?? [];
    let result;
    try {
      if (!tracks.length) throw new FlacError("truncated");
      result = await transcribeRecording(
        {
          gcs: deps.gcs,
          provider: deps.provider,
          signal: AbortSignal.timeout(STAGE_TIMEOUT_MS),
        },
        {
          userId: lease.userId,
          recordingId: lease.recordingId,
          captureMode: lease.recording.capture_mode,
          tracks,
        },
      );
    } catch (error) {
      // Audio that does not decode never will; anything else gets the
      // stage's remaining attempts.
      const again =
        !(error instanceof FlacError) &&
        lease.attempts < MAX_TRANSCRIBE_ATTEMPTS;
      if (
        !(error instanceof TranscriptionError) &&
        !(error instanceof FlacError)
      )
        logUnexpected("voice_transcribe", error);
      await store.release(
        lease,
        "transcribe",
        again ? "retry" : "failed",
        errorCode(error),
      );
      return again
        ? reply({ status: "retry" }, retryable(error) ? 503 : 500)
        : reply({ status: "failed" });
    }
    const published = await store.publishTranscript(lease, result);
    // Deleted, or the account began closing, meanwhile: nothing was kept.
    if (!published) return reply({ status: "discarded" });
    await deps.tasks
      .enqueue("summarize", {
        user_id: lease.userId,
        recording_id: lease.recordingId,
        stage_version: published.stage_version,
      })
      .catch((error) => logUnexpected("voice_enqueue", error));
    if (published.recording.audio_retention === "delete_after_stt") {
      for (const track of tracks)
        await deps.gcs.deleteObject(track.object).catch(() => {});
      await store.clearAudio(lease.userId, lease.recordingId);
    }
    return reply({ status: "transcript_ready" });
  }

  async function summarize(lease: Lease) {
    const content = await store.content(lease);
    const input: SummarizeInput = {
      speakers: content.speakers.map((s) => ({
        id: s.id,
        label: speakerName(s),
        role: s.role,
      })),
      segments: content.segments.map((s) => ({
        speakerId: s.speaker_id,
        startMs: s.start_ms,
        text: s.text,
        bleedSuppressed: s.bleed_suppressed,
      })),
      signal: AbortSignal.timeout(STAGE_TIMEOUT_MS),
    };
    if (!content.segments.some((s) => !s.bleed_suppressed)) {
      await store.release(lease, "summarize", "failed", "no_speech");
      return reply({ status: "summary_failed" });
    }
    let summary: Summary;
    try {
      summary = await deps.summarizer.summarize(input);
    } catch (error) {
      const again = lease.attempts < MAX_SUMMARIZE_ATTEMPTS;
      await store.release(
        lease,
        "summarize",
        again ? "retry" : "failed",
        errorCode(error),
      );
      return again
        ? reply({ status: "retry" }, retryable(error) ? 503 : 500)
        : reply({ status: "summary_failed" });
    }
    const published = await store.publishSummary(
      lease,
      summary,
      deps.summarizer.model,
    );
    return reply({ status: published ? "ready" : "discarded" });
  }

  /** pre-erase: the account is marked deleting, so no stage publishes and
   * no request writes; its tracked uploads end; its objects are deleted.
   * post-erase (once its rows are gone): sweeps until nothing is left, and
   * says how much remains. */
  async function purge(userId: string, phase: "pre-erase" | "post-erase") {
    if (phase === "pre-erase") {
      const { sessions } = await store.markDeleting(userId);
      for (const uri of sessions) await deps.gcs.abortUploadSession(uri);
    }
    let remaining = 0;
    for (
      let sweep = 0;
      sweep < (phase === "pre-erase" ? 1 : POST_ERASE_SWEEPS);
      sweep++
    ) {
      remaining = 0;
      for (const prefix of accountPrefixes(userId))
        remaining += (await deps.gcs.deletePrefix(prefix)).remaining;
      if (remaining === 0) break;
    }
    return reply({ remaining });
  }

  /** Requeues stages whose lease expired or that were never leased, failing
   * those past their attempts, and deletes audio paused over quota too long. */
  async function reap() {
    let requeued = 0;
    for (const row of await store.stalled(REAP_BATCH)) {
      const next = await store.reap(row);
      if (!next) continue;
      await deps.tasks.enqueue(next.stage, next.task);
      requeued++;
    }
    let expired = 0;
    for (const row of await store.expiredPauses(REAP_BATCH)) {
      if (!(await store.expirePause(row))) continue;
      for (const prefix of recordingPrefixes(row.user_id, row.id))
        await deps.gcs.deletePrefix(prefix).catch(() => {});
      expired++;
    }
    return reply({ requeued, expired });
  }

  const app = new Hono();
  app.onError((error) => {
    logUnexpected("voice_worker", error);
    return reply({ error: "server_unavailable" }, 503);
  });
  app.use("*", async (c, next) => {
    if (c.req.method !== "POST")
      return reply({ error: "method_not_allowed" }, 405);
    if (!admitted(c.req.raw)) return reply({ error: "unauthorized" }, 401);
    await next();
  });
  app.post("/internal/voice/tasks/:stage", async (c) => {
    const stage = c.req.param("stage");
    if (stage !== "transcribe" && stage !== "summarize")
      return reply({ error: "not_found" }, 404);
    const task = await read(c.req.raw, taskInput);
    // A malformed task never parses on a retry either: 200 ends it.
    if (!task) return reply({ status: "invalid" });
    const acquired = await store.acquire(stage, task);
    if ("skip" in acquired) return reply({ status: acquired.skip });
    return stage === "transcribe"
      ? transcribe(acquired.lease)
      : summarize(acquired.lease);
  });
  app.post("/internal/voice/purge-user", async (c) => {
    const input = await read(c.req.raw, purgeInput);
    if (!input) return reply({ error: "invalid_input" }, 400);
    return purge(input.user_id, input.phase);
  });
  app.post("/internal/voice/reap", () => reap());
  app.notFound(() => reply({ error: "not_found" }, 404));
  return (request: Request) => app.fetch(request);
}

/** The Cloud Run front of the worker. */
export function createVoiceWorkerApp(
  config: StoreBindings & { workerSecret: string },
  deps: VoiceWorkerDeps,
) {
  const worker = createVoiceWorker(config, deps);
  return loggedFront(
    async (request) => {
      const rebuilt = rebuildRequest(request);
      return rebuilt instanceof Response ? rebuilt : worker(rebuilt);
    },
    () => reply({ error: "server_unavailable" }, 503),
  );
}
