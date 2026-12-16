// The voice services' committed safety settings (server/deploy/voice-runtime.json)
// against the constants the code relies on, and the read-only drift check that
// compares them with production, on fixture gcloud answers.
import { expect, test } from "bun:test";
import {
  API_REQUEST_TIMEOUT_MS,
  VOICE_STATEMENT_TIMEOUT_MS,
  WORKER_REQUEST_TIMEOUT_MS,
} from "../src/voice/config";
import {
  LEASE_SECONDS,
  OVERDUE_LINE_SECONDS,
  REAP_MARGIN_SECONDS,
} from "../src/voice/store";
import { DISPATCH_DEADLINE } from "../src/voice/tasks";
import {
  ORPHAN_BUDGET_MS,
  ORPHAN_MAX_PAGES,
  ORPHAN_PAGE_SIZE,
  STAGE_TAIL_MS,
  STAGE_TIMEOUT_MS,
} from "../src/voice/worker";
import {
  drift,
  loadVoiceRuntime,
  type Described,
} from "../scripts/voice-runtime";

const settings = loadVoiceRuntime();
const api = settings.services["milton-voice"];
const worker = settings.services["milton-voice-worker"];
const seconds = (d: string) => Number(/^(\d+)s$/.exec(d)![1]);

test("the committed voice settings hold every relation the code relies on", () => {
  // The worker's request timeout is the code's and Cloud Tasks' wait, and a
  // stage try with its acquire, publish and cleanup fits inside it.
  expect(worker.timeoutSeconds * 1000).toBe(WORKER_REQUEST_TIMEOUT_MS);
  expect(DISPATCH_DEADLINE).toBe(`${worker.timeoutSeconds}s`);
  expect(STAGE_TIMEOUT_MS + STAGE_TAIL_MS).toBeLessThan(
    WORKER_REQUEST_TIMEOUT_MS,
  );
  // A lease outlives the request holding it.
  expect(LEASE_SECONDS).toBeGreaterThan(worker.timeoutSeconds);
  // One request per instance: the 4 GiB holds one stage's samples.
  expect(worker.concurrency).toBe(1);
  // The queue never takes every instance: one is left for a reap or purge.
  expect(settings.queue.maxConcurrentDispatches).toBeLessThan(
    worker.maxInstances * worker.concurrency,
  );
  expect(settings.queue.maxAttempts).toBeGreaterThan(0);
  // The reap job: a lost or abandoned task is replaced within the margin
  // and one period, well before the overdue line pages; the sweep's budget
  // fits in the job's deadline, which fits in a worker request.
  const period =
    Number(/^\*\/(\d+) \* \* \* \*$/.exec(settings.scheduler.schedule)![1]) *
    60;
  expect(REAP_MARGIN_SECONDS + period).toBeLessThan(OVERDUE_LINE_SECONDS);
  const deadline = seconds(settings.scheduler.attemptDeadline);
  expect(ORPHAN_BUDGET_MS / 1000).toBeLessThan(deadline);
  expect(deadline).toBeLessThanOrEqual(worker.timeoutSeconds);
  // docs/voice.md: the orphan sweep walks 2.88 million objects a day.
  expect(ORPHAN_MAX_PAGES * ORPHAN_PAGE_SIZE * (86_400 / period)).toBe(
    2_880_000,
  );
  expect(settings.scheduler.uri).toBe("/internal/voice/reap");
  expect(worker.invokers).toContain(
    `serviceAccount:${settings.scheduler.invoker}`,
  );
  // The API: its requests outlast one statement; anyone may call it (it
  // checks the voice token), the worker only its three callers.
  expect(api.timeoutSeconds * 1000).toBe(API_REQUEST_TIMEOUT_MS);
  expect(API_REQUEST_TIMEOUT_MS).toBeGreaterThan(VOICE_STATEMENT_TIMEOUT_MS);
  expect(api.invokers).toEqual(["allUsers"]);
  expect(worker.invokers).not.toContain("allUsers");
});

test("the drift check names each setting production does not hold, and never a value outside the file", () => {
  const service = (s: (typeof settings.services)["milton-voice"]) => ({
    service: {
      metadata: {
        annotations: {
          "run.googleapis.com/ingress": s.ingress,
          "run.googleapis.com/maxScale": String(s.maxInstances),
        },
      },
      spec: {
        template: {
          spec: {
            serviceAccountName: s.serviceAccount,
            containerConcurrency: s.concurrency,
            timeoutSeconds: s.timeoutSeconds,
            containers: [
              { resources: { limits: { cpu: s.cpu, memory: s.memory } } },
            ],
          },
        },
      },
    },
    policy: {
      bindings: [
        { role: "roles/run.invoker", members: [...s.invokers].reverse() },
        {
          role: "roles/run.developer",
          members: ["user:fictional@example.com"],
        },
      ],
    },
  });
  const live = (): Described => ({
    services: {
      "milton-voice": service(api),
      "milton-voice-worker": service(worker),
    },
    queue: {
      name: `projects/${settings.project}/locations/${settings.region}/queues/${settings.queue.name}`,
      rateLimits: { maxConcurrentDispatches: 2, maxDispatchesPerSecond: 500 },
      retryConfig: {
        maxAttempts: 5,
        minBackoff: "30s",
        maxBackoff: "300s",
        maxDoublings: 16,
      },
      state: "RUNNING",
    },
    scheduler: {
      name: `projects/${settings.project}/locations/${settings.region}/jobs/${settings.scheduler.name}`,
      schedule: "*/5 * * * *",
      timeZone: "Etc/UTC",
      attemptDeadline: "300s",
      retryConfig: { maxBackoffDuration: "3600s" },
      httpTarget: {
        uri: "https://milton-voice-worker-fictional.a.run.app/internal/voice/reap",
        httpMethod: "POST",
        headers: { "X-Voice-Worker-Secret": "fictional-secret-never-printed" },
        oidcToken: { serviceAccountEmail: settings.scheduler.invoker },
      },
    },
  });
  expect(drift(settings, live())).toEqual([]);

  const changed = live();
  const workerLive = changed.services["milton-voice-worker"]!.service as any;
  workerLive.spec.template.spec.containerConcurrency = 4;
  (
    changed.services["milton-voice-worker"]!.policy as any
  ).bindings[0].members.push("allUsers");
  // Instance bounds on the revision template count as well.
  delete workerLive.metadata.annotations["run.googleapis.com/maxScale"];
  workerLive.spec.template.metadata = {
    annotations: { "autoscaling.knative.dev/maxScale": "10" },
  };
  (changed.queue as any).retryConfig.maxAttempts = 100;
  (changed.scheduler as any).schedule = "*/30 * * * *";
  (changed.scheduler as any).httpTarget.headers["X-Voice-Worker-Secret"] =
    "another-fictional-secret";
  const lines = drift(settings, changed);
  expect(lines).toEqual([
    "milton-voice-worker: concurrency is 4, the file says 1",
    "milton-voice-worker: maxInstances is 10, the file says 3",
    `milton-voice-worker: invokers is ${JSON.stringify(["allUsers", ...[...worker.invokers].sort()])}, the file says ${JSON.stringify(worker.invokers)}`,
    "queue milton-voice: maxAttempts is 100, the file says 5",
    'scheduler milton-voice-reap: schedule is "*/30 * * * *", the file says "*/5 * * * *"',
  ]);
  expect(lines.join("\n")).not.toContain("secret");
  expect(drift(settings, { ...live(), services: {} })).toEqual([
    "milton-voice: not described",
    "milton-voice-worker: not described",
  ]);
});
