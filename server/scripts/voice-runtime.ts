// The voice services' safety settings as code: server/deploy/voice-runtime.json
// holds what the worker's correctness relies on (one request per instance, its
// request timeout, the queue's dispatch cap and retries, the reap job), and
// server/test/voice-runtime.test.ts checks every relation the code assumes
// against it. This compares the file with production, read only: each service,
// its invokers, the queue and the reap job through `gcloud ... describe
// --format=json`, and prints one line per setting that differs, never a value
// outside the file (the job's headers hold the worker secret). Exit 0 when all
// match, 1 on drift, 2 when gcloud could not be read.
//
//   bun server/scripts/voice-runtime.ts            # release checklist, read only
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
  };
  scheduler: {
    name: string;
    schedule: string;
    timeZone: string;
    attemptDeadline: string;
    retryCount: number;
    uri: string;
    invoker: string;
  };
};

export const loadVoiceRuntime = (file = SETTINGS_FILE) =>
  JSON.parse(readFileSync(file, "utf8")) as VoiceRuntime;

/** What gcloud answered, as JSON, for one service, its IAM policy, the queue
 * and the job. */
export type Described = {
  services: Record<string, { service: unknown; policy: unknown }>;
  queue: unknown;
  scheduler: unknown;
};

type Json = Record<string, any>;
const obj = (v: unknown): Json =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};

/** A Cloud Run service (knative Service, as `run services describe` gives it)
 * and its IAM policy in the file's shape. Instance bounds may sit on the
 * service or on its revision template; Cloud Run's defaults fill what is
 * absent (min 0, ingress all). */
export function serviceSettings(service: unknown, policy: unknown) {
  const s = obj(service);
  const annotations = obj(obj(s.metadata).annotations);
  const template = obj(obj(s.spec).template);
  const revision = obj(obj(template.metadata).annotations);
  const spec = obj(template.spec);
  const container = obj((spec.containers as unknown[] | undefined)?.[0]);
  const limits = obj(obj(container.resources).limits);
  const scale = (key: "minScale" | "maxScale") =>
    annotations[`run.googleapis.com/${key}`] ??
    revision[`autoscaling.knative.dev/${key}`];
  const invokers = ((obj(policy).bindings as Json[] | undefined) ?? [])
    .filter((b) => obj(b).role === "roles/run.invoker")
    .flatMap((b) => (obj(b).members as string[] | undefined) ?? [])
    .sort();
  return {
    serviceAccount: spec.serviceAccountName,
    cpu: limits.cpu,
    memory: limits.memory,
    concurrency: spec.containerConcurrency,
    timeoutSeconds: spec.timeoutSeconds,
    ingress: annotations["run.googleapis.com/ingress"] ?? "all",
    minInstances: Number(scale("minScale") ?? 0),
    maxInstances:
      scale("maxScale") === undefined ? undefined : Number(scale("maxScale")),
    invokers,
  };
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
  });
  const job = obj(live.scheduler);
  const target = obj(job.httpTarget);
  const uri = String(target.uri ?? "");
  compare(`scheduler ${desired.scheduler.name}`, desired.scheduler, {
    name: String(job.name ?? "")
      .split("/")
      .at(-1),
    schedule: job.schedule,
    timeZone: job.timeZone,
    attemptDeadline: job.attemptDeadline,
    // proto3 leaves a zero out of the answer.
    retryCount: obj(job.retryConfig).retryCount ?? 0,
    // The path only: the host is the worker's run.app address.
    uri: URL.canParse(uri) ? new URL(uri).pathname : uri,
    invoker: obj(target.oidcToken).serviceAccountEmail,
  });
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
