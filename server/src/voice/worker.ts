// milton-voice-worker: the private service that runs voice stages, purges and
// the reaper (docs/voice.md). Cloud Run's invoker check admits only Cloud
// Tasks, Cloud Scheduler and the deletion services' accounts; a secret,
// compared in constant time, is the worker's own second check, and each
// caller has its own: stages and the reaper take the worker secret
// (X-Voice-Worker-Secret, as Cloud Tasks writes its OIDC token into
// Authorization), purges take only the purge secret (Authorization), and a
// purge must also name a deletion the database shows at that step.
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { FlacError } from "@milton/voice/flac";
import {
  TranscriptionError,
  type TranscriptionProvider,
} from "@milton/voice/stt/provider";
import {
  SummarizeError,
  type SummarizeInput,
} from "@milton/voice/summarize/gemini-summarize";
import type { Summary } from "@milton/voice/types";
import { bodyJson, boundRequest, loggedFront, rebuildRequest } from "../http";
import { database, StoreError, type StoreBindings } from "../store";
import { logUnexpected } from "../error-log";
import { GoogleError, networkFailure } from "./google";
import {
  accountPrefixes,
  clearRecordingStorage,
  recordingPrefixes,
  sttRawPrefix,
  type GcsClient,
} from "./gcs";
import {
  WORKER_SECRET_HEADER,
  type Stage,
  type StageTask,
  type TaskQueue,
} from "./tasks";
import { MAX_TRANSCRIBE_ATTEMPTS, voiceWorkerStore, type Lease } from "./store";
import { LeaseLostError, transcribeRecording } from "./transcribe";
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
  /** Windows transcribed at once; WINDOW_CONCURRENCY unless set. */
  windowConcurrency?: number;
}
export type VoiceWorkerSecrets = {
  workerSecret: string;
  purgeSecret: string;
  /** The worker secret before a rotation, still admitted for stages and the
   * reaper until the tasks queued under it are gone. */
  previousWorkerSecret?: string;
};

/** A stage's own deadline, inside Cloud Run's 900 s request timeout. */
export const STAGE_TIMEOUT_MS = 840_000;
/** Post-erase sweeps of every prefix before it reports what remains. */
export const POST_ERASE_SWEEPS = 5;
/** Recordings one reap pass looks at, of each kind. */
export const REAP_BATCH = 50;
/** audio/ objects one list page checks, pages walked, and orphans deleted in
 * one reap pass. Each pass resumes where the last stopped (voice_reaper), so
 * 10 pages of 1,000 a pass, every 5 minutes, walk 2.88 million objects a
 * day: the whole bucket within a day up to that size, at most 10 list calls
 * and 10 queries a pass. */
export const ORPHAN_PAGE_SIZE = 1_000;
export const ORPHAN_MAX_PAGES = 10;
export const ORPHAN_DELETE_CAP = 200;
export const ORPHAN_BUDGET_MS = 60_000;
/** A provider call's usage write is tried this many times, 0.5 s and then
 * 1 s apart, before its seconds wait for the stage's end (publish or
 * release), which adds them in its own transaction: a connection blip passes
 * in that time, and the paid transcript is never thrown away for it. */
export const USAGE_WRITE_TRIES = 3;
/** An audio/ object younger than this may belong to a finalize still
 * committing; the orphan sweep leaves it. */
export const ORPHAN_GRACE_MS = 10 * 60 * 1000;

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const taskInput = z.strictObject({
  user_id: z.string().regex(ACCOUNT_ID),
  recording_id: z.string().regex(UUID),
  stage_version: z.int().min(0),
});
const purgeInput = z.strictObject({
  operation_id: z.string().regex(UUID),
  user_id: z.string().regex(ACCOUNT_ID),
  phase: z.enum(["pre-erase", "post-erase"]),
});

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Whether a stage error may pass on a later try: a rate limit, an outage,
 * a dropped connection, a deadline, or a reply that could not be read or
 * parsed. Never a refused file, a blocked or truncated reply, or a 4xx. */
