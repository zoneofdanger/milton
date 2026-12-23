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
import {
  ACCOUNT_ID,
  UUID,
  type RecordingStatus,
  type Summary,
} from "@milton/voice/types";
import { bodyJson, boundRequest, loggedFront, rebuildRequest } from "../http";
import { database, StoreError, type StoreBindings } from "../store";
import { dataRejected } from "../store/database";
import { logUnexpected } from "../error-log";
import { GoogleError, networkFailure } from "./google";
import {
  accountPrefixes,
  VOICE_PREFIXES,
  clearRecordingStorage,
  DELETE_CONCURRENCY,
  recordingPrefixes,
  stoppedByBudget,
  sttRawPrefix,
  type GcsClient,
} from "./gcs";
import { STT_WRITE_TIMEOUT_MS } from "./config";
import { inPool } from "./pool";
import { PURGE_BUDGET_MS } from "./purge-client";
import { WORKER_SECRET_HEADER, type TaskQueue } from "./tasks";
import {
  OVERDUE_LINE_SECONDS,
  voiceWorkerStore,
  type Lease,
  type NextTry,
} from "./store";
import {
  DeadlineError,
  LeaseLostError,
  transcribeRecording,
} from "./transcribe";
import { speakerName } from "./names";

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
  /** The clock a stage's deadline is read against; tests set it. */
  now?: () => number;
  /** Waits `ms`: a pre-erase's wait for writes in flight; tests set it. */
  sleep?: (ms: number) => Promise<void>;
}
export type VoiceWorkerSecrets = {
  workerSecret: string;
  purgeSecret: string;
  /** The worker secret before a rotation, still admitted for stages and the
   * reaper until the tasks queued under it are gone. */
  previousWorkerSecret?: string;
  /** The purge secret before a rotation, still admitted for purges until
   * every caller sends the new one. */
  previousPurgeSecret?: string;
};

/** A stage's own deadline, from when it takes its lease. Cloud Run ends a
 * request at 900 s, and around the stage come:
 * - before it, acquire: one transaction whose statements are each bounded by
 *   the voice login's 30 s statement timeout (10 s lock timeout); 30 s;
 * - at it, the keep of a reply that arrived just before it, which the
 *   deadline does not stop (transcribe.ts, keep): STT_WRITE_TIMEOUT_MS, 20 s;
 * - after it, the publish: one transaction of about ten statements, each
 *   bounded the same way. It takes well under a second on a normal day; 60 s
 *   is a budget, not a bound, as each statement could in principle take 30 s.
 *   A try that does not publish releases instead (one transaction) and
 *   enqueues its next try (10 s, tasks.ts), within the same 60 s;
 * - then cleanup: enqueueing the summary (10 s), the storage deletes
 *   (CLEANUP_STORAGE_MS, one signal for all of them) and forgetting deleted
 *   audio: two transactions of two or three short statements (its claim
 *   before the deletes, its record after), 30 s, a budget like the
 *   publish's, each statement bounded the same way: 80 s.
 * 30 + 690 + 20 + 60 + 80 = 880 s, 20 s inside Cloud Run's limit. */
export const STAGE_TIMEOUT_MS = 690_000;
/** The rest of a stage's request, as above: acquire, a reply's keep, then
 * the publish or release, then cleanup. STAGE_TIMEOUT_MS plus this stays
 * inside the worker's request timeout (server/deploy/voice-runtime.json,
 * tested). */
export const STAGE_TAIL_MS = 30_000 + STT_WRITE_TIMEOUT_MS + 60_000 + 80_000;
/** Every storage delete after a publish (the windows' copies and, under
 * delete_after_stt, the audio) shares this; what is left is the reaper's. */
