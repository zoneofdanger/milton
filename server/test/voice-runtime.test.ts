// The voice services' committed safety settings (server/deploy/voice-runtime.json)
// against the constants the code relies on, and the read-only drift check that
// compares them with production, on fixture gcloud answers.
import { expect, test } from "bun:test";
import {
  ACCOUNT_SETTLE_SECONDS,
  API_REQUEST_TIMEOUT_MS,
  VOICE_STATEMENT_TIMEOUT_MS,
  WORKER_REQUEST_TIMEOUT_MS,
} from "../src/voice/config";
import {
  LEASE_SECONDS,
  OVERDUE_LINE_SECONDS,
  REAP_MARGIN_SECONDS,
  RETRY_SECONDS,
} from "../src/voice/store";
import { DISPATCH_DEADLINE } from "../src/voice/tasks";
import {
  ORPHAN_BUDGET_MS,
  REAP_ITEMS_BUDGET_MS,
  STAGE_TAIL_MS,
  STAGE_TIMEOUT_MS,
} from "../src/voice/worker";
import {
  drift,
  loadVoiceRuntime,
  type Described,
} from "../scripts/voice-runtime";
import {
  ERASE_MS,
  MIN_AGE_MINUTES,
  RUN_DEADLINE_MS,
  STRIPE_STEP_MS,
  TASK_TIMEOUT_MS,
  TURN_MS,
} from "../scripts/finish";
import { PURGE_BUDGET_MS, PURGE_TIMEOUT_MS } from "../src/voice/purge-client";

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
  // The queue never takes every instance: with every dispatch running a
  // stage, one is left for a reap pass and one for a purge call.
  expect(settings.queue.maxConcurrentDispatches + 1 + 1).toBeLessThanOrEqual(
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
  // The whole pass (worker.ts, REAP_ITEMS_BUDGET_MS): the items' budget and
  // the statement running when it passes, then the sweep's budget and its
  // last statement, end inside the job's deadline.
  expect(
    REAP_ITEMS_BUDGET_MS +
      VOICE_STATEMENT_TIMEOUT_MS +
      ORPHAN_BUDGET_MS +
      VOICE_STATEMENT_TIMEOUT_MS,
  ).toBeLessThan(deadline * 1000);
  expect(deadline).toBeLessThanOrEqual(worker.timeoutSeconds);
  expect(settings.scheduler.uri).toBe("/internal/voice/reap");
  expect(settings.scheduler.target).toBe("milton-voice-worker");
  // Kept windows and staged uploads go after a day; finalized audio has no
  // rule (its retention is the code's).
  expect(settings.bucket.deleteAfterDays).toEqual({
    "staging/": 1,
    "stt-raw/": 1,
  });
  // A kept window outlives the stage's whole schedule: every slot's wait
  // plus each of its tries at their longest. One the bucket deleted first
  // reads as never kept and is paid for again, as progress. (Tries that keep
  // new windows use no slot, so a long call can run past this; the person's
  // Retry starts the schedule again.)
  expect(
    RETRY_SECONDS.reduce((sum, s) => sum + s, 0) * 1000 +
      (RETRY_SECONDS.length + 1) * STAGE_TIMEOUT_MS,
  ).toBeLessThan(settings.bucket.deleteAfterDays["stt-raw/"]! * 86_400_000);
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

test("milton-finish's constants are the declared job's, and one run fits a voice deletion's pre-erase, erase and post-erase", () => {
  const job = settings.finishJob;
  expect(job.taskTimeoutSeconds * 1000).toBe(TASK_TIMEOUT_MS);
  // Four runs an hour, 15 minutes apart: one turn each.
  const minutes = /^([\d,]+) \* \* \* \*$/
    .exec(job.schedule)![1]!
    .split(",")
    .map(Number);
  expect(
    minutes.map((m, n) => (minutes[n + 1] ?? minutes[0]! + 60) - m),
  ).toEqual([15, 15, 15, 15]);
  expect(TURN_MS).toBe(15 * 60_000);
  // A run ends before the next begins.
  expect(TASK_TIMEOUT_MS).toBeLessThan(TURN_MS);
  // The job takes up a deletion only once it is older than the time a
  // voice write that passed its check before the confirmation can take to
  // land, which the pre-erase's settle wait leans on.
  expect(MIN_AGE_MINUTES * 60).toBeGreaterThan(ACCOUNT_SETTLE_SECONDS);
  // A call's budget covers the pre-erase's wait for writes in flight, and
  // the worker's request outlasts the call.
  expect(PURGE_BUDGET_MS).toBeGreaterThan(ACCOUNT_SETTLE_SECONDS * 1000);
  expect(PURGE_TIMEOUT_MS).toBeLessThan(worker.timeoutSeconds * 1000);
  // A row batch begun just before the budget ran out ends before the client
  // stops waiting.
  expect(PURGE_BUDGET_MS + VOICE_STATEMENT_TIMEOUT_MS).toBeLessThan(
    PURGE_TIMEOUT_MS,
  );
  // The operation a run starts first: Stripe's step, a whole pre-erase call,
  // the erase and a whole post-erase call, by the purge's deadline; what
  // follows its last call fits in the rest of the task's time.
  expect(
    STRIPE_STEP_MS + PURGE_TIMEOUT_MS + ERASE_MS + PURGE_TIMEOUT_MS,
  ).toBeLessThanOrEqual(RUN_DEADLINE_MS);
  expect(ERASE_MS).toBeLessThan(TASK_TIMEOUT_MS - RUN_DEADLINE_MS);
});

const service = (
  s: (typeof settings.services)["milton-voice"],
  url: string,
) => ({
  service: {
    status: {
      url,
      latestCreatedRevisionName: "fictional-00002",
      latestReadyRevisionName: "fictional-00002",
      traffic: [
        { revisionName: "fictional-00002", percent: 100, latestRevision: true },
      ],
    },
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
    "milton-voice": service(api, "https://milton-voice-fictional.a.run.app"),
    "milton-voice-worker": service(
      worker,
      "https://milton-voice-worker-fictional.a.run.app",
    ),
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
    state: "ENABLED",
    httpTarget: {
      uri: "https://milton-voice-worker-fictional.a.run.app/internal/voice/reap",
      httpMethod: "POST",
      headers: { "X-Voice-Worker-Secret": "fictional-secret-never-printed" },
      oidcToken: {
        serviceAccountEmail: settings.scheduler.invoker,
        audience: "https://milton-voice-worker-fictional.a.run.app",
      },
    },
  },
  // As `gcloud run jobs describe` and `gcloud scheduler jobs describe`
  // answer once the release has raised the task timeout.
  finishJob: {
    apiVersion: "run.googleapis.com/v1",
    kind: "Job",
    metadata: { name: settings.finishJob.name },
    spec: {
      template: {
        spec: {
          parallelism: 1,
          taskCount: 1,
          template: {
            spec: {
              maxRetries: 0,
              timeoutSeconds: "600",
              serviceAccountName:
                "milton-admit@fictional.iam.gserviceaccount.com",
            },
          },
        },
      },
    },
  },
  finishTrigger: {
    name: `projects/${settings.project}/locations/${settings.region}/jobs/${settings.finishJob.name}`,
    schedule: "5,20,35,50 * * * *",
    timeZone: "Etc/UTC",
    attemptDeadline: "30s",
    state: "ENABLED",
  },
  bucket: {
    name: settings.bucket.name,
    soft_delete_policy: {
      effectiveTime: "2026-12-01T00:00:00+0000",
      retentionDurationSeconds: "0",
    },
    public_access_prevention: "enforced",
    uniform_bucket_level_access: true,
    lifecycle_config: {
      rule: [
        {
          action: { type: "Delete" },
          condition: { age: 1, matchesPrefix: ["staging/", "stt-raw/"] },
        },
      ],
    },
  },
  // As `gcloud storage buckets get-iam-policy` answers once the release
  // step has narrowed Gemini's read; the bucket's own convenience grants
  // beside them.
  bucketPolicy: {
    version: 3,
    etag: "CAE=",
    bindings: [
      ...[...new Set(settings.bucket.objectAccess.map((g) => g.role))].flatMap(
        (role) => {
          const grants = settings.bucket.objectAccess.filter(
            (g) => g.role === role && !g.condition,
          );
          return grants.length
            ? [{ role, members: grants.map((g) => g.member).reverse() }]
            : [];
        },
      ),
      ...settings.bucket.objectAccess.flatMap((g) =>
        g.condition
          ? [
              {
                role: g.role,
                members: [g.member],
                // Wrapped, as a folded YAML file leaves it.
                condition: {
                  title: g.condition.title,
                  description: "Only the FLAC the voice worker hands Gemini",
                  expression: g.condition.expression
                    .replace(" && (", " &&\n(")
                    .replace(" || (", " ||\n  ( "),
                },
              },
            ]
          : [],
      ),
      {
        role: "roles/storage.legacyBucketOwner",
        members: [
          `projectEditor:${settings.project}`,
          `projectOwner:${settings.project}`,
        ],
      },
      {
        role: "roles/storage.legacyBucketReader",
        members: [`projectViewer:${settings.project}`],
      },
    ],
  },
});

test("the drift check names each setting production does not hold, and never a value outside the file", () => {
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
  (changed.queue as any).state = "PAUSED";
  (changed.scheduler as any).state = "PAUSED";
  (changed.scheduler as any).httpTarget.oidcToken.audience =
    "https://milton-voice-fictional.a.run.app";
  // The release step that raises milton-finish's timeout missed, a retry
  // left on, and its trigger paused.
  const task = (changed.finishJob as any).spec.template.spec.template.spec;
  task.timeoutSeconds = "300";
  task.maxRetries = 3;
  (changed.finishTrigger as any).state = "PAUSED";
  (changed.bucket as any).lifecycle_config.rule[0].condition.matchesPrefix = [
    "staging/",
  ];
  // Deployed with --no-traffic and the move forgotten: the revision before
  // still serves everything.
  workerLive.status.latestCreatedRevisionName = "fictional-00003";
  workerLive.status.latestReadyRevisionName = "fictional-00003";
  const lines = drift(settings, changed);
  expect(lines).toEqual([
    "milton-voice-worker: concurrency is 4, the file says 1",
    `milton-voice-worker: maxInstances is 10, the file says ${worker.maxInstances}`,
    `milton-voice-worker: invokers is ${JSON.stringify(["allUsers", ...[...worker.invokers].sort()])}, the file says ${JSON.stringify(worker.invokers)}`,
    "milton-voice-worker: the latest ready revision serves 0 percent of traffic, not 100",
    "queue milton-voice: maxAttempts is 100, the file says 5",
    'queue milton-voice: state is "PAUSED", the file says "RUNNING"',
    'scheduler milton-voice-reap: schedule is "*/30 * * * *", the file says "*/5 * * * *"',
    'scheduler milton-voice-reap: state is "PAUSED", the file says "ENABLED"',
    "scheduler milton-voice-reap: OIDC audience is not milton-voice-worker's URL",
    "job milton-finish: taskTimeoutSeconds is 300, the file says 600",
    "job milton-finish: maxRetries is 3, the file says 0",
    'scheduler milton-finish: triggerState is "PAUSED", the file says "ENABLED"',
    'bucket milton-voice-app: lifecycle is ["Delete staging/ after 1 days"], the file says ["Delete staging/ after 1 days","Delete stt-raw/ after 1 days"]',
  ]);
  // A job aimed at another host, or no audience (the target URI is used).
  const elsewhere = live();
  (elsewhere.scheduler as any).httpTarget.uri =
    "https://milton-voice-fictional.a.run.app/internal/voice/reap";
  delete (elsewhere.scheduler as any).httpTarget.oidcToken.audience;
  expect(drift(settings, elsewhere)).toEqual([
    'scheduler milton-voice-reap: target is "another host", the file says "milton-voice-worker"',
    "scheduler milton-voice-reap: OIDC audience is not milton-voice-worker's URL",
  ]);
  // A new revision that failed to start: the one before stays ready and
  // serves everything, while the settings read are the failed one's.
  const failed = live();
  (
    failed.services["milton-voice"]!.service as any
  ).status.latestCreatedRevisionName = "fictional-00003";
  expect(drift(settings, failed)).toEqual([
    "milton-voice: the latest revision is not ready",
  ]);
  // A status without the field is named as such, not as not ready.
  delete (failed.services["milton-voice"]!.service as any).status
    .latestCreatedRevisionName;
  expect(drift(settings, failed)).toEqual([
    "milton-voice: the status has no latestCreatedRevisionName",
  ]);
  expect(lines.join("\n")).not.toContain("secret");
  // The invoker check disabled on the worker opens it to anyone, though its
  // policy binds no allUsers; on the public API it changes nothing.
  const unchecked = live();
  for (const name of ["milton-voice", "milton-voice-worker"])
    (unchecked.services[name]!.service as any).metadata.annotations[
      "run.googleapis.com/invoker-iam-disabled"
    ] = "true";
  expect(drift(settings, unchecked)).toEqual([
    `milton-voice-worker: invokers is ${JSON.stringify(["allUsers", ...[...worker.invokers].sort()])}, the file says ${JSON.stringify(worker.invokers)}`,
  ]);
  expect(lines.join("\n")).not.toContain("run.app");
  expect(drift(settings, { ...live(), services: {} })).toEqual([
    "milton-voice: not described",
    "milton-voice-worker: not described",
    'scheduler milton-voice-reap: target is "another host", the file says "milton-voice-worker"',
    "scheduler milton-voice-reap: OIDC audience is not milton-voice-worker's URL",
  ]);
});

test("with instance bounds on both the service and its revision, the ones binding the revision are compared: the lowest maximum, the highest minimum under it", () => {
  // Production's shape: a service maxScale of 100 beside a revision's 3.
  const both = live();
  for (const name of ["milton-voice", "milton-voice-worker"]) {
    const s = both.services[name]!.service as any;
    s.metadata.annotations["run.googleapis.com/maxScale"] = "100";
    s.spec.template.metadata = {
      annotations: { "autoscaling.knative.dev/maxScale": "3" },
    };
  }
  expect(drift(settings, both)).toEqual([
    `milton-voice-worker: maxInstances is 3, the file says ${worker.maxInstances}`,
  ]);
  // The higher minimum wins, wherever it sits, and a maximum caps it.
  const api = both.services["milton-voice"]!.service as any;
  api.metadata.annotations["run.googleapis.com/minScale"] = "1";
  api.spec.template.metadata.annotations["autoscaling.knative.dev/minScale"] =
    "2";
  expect(drift(settings, both)[0]).toBe(
    "milton-voice: minInstances is 2, the file says 0",
  );
  api.metadata.annotations["run.googleapis.com/minScale"] = "10";
  expect(drift(settings, both)[0]).toBe(
    "milton-voice: minInstances is 3, the file says 0",
  );
});

test("the reap job may call any of the worker's listed addresses, with that address as its audience; the bucket keeps no soft-deleted copies or old versions, no public objects and no ACLs, and its rules delete on age and prefix alone", () => {
  // Cloud Run lists both address forms; the job calls the deterministic one.
  const deterministic =
    "https://milton-voice-worker-123456789012.us-east4.run.app";
  const listed = (): Described => {
    const d = live();
    const workerLive = d.services["milton-voice-worker"]!.service as any;
    workerLive.metadata.annotations["run.googleapis.com/urls"] = JSON.stringify(
      ["https://milton-voice-worker-fictional.a.run.app", deterministic],
    );
    (d.scheduler as any).httpTarget.uri =
      `${deterministic}/internal/voice/reap`;
    (d.scheduler as any).httpTarget.oidcToken.audience = deterministic;
    return d;
  };
  expect(drift(settings, listed())).toEqual([]);
  // The audience must be the address called, not the other listed one.
  const crossed = listed();
  (crossed.scheduler as any).httpTarget.oidcToken.audience =
    "https://milton-voice-worker-fictional.a.run.app";
  expect(drift(settings, crossed)).toEqual([
    "scheduler milton-voice-reap: OIDC audience is not milton-voice-worker's URL",
  ]);
  // Soft delete left on (the default 7 days), public access not prevented,
  // fine-grained ACLs, and a rule narrowed past age and prefix.
  const bucket = live();
  const b = bucket.bucket as any;
  b.soft_delete_policy.retentionDurationSeconds = "604800";
  b.versioning_enabled = true;
  b.public_access_prevention = "inherited";
  b.uniform_bucket_level_access = false;
  b.lifecycle_config.rule[0].condition.createdBefore = "2026-12-01";
  b.lifecycle_config.rule[0].condition.matchesStorageClass = ["STANDARD"];
  const lines = drift(settings, bucket);
  expect(lines).toEqual([
    "bucket milton-voice-app: softDeleteRetentionSeconds is 604800, the file says 0",
    "bucket milton-voice-app: versioningEnabled is true, the file says false",
    'bucket milton-voice-app: publicAccessPrevention is "inherited", the file says "enforced"',
    "bucket milton-voice-app: uniformBucketLevelAccess is false, the file says true",
    'bucket milton-voice-app: lifecycle conditions other than age and matchesPrefix: ["createdBefore","matchesStorageClass"]',
  ]);
  // The API's own form (--raw) reads the same.
  const raw = live();
  const r = raw.bucket as any;
  delete r.soft_delete_policy;
  delete r.public_access_prevention;
  delete r.uniform_bucket_level_access;
  r.softDeletePolicy = { retentionDurationSeconds: "0" };
  r.iamConfiguration = {
    publicAccessPrevention: "enforced",
    uniformBucketLevelAccess: { enabled: true },
  };
  expect(drift(settings, raw)).toEqual([]);
  r.versioning = { enabled: true };
  expect(drift(settings, raw)).toEqual([
    "bucket milton-voice-app: versioningEnabled is true, the file says false",
  ]);
  expect(lines.join("\n")).not.toContain("run.app");
});

test("the reap job must send the worker's secret, and the bucket must grant object access to exactly the file's members, Gemini's read only under its condition", () => {
  // The header's name in any case; its value is never printed.
  const lower = live();
  const headers = (lower.scheduler as any).httpTarget.headers;
  delete headers["X-Voice-Worker-Secret"];
  headers["x-voice-worker-secret"] = "fictional-secret-never-printed";
  expect(drift(settings, lower)).toEqual([]);
  headers["x-voice-worker-secret"] = "";
  expect(drift(settings, lower)).toEqual([
    "scheduler milton-voice-reap: sends no x-voice-worker-secret header",
  ]);
  delete (lower.scheduler as any).httpTarget.headers;
  expect(drift(settings, lower)).toEqual([
    "scheduler milton-voice-reap: sends no x-voice-worker-secret header",
  ]);
  // Before the release step: Gemini's read is bucket-wide, which is drift.
  const gemini = settings.bucket.objectAccess.find((g) => g.condition)!;
  const before = live();
  const policy = before.bucketPolicy as any;
  const viewer = policy.bindings.find((b: any) => b.condition);
  delete viewer.condition;
  expect(drift(settings, before)).toEqual([
    `bucket milton-voice-app: does not grant roles/storage.objectViewer to ${gemini.member} under condition "gemini-reads-sent-audio"`,
    `bucket milton-voice-app: also grants roles/storage.objectViewer to ${gemini.member} unconditionally`,
  ]);
  // A condition of the same title that reads more, an extra reader, a
  // custom role and any other role (this one lists every object's name)
  // are named.
  const wider = live();
  const bindings = (wider.bucketPolicy as any).bindings;
  bindings.find((b: any) => b.condition).condition.expression =
    'resource.type == "storage.googleapis.com/Object"';
  bindings.push(
    { role: "roles/storage.objectViewer", members: ["allUsers"] },
    {
      role: "projects/fictional/roles/reader",
      members: ["user:fictional@example.com"],
    },
    {
      role: "roles/storage.legacyBucketReader",
      members: ["user:fictional@example.com"],
    },
    // A convenience member is skipped only in its default pair.
    {
      role: "roles/storage.objectAdmin",
      members: [`projectViewer:${settings.project}`],
    },
    {
      role: "roles/storage.legacyBucketOwner",
      members: ["projectEditor:another-fictional-project"],
    },
  );
  expect(drift(settings, wider)).toEqual([
    `bucket milton-voice-app: does not grant roles/storage.objectViewer to ${gemini.member} under condition "gemini-reads-sent-audio"`,
    `bucket milton-voice-app: also grants roles/storage.objectViewer to ${gemini.member} under condition "gemini-reads-sent-audio" with another expression than the file's`,
    "bucket milton-voice-app: also grants roles/storage.objectViewer to allUsers unconditionally",
    "bucket milton-voice-app: also grants projects/fictional/roles/reader to user:fictional@example.com unconditionally",
    "bucket milton-voice-app: also grants roles/storage.legacyBucketReader to user:fictional@example.com unconditionally",
    `bucket milton-voice-app: also grants roles/storage.objectAdmin to projectViewer:${settings.project} unconditionally`,
    "bucket milton-voice-app: also grants roles/storage.legacyBucketOwner to projectEditor:another-fictional-project unconditionally",
  ]);
  // A policy that could not be read grants nothing the file declares.
  expect(drift(settings, { ...live(), bucketPolicy: {} })).toHaveLength(
    settings.bucket.objectAccess.length,
  );
});