const retryable = (error: unknown) =>
  networkFailure(error) ||
  (error instanceof TranscriptionError && error.retryable) ||
  (error instanceof GoogleError && error.retryable) ||
  (error instanceof StoreError &&
    (error.code === "store_unavailable" || error.code === "server_busy")) ||
  (!(error instanceof FlacError) &&
    typeof error === "object" &&
    error !== null &&
    "retryable" in error &&
    error.retryable === true) ||
  (error instanceof Error && error.name === "TimeoutError");
const errorCode = (error: unknown) =>
  networkFailure(error)
    ? "network_error"
    : error instanceof Error && error.name === "TimeoutError"
      ? "timeout"
      : typeof error === "object" &&
          error !== null &&
          "code" in error &&
          typeof error.code === "string" &&
          /^[a-z0-9_]{1,40}$/.test(error.code)
        ? error.code
        : "stage_error";

/** The line the worker prints when a stage ends failed for good, through an
 * error, its tries used or the reaper; never on a retry, a discard or a
 * silent call (no_speech). Fixed codes only, the one the store records: no
 * account, recording, text or provider message. The log metric
 * milton-voice-stage-failed counts it (docs/deploy/alerts.md). */
export const stageFailedLine = (
  stage: "transcribe" | "summarize",
  reason: string,
) =>
  JSON.stringify({
    severity: "ERROR",
    message: "voice_stage_failed",
    stage,
    reason,
  });
const logStageFailed = (stage: "transcribe" | "summarize", reason: string) =>
  console.log(stageFailedLine(stage, reason));
/** The line printed when a stage's fast tries are used on an error that may
 * pass and it waits for a slow round (store.ts, SLOW_RETRY_SECONDS). A
 * WARNING, so it opens no alert; the stage-failed line follows only if the
 * last round fails too. Fixed codes only. */
export const stageWaitingLine = (
  stage: "transcribe" | "summarize",
  reason: string,
) =>
  JSON.stringify({
    severity: "WARNING",
    message: "voice_stage_waiting",
    stage,
    reason,
  });

/** The line printed for a stage task whose body does not parse: a broken
 * task shape (an enqueue and the worker disagreeing), which would otherwise
 * end with 200 unseen. The stage only; never the payload. ERROR, so it counts
 * in milton-errors and opens the release gate. */
export const invalidTaskLine = (stage: "transcribe" | "summarize") =>
  JSON.stringify({ severity: "ERROR", message: "voice_task_invalid", stage });

/** Constant-time equality of a presented secret with the expected one. */
const matches = (presented: string | null, expected: Buffer) => {
  const received = Buffer.from(presented ?? "");
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
};
const bearer = (request: Request) => {
  const authorization = request.headers.get("Authorization");
  return authorization?.startsWith("Bearer ") ? authorization.slice(7) : null;
};