export const CLEANUP_STORAGE_MS = 40_000;
/** Recordings a pre-erase deletes per statement. A recording's rows are
 * mostly its segments: a 4-hour call is a few thousand, with about 110
 * search chunks, removed through their foreign keys' indexes
 * (voice_segments_speaker, 0020). Measured on a local PostgreSQL 18
 * (2026-12-16, 200 recordings of 4 speakers, 4,000 segments and 110 chunks
 * each, warm cache): 20 recordings took 57 to 68 ms a statement, 50 took 133
 * to 200 ms and 100 took 276 to 335 ms. 50 leaves over a hundredfold margin
 * under the voice login's 30 s statement timeout for Neon's slower storage
 * and a cold cache, not measured there. Without batches the erase's one
 * cascade from users could outrun its 20 s timeout on a large account and
 * never finish. */
export const PURGE_ROW_BATCH = 50;
/** Recordings one reap pass looks at, of each kind. */
export const REAP_BATCH = 50;
/** Objects one list page checks (1,000, the most Cloud Storage returns),
 * pages walked, orphans deleted and time spent in one reap pass. Each pass
 * resumes where the last stopped (voice_reaper), so a day's walk is
 * ORPHAN_MAX_PAGES pages of ORPHAN_PAGE_SIZE for each pass in a day (one
 * each period of the reap job's schedule, server/deploy/voice-runtime.json),
 * and a bucket up to that size is walked whole within a day, at most
 * ORPHAN_MAX_PAGES queries a pass. 200 deletes
 * bounds what one pass could remove if it judged live objects orphans,
 * while DELETE_CONCURRENCY at a time clears them in seconds. 60 s of the
 * reap job's 300 s Scheduler deadline, as the last of its steps, bounds
 * every list and delete call of the sweep. */
export const ORPHAN_PAGE_SIZE = 1_000;
export const ORPHAN_MAX_PAGES = 10;
export const ORPHAN_DELETE_CAP = 200;
export const ORPHAN_BUDGET_MS = 60_000;
/** Every step of a reap pass before the orphan sweep (requeues, abandoned
 * uploads, tombstones' storage, retention): their storage and task calls
 * share this one deadline, and no item starts after it, so the pass ends
 * inside Cloud Scheduler's 300 s attempt deadline (voice-runtime.ts):
 * 150 s, plus a statement already running when it passes (the voice
 * runtime's 30 s statement timeout), plus the sweep's ORPHAN_BUDGET_MS and
 * its last statement (30 s), is 270 s. An item it stops is left for the
 * next pass, five minutes later. */
export const REAP_ITEMS_BUDGET_MS = 150_000;
/** A provider call's usage write is tried this many times, 0.5 s and then
 * 1 s apart: a connection blip passes in that time. One that still fails
 * is not counted, and logs one voice_usage line (class and code, no
 * account or recording); the paid transcript is never thrown away for it.
 * The cost is an undercount: the usage is the quota's soft cap and a
 * record of transcription's provider spend (summary calls write none), and
 * billing does not read it (docs/voice.md). The write is not idempotent: one
 * whose commit landed but whose reply was lost is tried again and counts the
 * window twice, erring toward the cap. */
export const USAGE_WRITE_TRIES = 3;
/** The only objects the orphan sweep may delete: the voice services' own. */
const ORPHAN_PREFIXES = new Set<string>(VOICE_PREFIXES);
/** An object younger than this may belong to a recording whose create or
 * finalize is still committing; the orphan sweep leaves it. */
export const ORPHAN_GRACE_MS = 10 * 60 * 1000;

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
 * parsed. Never a refused file, a blocked or cut-off reply, or a 4xx. Each
 * error class that may pass says so in its own typed `retryable`. */
const retryable = (error: unknown) =>
  networkFailure(error) ||
  ((error instanceof TranscriptionError ||
    error instanceof SummarizeError ||
    error instanceof GoogleError) &&
    error.retryable) ||
  (error instanceof StoreError &&
    (error.code === "store_unavailable" || error.code === "server_busy")) ||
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
/** A stage whose next try is this far off prints the waiting line: the
 * schedule's first two waits (30 s, 2 minutes; store.ts, RETRY_SECONDS) pass
 * a blip unremarked, and from the third (15 minutes) an error has outlasted
 * them. */
