// The voice stage queue: Cloud Tasks delivers each transcribe and summarize
// stage to the private worker, signed with an OIDC token for Cloud Run's
// invoker check and carrying the worker secret as its second check.
import { WORKER_REQUEST_TIMEOUT_MS } from "./config";
import { GoogleError, type Fetch } from "./google";

export const STAGES = ["transcribe", "summarize"] as const;
export type Stage = (typeof STAGES)[number];

/** What a stage task carries: never a transcript or an audio location, only
 * which recording and which stage version it may advance. */
export interface StageTask {
  user_id: string;
  recording_id: string;
  stage_version: number;
}

export interface TaskQueue {
  /** Queues one stage, delivered at `at` (Cloud Tasks' scheduleTime) or at
   * once. A task already queued, or recently run, for this recording, stage
   * and stage version is no error: its name is derived from them, and Cloud
   * Tasks refuses a second task of one name (409). */
  enqueue(
    stage: Stage,
    task: StageTask,
    options?: { at?: Date },
  ): Promise<void>;
}

/** The header Cloud Tasks deliveries carry the worker secret in: Cloud Tasks
 * writes its OIDC token into Authorization itself. */
export const WORKER_SECRET_HEADER = "x-voice-worker-secret";
/** Cloud Run's request timeout for the worker; Cloud Tasks waits as long. */
export const DISPATCH_DEADLINE = `${WORKER_REQUEST_TIMEOUT_MS / 1000}s`;

/** The Cloud Tasks REST API with the service account's token. */
export function cloudTasks(options: {
  /** projects/<p>/locations/<l>/queues/<q> */
  queue: string;
  /** The worker's run.app origin, also the OIDC audience. */
  workerUrl: string;
  workerSecret: string;
  /** The service account Cloud Tasks signs the OIDC token as. */
  invoker: string;
  accessToken: () => Promise<string>;
  fetch?: Fetch;
}): TaskQueue {
  if (!/^projects\/[^/]+\/locations\/[^/]+\/queues\/[^/]+$/.test(options.queue))
    throw new Error("invalid queue name");
  const doFetch = options.fetch ?? fetch;
  return {
    async enqueue(stage, task, { at } = {}) {
      const name = `${options.queue}/tasks/${task.recording_id}-${stage}-${task.stage_version}`;
      const response = await doFetch(
        `https://cloudtasks.googleapis.com/v2/${options.queue}/tasks`,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            authorization: `Bearer ${await options.accessToken()}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            task: {
              name,
              ...(at ? { scheduleTime: at.toISOString() } : {}),
              dispatchDeadline: DISPATCH_DEADLINE,
              httpRequest: {
                url: `${options.workerUrl}/internal/voice/tasks/${stage}`,
                httpMethod: "POST",
                headers: {
                  "content-type": "application/json",
                  [WORKER_SECRET_HEADER]: options.workerSecret,
                },
                body: Buffer.from(JSON.stringify(task)).toString("base64"),
                oidcToken: {
                  serviceAccountEmail: options.invoker,
                  audience: options.workerUrl,
                },
              },
            },
          }),
        },
      );
      await response.body?.cancel();
      // 409: a task of this name exists (or existed recently): already queued.
      if (!response.ok && response.status !== 409)
        throw new GoogleError("tasks_error", response.status);
    },
  };
}
