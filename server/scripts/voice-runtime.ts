// The voice services' safety settings as code: server/deploy/voice-runtime.json
// holds what the worker's correctness relies on (one request per instance, its
// request timeout, the queue's dispatch cap, retries and state, the reap job's
// schedule, state, method, target and secret header, milton-finish's task
// timeout, retries and trigger, and the bucket's one-day deletes of staging/
// and stt-raw/, soft delete and versioning off, public access prevented,
// uniform access and every grant on it),
// and server/test/voice-runtime.test.ts checks every relation the code
// assumes against it. This compares the file with production, read only:
// each service, its invokers, the queue, the reap job, milton-finish and its
// trigger, the bucket and its IAM policy through `gcloud ... --format=json`, and prints one line per
// setting that differs, never a secret (the job's headers hold the worker
// secret: only whether it is sent is read) and never the worker's run.app
// address (printed only as "the worker's URL"). Exit 0 when all match, 1 on
// drift, 2 when gcloud could not be read.
//
//   bun server/scripts/voice-runtime.ts            # release checklist, read only
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WORKER_SECRET_HEADER } from "../src/voice/tasks";

export const SETTINGS_FILE = join(
  import.meta.dir,
  "..",
  "deploy",
  "voice-runtime.json",
);

export type ServiceSettings = {
  serviceAccount: string;
  cpu: string;
  memory: string;
  concurrency: number;
  timeoutSeconds: number;
  ingress: string;
  minInstances: number;
  maxInstances: number;
  invokers: string[];
};
export type VoiceRuntime = {
  project: string;
  region: string;
  services: Record<"milton-voice" | "milton-voice-worker", ServiceSettings>;
  queue: {
    name: string;
    maxConcurrentDispatches: number;
    maxAttempts: number;
    minBackoff: string;
    maxBackoff: string;
    /** RUNNING: a paused queue dispatches nothing, and the reaper's requeues
     * wait in it. */
    state: string;
  };
  scheduler: {
    name: string;
    schedule: string;
    timeZone: string;
    attemptDeadline: string;
    retryCount: number;
    /** ENABLED: a paused job runs no reap pass. */
    state: string;
    /** The worker answers the reap only on POST. */
    httpMethod: string;
    /** The service the job calls: its target's origin and its OIDC
     * audience must both be that service's own URL, or Cloud Run's invoker
     * check refuses the token. */
    target: "milton-voice-worker";
    uri: string;
    invoker: string;
  };
  /** milton-finish, the voice purge's one caller: its task timeout and
   * its trigger's schedule, which server/scripts/finish.ts's constants
   * assume (voice-runtime.test.ts), as docs/deploy/cloud.md sets them. */
  finishJob: {
    name: string;
    taskTimeoutSeconds: number;
    /** 0: a failed run is not retried at once; the next trigger runs it. */
    maxRetries: number;
    /** The Cloud Scheduler trigger, of the same name. */
    schedule: string;
    timeZone: string;
    /** ENABLED: a paused trigger runs no finish pass. */
    triggerState: string;
  };
  bucket: {
    name: string;
    /** Each prefix's lifecycle rule: deleted this many days after it was
     * written. Production must hold exactly these Delete rules, each on age
     * and prefix alone. */
    deleteAfterDays: Record<string, number>;
    /** 0: a deleted object is gone at once, not kept as a soft-deleted copy
     * (Cloud Storage keeps 7 days by default) that a deletion's sweep never
     * sees. */
    softDeleteRetentionSeconds: number;
    /** false: a deleted object is gone, not kept as a noncurrent version
     * that a deletion's sweep never lists. */
    versioningEnabled: boolean;
    /** enforced: no object can be made public, whatever an ACL says. */
    publicAccessPrevention: string;
    /** true: IAM alone grants access, never a per-object ACL. */
    uniformBucketLevelAccess: boolean;
    /** Every grant on the bucket, one member each, but the default
     * convenience grants it was created with: production must hold exactly
     * these. */
    objectAccess: ObjectGrant[];
  };
};
export type ObjectGrant = {
  role: string;
  member: string;
  condition?: { title: string; expression: string };
};

export const loadVoiceRuntime = (file = SETTINGS_FILE) =>
  JSON.parse(readFileSync(file, "utf8")) as VoiceRuntime;

/** What gcloud answered, as JSON, for one service, its IAM policy, the queue,
 * the reap job, milton-finish and its trigger, the bucket and the bucket's IAM
 * policy. */