export const WAITING_LINE_SECONDS = 15 * 60;
/** The line printed when a stage enters a wait of WAITING_LINE_SECONDS or
 * more for its next try, on an error that may pass or a worker that died
 * mid-try (stalled). A WARNING; milton-voice-stage-waiting counts it and two
 * in 2 hours page (docs/deploy/alerts.md). The stage-failed line follows
 * only if the schedule is used up. Fixed codes only. */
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

/** The line the reaper prints, on each pass, for each stage it enqueues
 * again that has been due for OVERDUE_LINE_SECONDS or more (store.ts): every
 * task is held up, or the queue is more than an hour behind. A WARNING;
 * milton-voice-stage-overdue counts it and pages. Fixed codes only. */
export const stageOverdueLine = (stage: "transcribe" | "summarize") =>
  JSON.stringify({
    severity: "WARNING",
    message: "voice_stage_overdue",
    stage,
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
  const secrets = (...given: (string | undefined)[]) =>
    given
      .filter((secret): secret is string => secret !== undefined)
      .map((secret) => Buffer.from(secret));
  const workerSecrets = secrets(
    config.workerSecret,
    config.previousWorkerSecret,
  );
  const purgeSecrets = secrets(config.purgeSecret, config.previousPurgeSecret);
  /** Whether the presented secret is one of these (the current one or,
   * during a rotation, the one before it). Each is compared, so the time
   * taken does not say which matched. */
  const admits = (presented: string | null, accepted: Buffer[]) =>
    accepted.map((secret) => matches(presented, secret)).some(Boolean);
  /** Stages and the reaper: the worker secret, only in its header (Cloud
   * Tasks' own OIDC token fills Authorization). */
  const workerAdmitted = (request: Request) =>
    admits(request.headers.get(WORKER_SECRET_HEADER), workerSecrets);
  /** Purges: the purge secret, only in Authorization. */
  const purgeAdmitted = (request: Request) =>
    admits(bearer(request), purgeSecrets);
  const read = async <T>(request: Request, schema: z.ZodType<T>) => {
    const bounded = await boundRequest(request, 4096);
    if (bounded instanceof Response) return undefined;
    const parsed = schema.safeParse(bodyJson(await bounded.arrayBuffer()));
    return parsed.success ? parsed.data : undefined;
  };
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  /** Queues a stage's next try, recorded first: a lost enqueue is queued
   * again by the reaper once the try is overdue (store.ts, DUE), under the
   * name of its round. */
  const enqueue = (next: NextTry, signal?: AbortSignal) =>
    deps.tasks.enqueue(next.stage, next.task, {
      ...(next.at ? { at: next.at } : {}),
      ...(next.round ? { round: next.round } : {}),
      ...(signal ? { signal } : {}),
    });

  /** Deletes a live recording's stored audio if it is due (store.ts,
   * AUDIO_DUE): claimed in the database first, so nothing admits it again
   * while its objects go, then every object under its prefixes deleted, then
   * recorded gone. A claim whose deletes fail stays claimed, and the
   * reaper finishes it (clearClaimed). Errors reach the caller. True when
   * claimed and cleared. */
  async function dropAudio(
    userId: string,
    recordingId: string,
    signal?: AbortSignal,
  ) {
    if (!(await store.claimAudio(userId, recordingId))) return false;
    return clearClaimed(userId, recordingId, signal);
  }
  /** Deletes a claimed recording's objects and records them gone. */
  async function clearClaimed(
    userId: string,
    recordingId: string,
    signal?: AbortSignal,
  ) {
    let remaining = 0;
    for (const prefix of recordingPrefixes(userId, recordingId))
      remaining += (await deps.gcs.deletePrefix(prefix, { signal })).remaining;
    if (remaining !== 0) return false;
    await store.audioCleared(userId, recordingId);
    return true;
  }

  /** A stage stopped because its lease no longer holds (the recording
   * deleted, the account closing, or another stage took over). What it
   * wrote is cleared by whatever removed the recording or account, after
   * the time any write that passed its lease check can land
   * (RECORDING_SETTLE_SECONDS, ACCOUNT_SETTLE_SECONDS); a lease lost to
   * another stage leaves its windows for that one. */
  async function discarded() {
    return reply({ status: "discarded" });
  }

  /** Ends a try that did not finish (store.ts, release): its next try is
   * recorded and enqueued, or the stage fails. Every outcome recorded
   * answers 200, so Cloud Tasks' own retries cover only a worker that did
   * not answer. A lease lost meanwhile records nothing and is a discard. */
  async function stageEnded(
    lease: Lease,
    stage: "transcribe" | "summarize",
    outcome: "continue" | "retry" | "failed",
    code: string,
    progress = false,
    unreadable = 0,
  ) {
    const end = await store.release(
      lease,
      stage,
      outcome,
      code,
      progress,
      unreadable,
    );
    if (!end) return discarded();
    if ("failed" in end) {
      logStageFailed(stage, code);
      return reply({ status: end.failed });
    }
    if (end.waitSeconds >= WAITING_LINE_SECONDS)
      console.log(stageWaitingLine(stage, code));
    await enqueue(end).catch((error) => logUnexpected("voice_enqueue", error));
    return reply({ status: outcome === "continue" ? "continued" : "retry" });
  }

  /** Ends a stage whose publish failed: a database that may answer later
   * (unavailable or busy) is tried again like a provider outage, as
   * publish_failed; a publish refused for its data (a constraint or data
   * exception the transcript breaks) would be on every try, so it fails at
   * once, with the store's code where it has one. */
  async function publishFailed(
    lease: Lease,
    stage: "transcribe" | "summarize",
    error: unknown,
  ) {
    logUnexpected("voice_publish", error);
    if (dataRejected(error))
      return stageEnded(lease, stage, "failed", "publish_failed");
    return retryable(error)
      ? stageEnded(lease, stage, "retry", "publish_failed")
      : stageEnded(lease, stage, "failed", errorCode(error));
  }

  async function transcribe(lease: Lease) {
    const tracks = lease.recording.audio_tracks ?? [];
    // Windows newly paid for and kept in this try: its progress.
    let kept = 0;
    // The highest count of unreadable replies a window reached in this try:
    // the wait before the next (store.ts, release).
    let unreadable = 0;
    const now = deps.now ?? Date.now;
    const countUsage = async (seconds: number) => {
      for (let tries = 1; ; tries++)
        try {
          return await store.recordProviderUsage(lease, seconds);
        } catch (error) {
          if (tries >= USAGE_WRITE_TRIES) {
            // Not counted (USAGE_WRITE_TRIES): the class and code only.
            logUnexpected("voice_usage", error);
            return;
          }
          await new Promise((done) => setTimeout(done, 500 * tries));
        }
    };
    // Nothing to transcribe: finalize records every track, so this is a row
    // that lost them, and no try would find any.
    if (!tracks.length)
      return stageEnded(lease, "transcribe", "failed", "no_audio");
    let result;
    try {
      result = await transcribeRecording(
        {
          gcs: deps.gcs,
          provider: deps.provider,
          signal: AbortSignal.timeout(STAGE_TIMEOUT_MS),
          deadlineAt: now() + STAGE_TIMEOUT_MS,
          now,
          onWindowKept: () => void kept++,
          onUnreadable: (count) =>
            void (unreadable = Math.max(unreadable, count)),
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
          personRetries: lease.recording.person_retries,
        },
      );
    } catch (error) {
      // Deleted, closing or taken over meanwhile: nothing more to do.
      if (error instanceof LeaseLostError) return discarded();
      // New windows kept waive the retry slot (store.ts, release); a window
      // unreadable every time is bounded by its own count (UNREADABLE_TRIES),
      // which also sets the wait.
      const progress = kept > 0;
      // Out of time: not a failure. With new windows kept the next try is
      // due at once; with none, the try is spent like an error's.
      if (error instanceof DeadlineError)
        return stageEnded(
          lease,
          "transcribe",
          progress ? "continue" : "retry",
          "deadline",
          progress,
        );
      if (
        !(error instanceof TranscriptionError) &&
        !(error instanceof FlacError)
      )
        logUnexpected("voice_transcribe", error);
      // Only what may pass later is tried again; a refused file, a blocked
      // reply, a piece cut off below SPLIT_FLOOR_MS, a window whose
      // unreadable replies reach UNREADABLE_TRIES or a 4xx fails at once.
      return stageEnded(
        lease,
        "transcribe",
        retryable(error) ? "retry" : "failed",
        errorCode(error),
        progress,
        unreadable,
      );
    }
    let published;
    try {
      published = await store.publishTranscript(lease, result);
    } catch (error) {
      return publishFailed(lease, "transcribe", error);
    }
    // Deleted, or the account began closing, meanwhile: nothing was kept.
    if (!published) return discarded();
    // A lost enqueue is queued again by the reaper (store.ts, DUE).
    await enqueue({
      stage: "summarize",
      task: {
        user_id: lease.userId,
        recording_id: lease.recordingId,
        stage_version: published.stage_version,
      },
      waitSeconds: 0,
    }).catch((error) => logUnexpected("voice_enqueue", error));
    const cleanup = AbortSignal.timeout(CLEANUP_STORAGE_MS);
    // The windows' transcripts are stored now; their copies go (or go with
    // the bucket's one-day rule).
    await deps.gcs
      .deletePrefix(sttRawPrefix(lease.userId, lease.recordingId), {
        signal: cleanup,
      })
      .catch((error) => logUnexpected("voice_clear_windows", error));
    // Kept only until transcribed; a failed delete is retried by the reaper.
    if (published.recording.audio_retention === "delete_after_stt")
      await dropAudio(lease.userId, lease.recordingId, cleanup).catch((error) =>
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
      summary = !content.segments.length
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
            })),
            signal: AbortSignal.timeout(STAGE_TIMEOUT_MS),
          });
    } catch (error) {
      // As in transcribe: anything but the summarizer's own refusal is
      // logged (its class and code only).
      if (!(error instanceof SummarizeError))
        logUnexpected("voice_summarize", error);
      return stageEnded(
        lease,
        "summarize",
        retryable(error) ? "retry" : "failed",
        errorCode(error),
      );
    }
    if (summary === "silent") {
      // A normal outcome: no stage-failed line.
      const end = await store.release(
        lease,
        "summarize",
        "failed",
        "no_speech",
      );
      if (!end || !("failed" in end)) return discarded();
      return reply({ status: end.failed });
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

  /** One purge call (docs/voice.md, "Deletion"). pre-erase: the account is
   * marked deleting, so no stage publishes and no request writes; every
   * tracked upload is ended (a failed abort fails the call, the sessions of
   * recordings not wholly ended kept for its retry); it waits until no write
   * that passed its check before the marking can still land (store.ts,
   * markDeleting), then deletes the account's objects and its recordings in
   * batches (PURGE_ROW_BATCH). post-erase, once the rows are gone, deletes
   * the objects again. Either answers 200 { finished: true } once nothing is
   * left, or 200 { finished: false }, keeping what it did, when
   * PURGE_BUDGET_MS is spent (checked between batches; its storage calls
   * stop at it) or objects remain
   * that it could not delete. Not finished is expected, never an ERROR line:
   * a 5xx from this route means a fault. */
  async function purge({
    operation_id: operationId,
    user_id: userId,
    phase,
  }: z.infer<typeof purgeInput>) {
    const deadline = Date.now() + PURGE_BUDGET_MS;
    const spent = () => Date.now() >= deadline;
    const unfinished = () => reply({ finished: false });
    // Stops an upload's ending or a prefix's deletes at the budget; what they
    // did stays done. A storage call timed out or stopped once the budget is
    // spent is not finished, not a fault.
    const stop = AbortSignal.timeout(PURGE_BUDGET_MS);
    /** Thrown in place of a storage call's failure when the budget stopped
     * it, read as that call fails. inPool throws the upload ending's first
     * failure only once the endings beside it settle, by when the budget may
     * be spent, so one that failed with budget left would read as not
     * finished. A prefix's deletes are one call here. */
    const stopped = new Error("stopped_by_budget");
    const storage = async <T>(call: () => Promise<T>) => {
      try {
        return await call();
      } catch (error) {
        throw stoppedByBudget(error, stop.aborted || spent()) ? stopped : error;
      }
    };
    // Only a deletion of this account at this phase's step: anything else
    // touches nothing.
    if (!(await store.verifyPurgeOperation(operationId, userId, phase)))
      return reply({ error: "forbidden" }, 403);
    if (phase === "pre-erase") {
      const marked = await store.markDeleting(userId);
      // The settle time is a moment, so what ending the uploads takes counts
      // toward the wait.
      const settled = Date.now() + marked.settleMs;
      // Each recording's sessions are forgotten once all of its own are
      // ended, even in a call where another abort failed, so a retry does
      // not start over.
      const ended: string[] = [];
      let ending: { complete: boolean };
      try {
        ending = await inPool(
          marked.sessions.length,
          DELETE_CONCURRENCY,
          async (n) => {
            const { id, uris } = marked.sessions[n]!;
            for (const uri of uris)
              await storage(() =>
                deps.gcs.abortUploadSession(uri, { signal: stop }),
              );
            ended.push(id);
          },
          { canStart: () => !spent() },
        );
      } catch (error) {
        if (error === stopped) return unfinished();
        throw error;
      } finally {
        if (ended.length) await store.clearUploadSessions(userId, ended);
      }
      if (!ending.complete) return unfinished();
      // Writes that passed their check before the marking may still land:
      // nothing is swept before they cannot, as that sweep would have to be
      // made again.
      const wait = settled - Date.now();
      if (wait > deadline - Date.now()) return unfinished();
      if (wait > 0) await sleep(wait);
    }
    // A prefix past DELETE_PREFIX_LIMIT (gcs.ts) says what remains, and the
    // next pass goes on. The budget is checked before each prefix and each
    // row batch, and a prefix's deletes stop at it, so a call answers not
    // finished within PURGE_TIMEOUT_MS instead of being cut off.
    for (;;) {
      let remaining = 0;
      let deleted = 0;
      for (const prefix of accountPrefixes(userId)) {
        if (spent()) return unfinished();
        let prefixResult;
        try {
          prefixResult = await storage(() =>
            deps.gcs.deletePrefix(prefix, { signal: stop }),
          );
        } catch (error) {
          if (error === stopped) return unfinished();
          throw error;
        }
        remaining += prefixResult.remaining;
        deleted += prefixResult.deleted;
      }
      if (remaining === 0) break;
      // Objects left though this pass deleted none: another would find the
      // same, so the deletion's next attempt tries again.
      if (deleted === 0 || spent()) return unfinished();
    }
    // A batch short of full was the last.
    if (phase === "pre-erase")
      for (;;) {
        if (spent()) return unfinished();
        const rows = await store.deleteRecordings(userId, PURGE_ROW_BATCH);
        if (rows < PURGE_ROW_BATCH) break;
      }
    return reply({ finished: true });
  }

  /** One pass of upkeep, each kind bounded and each item on its own, so
   * one failure never ends the pass:
   * - takes up overdue stages: one whose worker died (lease expired) gets
   *   its next try from the schedule, or fails once it is used up; one with
   *   no lease is enqueued again, its version kept, under its round's name
   *   (store.ts, REAP_ROUND_SECONDS);
   * - tombstones uploads abandoned over a day;
   * - clears tombstones' storage (sessions ended, objects deleted, checked
   *   empty) before marking it cleared;
   * - deletes audio due under its retention (delete_after_stt left over or
   *   failed 7 days ago, 30d past finalize, paused over quota for 60 days,
   *   which ends the recording failed, quota_expired), each claimed in the
   *   database before its objects go, and finishes claims a pass left;
   * - deletes objects (audio/, staging/, stt-raw/) no live recording owns.
   * If any step or item threw, the pass still finishes but answers 503
   * with its counts, so a reap that keeps failing stops the passes
   * milton-voice-reap-passes counts and pages (docs/deploy/alerts.md). */
  async function reap() {
    let failed = false;
    const budget = AbortSignal.timeout(REAP_ITEMS_BUDGET_MS);
    /** Runs one step or item; a throw is logged and marks the pass failed.
     * None starts once the budget is spent, which also fails the pass: it
     * left work for the next. */
    const attempt = async (where: string, run: () => Promise<void>) => {
      if (budget.aborted) {
        failed = true;
        return;
      }
      try {
        await run();
      } catch (error) {
        failed = true;
        logUnexpected(where, error);
      }
    };
    let requeued = 0;
    await attempt("voice_reap", async () => {
      for (const row of await store.due(REAP_BATCH))
        await attempt("voice_reap", async () => {
          const next = await store.reap(row);
          if (!next) return;
          if ("failed" in next) return logStageFailed(next.failed, next.reason);
          if (next.waitSeconds >= WAITING_LINE_SECONDS)
            console.log(stageWaitingLine(next.stage, "stalled"));
          if (next.overdueSeconds >= OVERDUE_LINE_SECONDS)
            console.log(stageOverdueLine(next.stage));
          // A task of its name still queued was not requeued.
          if (await enqueue(next, budget)) requeued++;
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
              { signal: budget },
            )
          ) {
            await store.markStorageCleared(row.user_id, row.id);
            cleared++;
          }
        });
    });
    let retained = 0;
    await attempt("voice_reap_retention", async () => {
      for (const row of await store.audioDue(REAP_BATCH))
        await attempt("voice_reap_retention", async () => {
          if (await dropAudio(row.user_id, row.id, budget)) retained++;
        });
    });
    // Its own step, so its query too waits on the budget like every other.
    await attempt("voice_reap_retention", async () => {
      for (const row of await store.claimedAudio(REAP_BATCH))
        await attempt("voice_reap_retention", async () => {
          if (await clearClaimed(row.user_id, row.id, budget)) retained++;
        });
    });
    let orphans = 0;
    // The sweep has its own budget, whatever the steps above left.
    try {
      await sweepOrphans(() => orphans++);
    } catch (error) {
      failed = true;
      logUnexpected("voice_reap_orphans", error);
    }
    return reply(
      { requeued, abandoned, cleared, retained, orphans },
      failed ? 503 : 200,
    );
  }

  /** Walks the bucket's {prefix}/{account}/{recording}/ objects (audio/,
   * staging/ and stt-raw/: every object the voice services write) from
   * where the last pass stopped and deletes objects older than the grace
   * whose recording is not live on an active account (erased, tombstoned or
   * never recorded), through the bounded pool (DELETE_CONCURRENCY). A pass
   * stops at ORPHAN_MAX_PAGES pages with objects to examine, at
   * ORPHAN_DELETE_CAP deletes, or at ORPHAN_BUDGET_MS, which every list and
   * delete call is bounded by and is checked before each delete starts.
   * Where it stopped is kept for the next pass, never behind where it
   * began; only a walk that reaches the end starts again at the top, so a
   * pass that ran out of time before moving on resumes from the same place
   * rather than starting the bucket over. `onDeleted` is told of each delete as it lands, so a
   * pass that throws still counts what it deleted. */
  async function sweepOrphans(onDeleted: () => void) {
    const started = Date.now();
    const cutoff = started - ORPHAN_GRACE_MS;
    const budget = AbortSignal.timeout(ORPHAN_BUDGET_MS);
    const inBudget = () => Date.now() - started < ORPHAN_BUDGET_MS;
    /** The budget running out is the pass ending, not a failure. Its
     * statements are bounded by the login, not this budget. */
    const outOfTime = (error: unknown) =>
      stoppedByBudget(error, budget.aborted || !inBudget());
    let deleted = 0;
    // The last object name examined: the listing resumes at it (startOffset
    // includes it, so it is skipped), or at the top when null.
    let cursor = await store.orphanCursor();
    // Every page of one listing repeats its startOffset beside the page
    // token, as Cloud Storage expects the same query on each page.
    const from = cursor;
    let pageToken: string | undefined;
    let pages = 0;
    let atEnd = false;
    try {
      while (
        pages < ORPHAN_MAX_PAGES &&
        deleted < ORPHAN_DELETE_CAP &&
        inBudget()
      ) {
        const { items, next } = await deps.gcs.listObjects("", {
          maxResults: ORPHAN_PAGE_SIZE,
          signal: budget,
          ...(from ? { startOffset: from } : {}),
          ...(pageToken ? { pageToken } : {}),
        });
        const parsed = items
          .filter((item) => item.name !== from)
          .map((item) => {
            const updated = item.updated ? Date.parse(item.updated) : NaN;
            const [prefix, userId, recordingId] = item.name.split("/");
            // Only the voice services' own prefixes: anything else in the
            // bucket is not theirs to judge.
            const candidate =
              updated < cutoff &&
              !!prefix &&
              ORPHAN_PREFIXES.has(prefix) &&
              !!userId &&
              !!recordingId &&
              ACCOUNT_ID.test(userId) &&
              UUID.test(recordingId);
            return { name: item.name, userId, recordingId, candidate };
          });
        // A page with nothing to examine is not counted: only the budget
        // bounds a run of them, so such a run never holds the walk in place.
        if (parsed.length) pages++;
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
        const orphan = (p: (typeof parsed)[number]) =>
          p.candidate && !live.has(`${p.userId}/${p.recordingId}`);
        const targets = parsed.filter(orphan);
        // Each target's delete: settled once it landed or failed for a
        // reason of its own; one never started, or stopped by the budget,
        // is not, and the cursor stays before it.
        const settled = targets.map(() => false);
        const before = deleted;
        let failure: unknown;
        try {
          await inPool(
            targets.length,
            DELETE_CONCURRENCY,
            async (n) => {
              try {
                await deps.gcs.deleteObject(targets[n]!.name, {
                  signal: budget,
                });
                deleted++;
                onDeleted();
              } catch (error) {
                if (!outOfTime(error)) settled[n] = true;
                throw error;
              }
              settled[n] = true;
            },
            { canStart: (n) => before + n < ORPHAN_DELETE_CAP && inBudget() },
          );
        } catch (error) {
          failure = error;
        }
        // The cursor moves over everything examined up to the first target
        // not settled. A delete that failed is passed over: the pass answers
        // 503 for it and the next walk finds it again.
        const stop = settled.indexOf(false);
        const upTo = stop < 0 ? parsed.length : parsed.indexOf(targets[stop]!);
        if (upTo > 0) cursor = parsed[upTo - 1]!.name;
        if (failure !== undefined) {
          if (outOfTime(failure)) break;
          throw failure;
        }
        if (stop >= 0) break;
        if (!next) {
          atEnd = true;
          break;
        }
        pageToken = next;
      }
    } catch (error) {
      if (!outOfTime(error)) throw error;
    } finally {
      // Kept even when a call threw, so the next pass resumes after what
      // this one examined (a pass that threw tries the same place again).
      await store.saveOrphanCursor(atEnd ? null : cursor);
    }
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
    if ("skip" in acquired) return reply({ status: acquired.skip });
    return stage === "transcribe"
      ? transcribe(acquired.lease)
      : summarize(acquired.lease);
  });
  app.post("/internal/voice/purge-user", async (c) => {
    const input = await read(c.req.raw, purgeInput);
    if (!input) return reply({ error: "invalid_input" }, 400);
    return purge(input);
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