export function createVoiceWorker(
  config: StoreBindings & VoiceWorkerSecrets,
  deps: VoiceWorkerDeps,
) {
  const store = voiceWorkerStore(database(config));
  const workerSecrets = [config.workerSecret, config.previousWorkerSecret]
    .filter((secret): secret is string => secret !== undefined)
    .map((secret) => Buffer.from(secret));
  const purgeSecret = Buffer.from(config.purgeSecret);
  /** Stages and the reaper: the worker secret only (or, during a rotation,
   * the one before it). Both are compared, so the time taken does not say
   * which matched. */
  const workerAdmitted = (request: Request) => {
    const presented =
      request.headers.get(WORKER_SECRET_HEADER) ?? bearer(request);
    return workerSecrets
      .map((secret) => matches(presented, secret))
      .some(Boolean);
  };
  /** Purges: the purge secret only, in Authorization. */
  const purgeAdmitted = (request: Request) =>
    matches(bearer(request), purgeSecret);
  const read = async <T>(request: Request, schema: z.ZodType<T>) => {
    const bounded = await boundRequest(request, 4096);
    if (bounded instanceof Response) return undefined;
    const parsed = schema.safeParse(bodyJson(await bounded.arrayBuffer()));
    return parsed.success ? parsed.data : undefined;
  };

  /** Queues a stage task and records that it was queued (enqueued_at), so
   * the reaper leaves it to Cloud Tasks. */
  async function enqueue(stage: Stage, task: StageTask) {
    await deps.tasks.enqueue(stage, task);
    await store.markEnqueued(task);
  }

  /** Deletes a live recording's stored audio (every track and window under
   * its prefixes) and forgets it once confirmed gone. Errors reach the
   * caller; nothing is forgotten unless every delete succeeded. */
  async function dropAudio(userId: string, recordingId: string) {
    let remaining = 0;
    for (const prefix of recordingPrefixes(userId, recordingId))
      remaining += (await deps.gcs.deletePrefix(prefix)).remaining;
    if (remaining !== 0) return false;
    await store.clearAudio(userId, recordingId);
    return true;
  }

  /** A stage stopped because its recording went away (deleted, or the
   * account closing): a window kept while the removal cleared its storage
   * would be left behind, so stt-raw/ is cleared again once nothing is
   * running. A lease lost to another stage keeps its windows for that one.
   * Errors are logged; the bucket's one-day rule is the last resort. */
  async function discarded(lease: Lease, uncountedSeconds = 0) {
    // Paid seconds whose usage write failed still count, the recording gone
    // or not (as recordProviderUsage counts them).
    if (uncountedSeconds > 0)
      await store
        .recordProviderUsage(lease, uncountedSeconds)
        .catch((error) => logUnexpected("voice_usage", error));
    try {
      const live = await store.liveRecordings([
        { user_id: lease.userId, id: lease.recordingId },
      ]);
      if (!live.size)
        await deps.gcs.deletePrefix(
          sttRawPrefix(lease.userId, lease.recordingId),
        );
    } catch (error) {
      logUnexpected("voice_clear_windows", error);
    }
    return reply({ status: "discarded" });
  }

  /** Ends a try that threw. An error that may pass is tried again through
   * Cloud Tasks (503) while the round has tries left, then waits for a slow
   * round (200, so Cloud Tasks drops the task and the reaper requeues it
   * when due), and fails only after the last round. Any other error fails
   * at once. */
  async function stageEnded(
    lease: Lease,
    stage: "transcribe" | "summarize",
    code: string,
    mayPass: boolean,
    uncountedSeconds = 0,
  ) {
    const failedStatus = stage === "transcribe" ? "failed" : "summary_failed";
    const max =
      stage === "transcribe" ? MAX_TRANSCRIBE_ATTEMPTS : MAX_SUMMARIZE_ATTEMPTS;
    if (mayPass && lease.attempts < max) {
      await store.release(lease, stage, "retry", code, uncountedSeconds);
      return reply({ status: "retry" }, 503);
    }
    const end = await store.release(
      lease,
      stage,
      mayPass ? "exhausted" : "failed",
      code,
      uncountedSeconds,
    );
    if (end === "waiting") {
      console.log(stageWaitingLine(stage, code));
      return reply({ status: "waiting" });
    }
    if (end === "failed") logStageFailed(stage, code);
    return reply({ status: failedStatus });
  }

  /** Ends a stage that failed outside the provider (a publish): a database
   * that may answer later, so tried again like a provider outage. */
  async function publishFailed(
    lease: Lease,
    stage: "transcribe" | "summarize",
    error: unknown,
    uncountedSeconds = 0,
  ) {
    logUnexpected("voice_publish", error);
    return stageEnded(lease, stage, "publish_failed", true, uncountedSeconds);
  }

  async function transcribe(lease: Lease) {
    const tracks = lease.recording.audio_tracks ?? [];
    // Seconds paid for whose usage write failed USAGE_WRITE_TRIES times:
    // counted by whatever ends the stage.
    const uncounted = { seconds: 0 };
    const countUsage = async (seconds: number) => {
      for (let tries = 1; ; tries++)
        try {
          return await store.recordProviderUsage(lease, seconds);
        } catch (error) {
          if (tries >= USAGE_WRITE_TRIES) {
            logUnexpected("voice_usage", error);
            uncounted.seconds += Math.ceil(seconds);
            return;
          }
          await new Promise((done) => setTimeout(done, 500 * tries));
        }
    };
    let result;
    try {
      if (!tracks.length) throw new FlacError("truncated");
      result = await transcribeRecording(
        {
          gcs: deps.gcs,
          provider: deps.provider,
          signal: AbortSignal.timeout(STAGE_TIMEOUT_MS),
          verifyActive: () => store.leaseActive(lease),
          onProviderUsage: countUsage,
          ...(deps.windowConcurrency
            ? { concurrency: deps.windowConcurrency }
            : {}),
        },
        {
          userId: lease.userId,
          recordingId: lease.recordingId,
          captureMode: lease.recording.capture_mode,
          tracks,
        },
      );
    } catch (error) {
      // Deleted, closing or taken over meanwhile: nothing more to do.
      if (error instanceof LeaseLostError)
        return discarded(lease, uncounted.seconds);
      if (
        !(error instanceof TranscriptionError) &&
        !(error instanceof FlacError)
      )
        logUnexpected("voice_transcribe", error);
      // Only what may pass later is tried again; a refused file, a blocked
      // or truncated reply or a 4xx fails at once.
      return stageEnded(
        lease,
        "transcribe",
        errorCode(error),
        retryable(error),
        uncounted.seconds,
      );
    }
    let published;
    try {
      published = await store.publishTranscript(
        lease,
        result,
        uncounted.seconds,
      );
    } catch (error) {
      return publishFailed(lease, "transcribe", error, uncounted.seconds);
    }
    // Deleted, or the account began closing, meanwhile: nothing was kept
    // (the publish counted any uncounted seconds before its fence).
    if (!published) return discarded(lease);
    // The windows' transcripts are stored now; their copies go.
    await deps.gcs
      .deletePrefix(sttRawPrefix(lease.userId, lease.recordingId))
      .catch((error) => logUnexpected("voice_clear_windows", error));
    // A lost enqueue is requeued by the reaper (store.ts, STALLED).
    await enqueue("summarize", {
      user_id: lease.userId,
      recording_id: lease.recordingId,
      stage_version: published.stage_version,
    }).catch((error) => logUnexpected("voice_enqueue", error));
    // Kept only until transcribed; a failed delete is retried by the reaper.
    if (published.recording.audio_retention === "delete_after_stt")
      await dropAudio(lease.userId, lease.recordingId).catch((error) =>
        logUnexpected("voice_clear_audio", error),
      );
    return reply({ status: "transcript_ready" });
  }

  async function summarize(lease: Lease) {
    let summary: Summary | "silent";
    try {
      // Read inside the try, like the summarizer call: a database error
      // here ends the stage the same way, releasing the lease, instead of
      // answering 503 while still holding it.
      const content = await store.content(lease);
      // A silent call: a normal outcome, so no stage-failed line.
      summary = !content.segments.some((s) => !s.bleed_suppressed)
        ? "silent"
        : await deps.summarizer.summarize({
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
          });
    } catch (error) {
      // As in transcribe: anything but the summarizer's own refusal is
      // logged (its class and code only).
      if (!(error instanceof SummarizeError))
        logUnexpected("voice_summarize", error);
      return stageEnded(lease, "summarize", errorCode(error), retryable(error));
    }
    if (summary === "silent") {
      await store.release(lease, "summarize", "failed", "no_speech");
      return reply({ status: "summary_failed" });
    }
    let published;
    try {
      published = await store.publishSummary(
        lease,
        summary,
        deps.summarizer.model,
      );
    } catch (error) {
      return publishFailed(lease, "summarize", error);
    }
    return reply({ status: published ? "ready" : "discarded" });
  }

  /** pre-erase: the account is marked deleting, so no stage publishes and
   * no request writes; every tracked upload is ended (any failure fails the
   * call, the sessions kept for its retry); its objects are deleted; then
   * the sessions are forgotten. post-erase (once its rows are gone): sweeps
   * until nothing is left, and says how much remains. */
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
    if (phase === "pre-erase") await store.clearUploadSessions(userId);
    return reply({ remaining });
  }

  /** One pass of upkeep, each kind bounded and each item on its own, so
   * one failure never ends the pass:
   * - requeues stages whose lease expired, whose task or enqueue was lost,
   *   or whose slow round is due, failing those past their round's tries;
   * - tombstones uploads abandoned over a day;
   * - clears tombstones' storage (sessions ended, objects deleted, checked
   *   empty) before marking it cleared;
   * - deletes audio due under its retention (delete_after_stt left over or
   *   failed 7 days ago, 30d past finalize);
   * - deletes audio paused over quota for 60 days, then ends the recording
   *   failed (quota_expired);
   * - deletes audio/ objects no live recording owns.
   * If any step or item threw, the pass still finishes but answers 503
   * with its counts, so a reap that keeps failing stops the passes
   * milton-voice-reap-passes counts and pages (docs/deploy/alerts.md). */
  async function reap() {
    let failed = false;
    /** Runs one step or item; a throw is logged and marks the pass failed. */
    const attempt = async (where: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (error) {
        failed = true;
        logUnexpected(where, error);
      }
    };
    let requeued = 0;
    await attempt("voice_reap", async () => {
      for (const row of await store.stalled(REAP_BATCH))
        await attempt("voice_reap", async () => {
          const next = await store.reap(row);
          if (!next) return;
          if (next.failed) return logStageFailed(next.failed, next.reason);
          await enqueue(next.stage, next.task);
          requeued++;
        });
    });
    let abandoned = 0;
    await attempt("voice_reap_abandon", async () => {
      for (const row of await store.staleUploads(REAP_BATCH))
        await attempt("voice_reap_abandon", async () => {
          if (await store.abandonUpload(row)) abandoned++;
        });
    });
    let cleared = 0;
    await attempt("voice_reap_clear", async () => {
      for (const row of await store.pendingClears(REAP_BATCH))
        await attempt("voice_reap_clear", async () => {
          if (
            await clearRecordingStorage(
              deps.gcs,
              row.user_id,
              row.id,
              row.sessions,
            )
          ) {
            await store.markStorageCleared(row.user_id, row.id);
            cleared++;
          }
        });
    });
    let retained = 0;
    await attempt("voice_reap_retention", async () => {
      for (const row of await store.retentionDue(REAP_BATCH))
        await attempt("voice_reap_retention", async () => {
          if (await dropAudio(row.user_id, row.id)) retained++;
        });
    });
    let expired = 0;
    await attempt("voice_reap_paused", async () => {
      for (const row of await store.pausedExpired(REAP_BATCH))
        await attempt("voice_reap_paused", async () => {
          // The audio first: a recording ended with its audio still stored
          // would keep it. Until it is ended, a repeat pass finds it again.
          if (
            (await dropAudio(row.user_id, row.id)) &&
            (await store.expirePaused(row))
          )
            expired++;
        });
    });
    let orphans = 0;
    await attempt("voice_reap_orphans", async () => {
      orphans = await sweepOrphans();
    });
    return reply(
      { requeued, abandoned, cleared, retained, expired, orphans },
      failed ? 503 : 200,
    );
  }

  /** Walks audio/{account}/{recording}/ pages from where the last pass
   * stopped (up to ORPHAN_MAX_PAGES pages, ORPHAN_DELETE_CAP deletes, or
   * ORPHAN_BUDGET_MS) and deletes objects older than the grace whose
   * recording is not live on an active account (erased, tombstoned or never
   * recorded). Where it stopped is kept for the next pass; a walk that
   * reaches the end starts again at the top. */
  async function sweepOrphans() {
    const started = Date.now();
    const cutoff = started - ORPHAN_GRACE_MS;
    let deleted = 0;
    // The last object name examined: the listing resumes at it (startOffset
    // includes it, so it is skipped), or at the top when null.
    let cursor = await store.orphanCursor();
    // Every page of one listing repeats its startOffset beside the page
    // token, as Cloud Storage expects the same query on each page.
    const from = cursor;
    let pageToken: string | undefined;
    let stopped = false;
    try {
      for (let page = 0; page < ORPHAN_MAX_PAGES && !stopped; page++) {
        if (
          deleted >= ORPHAN_DELETE_CAP ||
          Date.now() - started >= ORPHAN_BUDGET_MS
        )
          break;
        const { items, next } = await deps.gcs.listObjects("audio/", {
          maxResults: ORPHAN_PAGE_SIZE,
          ...(from ? { startOffset: from } : {}),
          ...(pageToken ? { pageToken } : {}),
        });
        const parsed = items
          .filter((item) => item.name !== from)
          .map((item) => {
            const updated = item.updated ? Date.parse(item.updated) : NaN;
            const [, userId, recordingId] = item.name.split("/");
            const candidate =
              updated < cutoff &&
              !!userId &&
              !!recordingId &&
              ACCOUNT_ID.test(userId) &&
              UUID.test(recordingId);
            return { name: item.name, userId, recordingId, candidate };
          });
        const found = parsed.filter((p) => p.candidate);
        const live = found.length
          ? await store.liveRecordings([
              ...new Map(
                found.map((f) => [
                  `${f.userId}/${f.recordingId}`,
                  { user_id: f.userId!, id: f.recordingId! },
                ]),
              ).values(),
            ])
          : new Set<string>();
        for (const p of parsed) {
          if (p.candidate && !live.has(`${p.userId}/${p.recordingId}`)) {
            if (deleted >= ORPHAN_DELETE_CAP) {
              stopped = true;
              break;
            }
            await deps.gcs.deleteObject(p.name);
            deleted++;
          }
          cursor = p.name;
        }
        if (stopped) break;
        if (!next) {
          // The end: the next pass starts at the top.
          cursor = null;
          break;
        }
        pageToken = next;
      }
    } finally {
      // Kept even when a call threw, so the next pass resumes after what
      // this one examined.
      await store.saveOrphanCursor(cursor);
    }
    return deleted;
  }

  const app = new Hono();
  app.onError((error) => {
    logUnexpected("voice_worker", error);
    return reply({ error: "server_unavailable" }, 503);
  });
  app.use("*", async (c, next) => {
    if (c.req.method !== "POST")
      return reply({ error: "method_not_allowed" }, 405);
    const admitted =
      c.req.path === "/internal/voice/purge-user"
        ? purgeAdmitted(c.req.raw)
        : workerAdmitted(c.req.raw);
    if (!admitted) return reply({ error: "unauthorized" }, 401);
    await next();
  });
  app.post("/internal/voice/tasks/:stage", async (c) => {
    const stage = c.req.param("stage");
    if (stage !== "transcribe" && stage !== "summarize")
      return reply({ error: "not_found" }, 404);
    const task = await read(c.req.raw, taskInput);
    // A malformed task never parses on a retry either: 200 ends it, and one
    // fixed line (never the payload) says a task shape broke.
    if (!task) {
      console.log(invalidTaskLine(stage));
      return reply({ status: "invalid" });
    }
    const acquired = await store.acquire(stage, task);
    if ("skip" in acquired) {
      if (acquired.failed) logStageFailed(stage, acquired.failed);
      return reply({ status: acquired.skip });
    }
    return stage === "transcribe"
      ? transcribe(acquired.lease)
      : summarize(acquired.lease);
  });
  app.post("/internal/voice/purge-user", async (c) => {
    const input = await read(c.req.raw, purgeInput);
    if (!input) return reply({ error: "invalid_input" }, 400);
    // Only a deletion of this account at this phase's step: anything else
    // touches nothing.
    if (
      !(await store.verifyPurgeOperation(
        input.operation_id,
        input.user_id,
        input.phase,
      ))
    )
      return reply({ error: "forbidden" }, 403);
    return purge(input.user_id, input.phase);
  });
  app.post("/internal/voice/reap", () => reap());
  app.notFound(() => reply({ error: "not_found" }, 404));
  return (request: Request) => app.fetch(request);
}

/** The Cloud Run front of the worker. */
export function createVoiceWorkerApp(
  config: StoreBindings & VoiceWorkerSecrets,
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