export type Described = {
  services: Record<string, { service: unknown; policy: unknown }>;
  queue: unknown;
  scheduler: unknown;
  finishJob: unknown;
  finishTrigger: unknown;
  bucket: unknown;
  bucketPolicy: unknown;
};

/** The grants a bucket is created with, to the project's convenience
 * members: legacyBucketOwner to projectOwner:<project> and
 * projectEditor:<project>, legacyBucketReader to projectViewer:<project>,
 * unconditionally. They name the project's own owners, editors and viewers,
 * whose access comes from the project's roles, so they are not compared.
 * Only these exact pairs: a convenience member given another role, another
 * project's or under a condition is a grant like any other. */
const conventional = (project: string) =>
  new Set([
    `roles/storage.legacyBucketOwner projectOwner:${project}`,
    `roles/storage.legacyBucketOwner projectEditor:${project}`,
    `roles/storage.legacyBucketReader projectViewer:${project}`,
  ]);
/** A condition's expression with its whitespace made canonical, as a
 * folded YAML file or the console may wrap it. */
const canonical = (expression: string) =>
  expression
    .replace(/\s+/g, " ")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .trim();

type Json = Record<string, any>;
const obj = (v: unknown): Json =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};

/** A Cloud Run service (knative Service, as `run services describe` gives it)
 * and its IAM policy in the file's shape. Instance bounds may sit on the
 * service (run.googleapis.com/*Scale) or on its revision template
 * (autoscaling.knative.dev/*Scale), and both may be present: production
 * carries a service maxScale of 100 beside a revision maxScale of 3. The
 * bounds compared are the ones binding the serving revision, by Cloud Run's
 * documented rules (docs.cloud.google.com/run/docs/configuring/min-instances,
 * "Use both service-level and revision-level minimum or maximum instances"):
 * the lowest maximum wins, the highest minimum wins, and a maximum caps the
 * minimum. The service minimum is split across revisions by traffic; the
 * whole of it is counted here, as one revision serves all traffic. Cloud
 * Run's defaults fill what is absent (min 0, ingress all). */
export function serviceSettings(service: unknown, policy: unknown) {
  const s = obj(service);
  const annotations = obj(obj(s.metadata).annotations);
  const template = obj(obj(s.spec).template);
  const revision = obj(obj(template.metadata).annotations);
  const spec = obj(template.spec);
  const container = obj((spec.containers as unknown[] | undefined)?.[0]);
  const limits = obj(obj(container.resources).limits);
  // Each bound present, as a number: the service's, then the revision's.
  const scales = (key: "minScale" | "maxScale") =>
    [
      annotations[`run.googleapis.com/${key}`],
      revision[`autoscaling.knative.dev/${key}`],
    ]
      .filter((v) => v != null)
      .map(Number);
  const maxes = scales("maxScale");
  const maxInstances = maxes.length ? Math.min(...maxes) : undefined;
  const minInstances = Math.min(
    Math.max(0, ...scales("minScale")),
    maxInstances ?? Infinity,
  );
  const bound = ((obj(policy).bindings as Json[] | undefined) ?? [])
    .filter((b) => obj(b).role === "roles/run.invoker")
    .flatMap((b) => (obj(b).members as string[] | undefined) ?? []);
  // With the invoker check disabled (`--no-invoker-iam-check`, which
  // `run services describe` shows as this service annotation) anyone may
  // call the service whatever the policy binds, so it reads as allUsers.
  const open =
    String(annotations["run.googleapis.com/invoker-iam-disabled"]) === "true";
  const invokers = [
    ...new Set([...bound, ...(open ? ["allUsers"] : [])]),
  ].sort();
  return {
    serviceAccount: spec.serviceAccountName,
    cpu: limits.cpu,
    memory: limits.memory,
    concurrency: spec.containerConcurrency,
    timeoutSeconds: spec.timeoutSeconds,
    ingress: annotations["run.googleapis.com/ingress"] ?? "all",
    minInstances,
    maxInstances,
    invokers,
  };
}

/** A Cloud Run service's origins: its status.url and each URL its
 * run.googleapis.com/urls annotation lists (a JSON array, as a string). */
function serviceOrigins(service: unknown): string[] {
  const s = obj(service);
  let listed: unknown = obj(obj(s.metadata).annotations)[
    "run.googleapis.com/urls"
  ];
  if (typeof listed === "string")
    try {
      listed = JSON.parse(listed);
    } catch {
      listed = [];
    }
  return [obj(s.status).url, ...(Array.isArray(listed) ? listed : [])]
    .filter(
      (url): url is string => typeof url === "string" && URL.canParse(url),
    )
    .map((url) => new URL(url).origin);
}

/** Every setting in the file that production does not hold, as
 * `<where>: <setting>` lines naming the file's value and production's. Only
 * the file's own settings are read from production, so no secret can be
 * printed. */
export function drift(desired: VoiceRuntime, live: Described): string[] {
  const out: string[] = [];
  const compare = (where: string, want: Json, got: Json) => {
    for (const [key, value] of Object.entries(want)) {
      const actual = got[key];
      const same = Array.isArray(value)
        ? JSON.stringify([...value].sort()) === JSON.stringify(actual)
        : String(value) === String(actual);
      if (!same)
        out.push(
          `${where}: ${key} is ${JSON.stringify(actual ?? null)}, the file says ${JSON.stringify(value)}`,
        );
    }
  };
  for (const [name, want] of Object.entries(desired.services)) {
    const found = live.services[name];
    if (!found) {
      out.push(`${name}: not described`);
      continue;
    }
    compare(name, want, serviceSettings(found.service, found.policy));
    // The settings above are the latest revision's (spec.template), and a
    // release deploys with --no-traffic, then moves it: one whose move was
    // forgotten would pass while production serves the revision before.
    const status = obj(obj(found.service).status);
    const latest = status.latestReadyRevisionName;
    const serving = ((status.traffic as Json[] | undefined) ?? [])
      .filter((t) => latest && obj(t).revisionName === latest)
      .reduce((sum, t) => sum + Number(obj(t).percent ?? 0), 0);
    if (serving !== 100)
      out.push(
        `${name}: the latest ready revision serves ${serving} percent of traffic, not 100`,
      );
    // spec.template is the latest created revision: one that failed to start
    // leaves the one before ready and serving, so the settings above are a
    // revision that serves nothing. A status without the field cannot say,
    // and says so rather than reading as not ready.
    if (status.latestCreatedRevisionName === undefined)
      out.push(`${name}: the status has no latestCreatedRevisionName`);
    else if (status.latestCreatedRevisionName !== latest)
      out.push(`${name}: the latest revision is not ready`);
  }
  const queue = obj(live.queue);
  const rate = obj(queue.rateLimits);
  const retry = obj(queue.retryConfig);
  compare(`queue ${desired.queue.name}`, desired.queue, {
    name: String(queue.name ?? "")
      .split("/")
      .at(-1),
    maxConcurrentDispatches: rate.maxConcurrentDispatches,
    maxAttempts: retry.maxAttempts,
    minBackoff: retry.minBackoff,
    maxBackoff: retry.maxBackoff,
    state: queue.state,
  });
  const job = obj(live.scheduler);
  const target = obj(job.httpTarget);
  const uri = String(target.uri ?? "");
  const oidc = obj(target.oidcToken);
  const origin = URL.canParse(uri) ? new URL(uri).origin : uri;
  // The target service's own addresses, compared but never printed: its
  // status.url and every URL Cloud Run lists for it (the
  // run.googleapis.com/urls annotation, a JSON array holding both the
  // hashed and the deterministic <service>-<project number>.<region>.run.app
  // forms). The job may call any of them.
  const matched = serviceOrigins(
    live.services[desired.scheduler.target]?.service,
  ).find((own) => own === origin);
  // Cloud Scheduler uses the target URI as the audience when none is set.
  const audience = String(oidc.audience ?? uri);
  const named = desired.scheduler.target;
  compare(`scheduler ${desired.scheduler.name}`, desired.scheduler, {
    name: String(job.name ?? "")
      .split("/")
      .at(-1),
    schedule: job.schedule,
    timeZone: job.timeZone,
    attemptDeadline: job.attemptDeadline,
    // proto3 leaves a zero out of the answer.
    retryCount: obj(job.retryConfig).retryCount ?? 0,
    state: job.state,
    httpMethod: target.httpMethod,
    target: matched ? named : "another host",
    // The path only: the host is the worker's run.app address.
    uri: URL.canParse(uri) ? new URL(uri).pathname : uri,
    invoker: oidc.serviceAccountEmail,
  });
  // The audience must be the address the job calls.
  if (!matched || audience.replace(/\/$/, "") !== matched)
    out.push(
      `scheduler ${desired.scheduler.name}: OIDC audience is not ${named}'s URL`,
    );
  // Without the worker's secret every reap answers 401. Only whether one is
  // sent is read; its value is never printed or compared.
  const secret = Object.entries(obj(target.headers)).find(
    ([key]) => key.toLowerCase() === WORKER_SECRET_HEADER,
  )?.[1];
  if (typeof secret !== "string" || !secret.length)
    out.push(
      `scheduler ${desired.scheduler.name}: sends no ${WORKER_SECRET_HEADER} header`,
    );
  // milton-finish (a Cloud Run job, as `run jobs describe` gives it: the
  // task's settings sit at spec.template.spec.template.spec) and its trigger.
  const finish = obj(live.finishJob);
  const task = obj(obj(obj(obj(obj(finish.spec).template).spec).template).spec);
  const trigger = obj(live.finishTrigger);
  const wantFinish = desired.finishJob;
  compare(
    `job ${wantFinish.name}`,
    {
      name: wantFinish.name,
      taskTimeoutSeconds: wantFinish.taskTimeoutSeconds,
      maxRetries: wantFinish.maxRetries,
    },
    {
      name: obj(finish.metadata).name,
      // The v1 API gives an int64 as a string.
      taskTimeoutSeconds:
        task.timeoutSeconds === undefined
          ? undefined
          : Number(task.timeoutSeconds),
      // Absent is not read as Cloud Run's default (3): it prints as null,
      // for the release to look at.
      maxRetries:
        task.maxRetries === undefined ? undefined : Number(task.maxRetries),
    },
  );
  compare(
    `scheduler ${wantFinish.name}`,
    {
      name: wantFinish.name,
      schedule: wantFinish.schedule,
      timeZone: wantFinish.timeZone,
      triggerState: wantFinish.triggerState,
    },
    {
      name: String(trigger.name ?? "")
        .split("/")
        .at(-1),
      schedule: trigger.schedule,
      timeZone: trigger.timeZone,
      triggerState: trigger.state,
    },
  );
  const bucket = obj(live.bucket);
  // gcloud's standard form, or the API's (--raw).
  const iam = obj(bucket.iamConfiguration);
  const softDelete = obj(bucket.soft_delete_policy ?? bucket.softDeletePolicy);
  const retention =
    softDelete.retentionDurationSeconds ??
    softDelete.retention_duration_seconds;
  // The bucket is described by its name, so its name is not compared: these
  // four settings here, its lifecycle rules below.
  compare(
    `bucket ${desired.bucket.name}`,
    {
      softDeleteRetentionSeconds: desired.bucket.softDeleteRetentionSeconds,
      versioningEnabled: desired.bucket.versioningEnabled,
      publicAccessPrevention: desired.bucket.publicAccessPrevention,
      uniformBucketLevelAccess: desired.bucket.uniformBucketLevelAccess,
    },
    {
      softDeleteRetentionSeconds:
        retention === undefined ? undefined : Number(retention),
      // Absent on a bucket never versioned.
      versioningEnabled:
        bucket.versioning_enabled ?? obj(bucket.versioning).enabled ?? false,
      publicAccessPrevention:
        bucket.public_access_prevention ?? iam.publicAccessPrevention,
      uniformBucketLevelAccess:
        bucket.uniform_bucket_level_access ??
        obj(iam.uniformBucketLevelAccess).enabled,
    },
  );
  const ruleList =
    (obj(bucket.lifecycle_config ?? bucket.lifecycle).rule as
      Json[] | undefined) ?? [];
  // A rule narrowed by anything else (a creation date, a storage class, a
  // version state) may not delete what the file says it does.
  const extra = [
    ...new Set(
      ruleList.flatMap((rule) =>
        Object.keys(obj(obj(rule).condition)).filter(
          (key) => key !== "age" && key !== "matchesPrefix",
        ),
      ),
    ),
  ].sort();
  if (extra.length)
    out.push(
      `bucket ${desired.bucket.name}: lifecycle conditions other than age and matchesPrefix: ${JSON.stringify(extra)}`,
    );
  const rules = ruleList.flatMap((rule) => {
    const condition = obj(obj(rule).condition);
    const prefixes = (condition.matchesPrefix as string[] | undefined) ?? [
      "(every object)",
    ];
    return prefixes.map(
      (prefix) =>
        `${obj(obj(rule).action).type} ${prefix} after ${condition.age ?? "?"} days`,
    );
  });
  const want = Object.entries(desired.bucket.deleteAfterDays).map(
    ([prefix, days]) => `Delete ${prefix} after ${days} days`,
  );
  const same = (a: string[], b: string[]) =>
    JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  if (!same(rules, want))
    out.push(
      `bucket ${desired.bucket.name}: lifecycle is ${JSON.stringify([...rules].sort())}, the file says ${JSON.stringify([...want].sort())}`,
    );
  // Who may do anything with the bucket: each grant production holds, of
  // any role (a bucket role can list every object's name), against the
  // file's, its condition compared by title and expression. One missing and
  // one extra each get a line.
  const defaults = conventional(desired.project);
  const granted: ObjectGrant[] = (
    (obj(live.bucketPolicy).bindings as Json[] | undefined) ?? []
  ).flatMap((binding) => {
    const b = obj(binding);
    const role = String(b.role ?? "");
    const condition = obj(b.condition);
    return ((b.members as string[] | undefined) ?? [])
      .filter((member) => b.condition || !defaults.has(`${role} ${member}`))
      .map((member) => ({
        role,
        member,
        ...(b.condition
          ? {
              condition: {
                title: String(condition.title ?? ""),
                expression: String(condition.expression ?? ""),
              },
            }
          : {}),
      }));
  });
  const key = (g: ObjectGrant) =>
    JSON.stringify([
      g.role,
      g.member,
      g.condition?.title ?? null,
      g.condition ? canonical(g.condition.expression) : null,
    ]);
  const declared = new Set(desired.bucket.objectAccess.map(key));
  const held = new Set(granted.map(key));
  const titles = new Map(
    desired.bucket.objectAccess.flatMap((g) =>
      g.condition
        ? [[g.condition.title, canonical(g.condition.expression)]]
        : [],
    ),
  );
  const told = (g: ObjectGrant) =>
    `${g.role} to ${g.member} ${
      !g.condition
        ? "unconditionally"
        : `under condition "${g.condition.title}"${
            titles.has(g.condition.title) &&
            titles.get(g.condition.title) !== canonical(g.condition.expression)
              ? " with another expression than the file's"
              : ""
          }`
    }`;
  for (const g of desired.bucket.objectAccess)
    if (!held.has(key(g)))
      out.push(`bucket ${desired.bucket.name}: does not grant ${told(g)}`);
  for (const g of granted)
    if (!declared.has(key(g)))
      out.push(`bucket ${desired.bucket.name}: also grants ${told(g)}`);
  return out;
}

function gcloud(args: string[]): unknown {
  const run = Bun.spawnSync(["gcloud", ...args, "--format=json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  // gcloud's own error output may name the project's resources; it is not
  // printed, only which call failed.
  if (run.exitCode !== 0)
    throw new Error(`gcloud ${args.slice(0, 3).join(" ")} failed`);
  return JSON.parse(run.stdout.toString());
}

if (import.meta.main) {
  const desired = loadVoiceRuntime();
  const where = [`--project=${desired.project}`];
  let live: Described;
  try {
    live = {
      services: Object.fromEntries(
        Object.keys(desired.services).map((name) => [
          name,
          {
            service: gcloud([
              "run",
              "services",
              "describe",
              name,
              ...where,
              `--region=${desired.region}`,
            ]),
            policy: gcloud([
              "run",
              "services",
              "get-iam-policy",
              name,
              ...where,
              `--region=${desired.region}`,
            ]),
          },
        ]),
      ),
      queue: gcloud([
        "tasks",
        "queues",
        "describe",
        desired.queue.name,
        ...where,
        `--location=${desired.region}`,
      ]),
      scheduler: gcloud([
        "scheduler",
        "jobs",
        "describe",
        desired.scheduler.name,
        ...where,
        `--location=${desired.region}`,
      ]),
      finishJob: gcloud([
        "run",
        "jobs",
        "describe",
        desired.finishJob.name,
        ...where,
        `--region=${desired.region}`,
      ]),
      finishTrigger: gcloud([
        "scheduler",
        "jobs",
        "describe",
        desired.finishJob.name,
        ...where,
        `--location=${desired.region}`,
      ]),
      bucket: gcloud([
        "storage",
        "buckets",
        "describe",
        `gs://${desired.bucket.name}`,
        ...where,
      ]),
      bucketPolicy: gcloud([
        "storage",
        "buckets",
        "get-iam-policy",
        `gs://${desired.bucket.name}`,
        ...where,
      ]),
    };
  } catch (error) {
    console.error(error instanceof Error ? error.message : "gcloud failed");
    process.exit(2);
  }
  const lines = drift(desired, live);
  for (const line of lines) console.log(`drift ${line}`);
  console.log(
    lines.length
      ? `${lines.length} differ`
      : "ok: production matches voice-runtime.json",
  );
  process.exitCode = lines.length ? 1 : 0;
}
