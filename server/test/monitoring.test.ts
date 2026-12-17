import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFINITIONS_DIR,
  diff,
  EMAIL_CHANNEL,
  LEGACY_POLICIES,
  loadDefinitions,
  plan,
  resolveChannels,
} from "../scripts/monitoring";

type Condition = {
  displayName: string;
  conditionThreshold?: {
    duration: string;
    aggregations: { alignmentPeriod: string }[];
  };
  conditionAbsent?: { duration: string };
};
type Policy = {
  displayName: string;
  userLabels: { tier: "page" | "gate" };
  documentation?: { content: string; mimeType: string };
  notificationChannels: string[];
  alertStrategy: {
    autoClose?: string;
    notificationRateLimit?: { period: string };
    notificationPrompts?: string[];
    notificationChannelStrategy?: unknown;
  };
  conditions: (Condition & { conditionMatchedLog?: unknown })[];
};

const seconds = (d: string) => Number(d.replace(/s$/, ""));
const pendingDir = join(DEFINITIONS_DIR, "pending");
// Empty once every pending definition is applied; git keeps no empty folder.
const pendingFiles = existsSync(pendingDir) ? readdirSync(pendingDir) : [];
const policies = [
  ...loadDefinitions()
    .filter((d) => d.kind === "policy")
    .map((d) => d.body),
  ...pendingFiles.map((f) =>
    JSON.parse(readFileSync(join(pendingDir, f), "utf8")),
  ),
] as Policy[];

// The spec's stated minimum hold (duration) and window (alignment period) per condition.
const MINIMUMS: [RegExp, { duration: number; window: number }][] = [
  [/^health check failing/, { duration: 600, window: 300 }],
  [/ 5xx: ≥ 10 in 15 min/, { duration: 300, window: 900 }],
  [/ latency: p95/, { duration: 1800, window: 300 }],
  [/ ERROR logs: ≥ 10 in 15 min/, { duration: 300, window: 900 }],
  [/ instances: > 8 for 15 min/, { duration: 900, window: 60 }],
  [/^milton-auth-mail: ≥ 5 failed/, { duration: 0, window: 900 }],
  [
    /^milton-auth-mail: ≥ 3 failed or throttled sends/,
    { duration: 0, window: 900 },
  ],
  [
    /^milton-auth-mail: a delivery pause over 15 min/,
    { duration: 0, window: 900 },
  ],
  [/^milton-auth-maint: ≥ 2 failed/, { duration: 0, window: 2700 }],
  [/^milton-auth-mail: no execution for 20 min/, { duration: 1200, window: 0 }],
  [
    /^milton-auth-maint: no execution for 45 min/,
    { duration: 2700, window: 0 },
  ],
  [/^startup failures/, { duration: 0, window: 900 }],
  [/^gate: /, { duration: 0, window: 300 }],
  [/^milton-e2e-daily: ≥ 1 failed/, { duration: 0, window: 86400 }],
  [/^milton-e2e-daily: no execution for 13 h/, { duration: 46800, window: 0 }],
  [/^milton-finish: ≥ 1 stalled operation/, { duration: 0, window: 3600 }],
  [/^milton-finish: ≥ 2 failed/, { duration: 0, window: 2700 }],
  [/^milton-finish: no execution for 45 min/, { duration: 2700, window: 0 }],
  [
    /^milton-voice-worker: ≥ 1 stage overdue an hour/,
    { duration: 0, window: 900 },
  ],
  [
    /^milton-voice-worker: no reap pass for 30 min/,
    { duration: 1800, window: 300 },
  ],
  [
    /^milton-voice-worker: ≥ 1 failed stage in 1 h/,
    { duration: 0, window: 3600 },
  ],
  [
    /^milton-voice-worker: ≥ 2 waiting stages in 2 h/,
    { duration: 0, window: 7200 },
  ],
];

test("page policies email only the ops channel, once per incident, and auto-close", () => {
  const page = policies.filter((p) => p.userLabels.tier === "page");
  expect(page.map((p) => p.displayName).sort()).toEqual([
    "milton-app",
    "milton-auth",
    "milton-auth-mail",
    "milton-e2e-daily",
    "milton-finish",
    "milton-instance-start",
    "milton-jobs",
    "milton-mcp",
    "milton-uptime",
    "milton-voice",
    "milton-voice-worker",
  ]);
  for (const p of page) {
    expect(p.notificationChannels).toEqual([EMAIL_CHANNEL]);
    expect(p.alertStrategy.autoClose).toBe("1800s");
    expect(p.alertStrategy.notificationChannelStrategy).toBeUndefined();
    // The API implements notificationRateLimit only for log-match conditions;
    // metric policies notify on open only, so one email per incident.
    if (p.conditions.some((c) => c.conditionMatchedLog))
      expect(
        seconds(p.alertStrategy.notificationRateLimit!.period),
      ).toBeGreaterThanOrEqual(3600);
    else expect(p.alertStrategy.notificationPrompts).toEqual(["OPENED"]);
    expect(p.documentation?.mimeType).toBe("text/markdown");
    expect(p.documentation?.content).toContain("Check first");
    expect(p.documentation?.content).toContain("Reason:");
    // The API refuses documentation over 8,192 characters or 10,240 UTF-8
    // bytes, whichever is smaller (AlertPolicy.Documentation.content).
    const content = p.documentation!.content;
    expect([...content].length).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(10_240);
  }
});

test("the release gate emails no one", () => {
  const gate = policies.filter((p) => p.userLabels.tier === "gate");
  expect(gate.map((p) => p.displayName)).toEqual(["milton-release-gate"]);
  expect(gate[0]!.notificationChannels).toEqual([]);
  expect(gate[0]!.alertStrategy.autoClose).toBe("1800s");
});

test("every condition holds at least its stated duration and window", () => {
  for (const c of policies.flatMap((p) => p.conditions)) {
    const min = MINIMUMS.find(([re]) => re.test(c.displayName))?.[1];
    expect(min, c.displayName).toBeDefined();
    const spec = c.conditionThreshold ?? c.conditionAbsent;
    expect(spec, c.displayName).toBeDefined();
    expect(seconds(spec!.duration)).toBeGreaterThanOrEqual(min!.duration);
    if (c.conditionThreshold)
      expect(
        seconds(c.conditionThreshold.aggregations[0]!.alignmentPeriod),
      ).toBeGreaterThanOrEqual(min!.window);
  }
});

test("no definition names another notification channel or type", () => {
  const files = [
    ...readdirSync(DEFINITIONS_DIR).filter((f) => f.endsWith(".json")),
    ...pendingFiles.map((f) => join("pending", f)),
  ];
  for (const f of files) {
    const text = readFileSync(join(DEFINITIONS_DIR, f), "utf8");
    expect(text, f).not.toMatch(/notificationChannels\//);
    expect(text, f).not.toMatch(
      /\b(slack|sms|webhook\w*|pagerduty|pubsub|campfire|hipchat|google_chat)\b/i,
    );
  }
  expect(() =>
    resolveChannels({ notificationChannels: ["milton-other"] }, "x"),
  ).toThrow("refusing notification channel");
});

test("a second apply plans no change, and only the named legacy policies are deleted", () => {
  const defs = loadDefinitions();
  const channel = "projects/milton-510506/notificationChannels/1";
  // What the APIs return after the first apply: server fields added, proto defaults dropped.
  const echo = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(echo)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .filter(
                ([, x]) =>
                  x !== "0s" && x !== 0 && !(Array.isArray(x) && !x.length),
              )
              .map(([k, x]) => [k, echo(x)]),
          )
        : v;
  const live = (kind: string) =>
    defs
      .filter((d) => d.kind === kind)
      .map((d, i) => ({
        ...(echo(
          kind === "policy" ? resolveChannels(d.body, channel) : d.body,
        ) as object),
        name:
          kind === "metric" ? (d.body.name as string) : `server/${kind}/${i}`,
        creationRecord: { mutateTime: "2026-11-08T00:00:00Z" },
      }));
  const [legacyId, legacyName] = LEGACY_POLICIES[0];
  const policiesLive = [
    ...live("policy"),
    {
      name: `projects/milton-510506/alertPolicies/${legacyId}`,
      displayName: legacyName,
    },
    {
      name: "projects/milton-510506/alertPolicies/9",
      displayName: "someone-elses",
    },
  ];
  const actions = plan(
    defs,
    { metrics: live("metric"), uptime: live("uptime"), policies: policiesLive },
    channel,
  );
  expect(actions.filter((a) => a.op !== "unchanged")).toEqual([
    {
      op: "delete",
      name: `projects/milton-510506/alertPolicies/${legacyId}`,
      displayName: legacyName,
    },
  ]);
  expect(diff({ filter: 'a = "x y"' }, { filter: 'a="x y"' })).toEqual([]);
  expect(diff({ filter: 'a = "x y"' }, { filter: 'a = "xy"' })).toEqual([
    "filter",
  ]);
});

test("the auth mail alert counts the delivery job's own failed and throttled lines, 3 in 15 min", async () => {
  const { problemLine } = await import("../../apps/auth/src/mail-log.ts");
  const defs = loadDefinitions();
  const metric = defs.find(
    (d) => d.kind === "metric" && d.key === "milton-auth-mail-problems",
  )!.body as { filter: string };
  // The filter reads exactly the fields the job writes, as jsonPayload.
  const lines = (["failed", "throttled"] as const).map(
    (o) => JSON.parse(problemLine(o)) as Record<string, string>,
  );
  expect(lines.map((l) => Object.keys(l))).toEqual([
    ["message", "outcome"],
    ["message", "outcome"],
  ]);
  expect(metric.filter).toBe(
    'resource.type="cloud_run_job" AND resource.labels.job_name="milton-auth-mail"' +
      ` AND jsonPayload.message="${lines[0]!.message}"` +
      ` AND jsonPayload.outcome=("${lines[0]!.outcome}" OR "${lines[1]!.outcome}")`,
  );
  // A sent or retried send writes no line.
  expect(lines.map((l) => l.outcome)).toEqual(["failed", "throttled"]);
  const policy = policies.find((p) => p.displayName === "milton-auth-mail")!;
  expect(policy.conditions.map((c) => c.displayName)).toEqual([
    "milton-auth-mail: ≥ 3 failed or throttled sends in 15 min",
    "milton-auth-mail: a delivery pause over 15 min",
  ]);
  const threshold = policy.conditions[0]!.conditionThreshold as unknown as {
    filter: string;
    comparison: string;
    thresholdValue: number;
    duration: string;
    aggregations: Record<string, unknown>[];
  };
  expect(threshold.filter).toBe(
    'metric.type = "logging.googleapis.com/user/milton-auth-mail-problems" AND resource.type = "cloud_run_job" AND resource.labels.job_name = "milton-auth-mail"',
  );
  // 3 or more in a rolling 15 minutes: GT 2, summed over the window.
  expect([threshold.comparison, threshold.thresholdValue]).toEqual([
    "COMPARISON_GT",
    2,
  ]);
  expect(threshold.duration).toBe("0s");
  expect(threshold.aggregations).toEqual([
    {
      alignmentPeriod: "900s",
      perSeriesAligner: "ALIGN_DELTA",
      crossSeriesReducer: "REDUCE_SUM",
      groupByFields: ["resource.label.job_name"],
    },
  ]);
});

test("one delivery pause longer than the 15-minute delivery lifetime pages", async () => {
  const { pauseLine } = await import("../../apps/auth/src/mail-log.ts");
  const metric = loadDefinitions().find(
    (d) => d.kind === "metric" && d.key === "milton-auth-mail-long-pause",
  )!.body as { filter: string };
  const line = JSON.parse(pauseLine(3600)) as Record<string, unknown>;
  expect(Object.keys(line)).toEqual(["message", "seconds"]);
  expect(line.seconds).toBe(3600);
  // Over 900 s: longer than any queued message lives, so they would expire.
  expect(metric.filter).toBe(
    'resource.type="cloud_run_job" AND resource.labels.job_name="milton-auth-mail"' +
      ` AND jsonPayload.message="${String(line.message)}" AND jsonPayload.seconds>900`,
  );
  const condition = policies
    .find((p) => p.displayName === "milton-auth-mail")!
    .conditions.find(
      (c) => c.displayName === "milton-auth-mail: a delivery pause over 15 min",
    )!.conditionThreshold as unknown as {
    filter: string;
    comparison: string;
    thresholdValue: number;
    duration: string;
    aggregations: Record<string, unknown>[];
  };
  expect(condition.filter).toBe(
    'metric.type = "logging.googleapis.com/user/milton-auth-mail-long-pause" AND resource.type = "cloud_run_job" AND resource.labels.job_name = "milton-auth-mail"',
  );
  // One event pages: GT 0 over 15 minutes.
  expect([
    condition.comparison,
    condition.thresholdValue,
    condition.duration,
  ]).toEqual(["COMPARISON_GT", 0, "0s"]);
  expect(condition.aggregations).toEqual([
    {
      alignmentPeriod: "900s",
      perSeriesAligner: "ALIGN_DELTA",
      crossSeriesReducer: "REDUCE_SUM",
      groupByFields: ["resource.label.job_name"],
    },
  ]);
});

test("the finish job's stalled line pages through its log metric, and its failed executions open the release gate", async () => {
  const { stalledLine } = await import("../scripts/finish.ts");
  const line = JSON.parse(stalledLine(2)) as Record<string, unknown>;
  expect(line).toEqual({
    severity: "ERROR",
    message: "lifecycle_stalled",
    count: 2,
  });
  const metric = loadDefinitions().find(
    (d) => d.kind === "metric" && d.key === "milton-finish-stalled",
  )!.body as { filter: string };
  // The filter reads the field the job writes, as jsonPayload.
  expect(metric.filter).toBe(
    'resource.type="cloud_run_job" AND resource.labels.job_name="milton-finish"' +
      ` AND jsonPayload.message="${String(line.message)}"`,
  );
  const policy = policies.find((p) => p.displayName === "milton-finish")!;
  expect(policy.conditions.map((c) => c.displayName)).toEqual([
    "milton-finish: ≥ 1 stalled operation in 1 h",
    "milton-finish: ≥ 2 failed executions in 45 min",
    "milton-finish: no execution for 45 min",
  ]);
  const stalled = policy.conditions[0]!.conditionThreshold as unknown as {
    filter: string;
    comparison: string;
    thresholdValue: number;
  };
  expect(stalled.filter).toBe(
    'metric.type = "logging.googleapis.com/user/milton-finish-stalled" AND resource.type = "cloud_run_job" AND resource.labels.job_name = "milton-finish"',
  );
  expect([stalled.comparison, stalled.thresholdValue]).toEqual([
    "COMPARISON_GT",
    0,
  ]);
  const failed = policy.conditions[1]!.conditionThreshold as unknown as {
    thresholdValue: number;
  };
  expect(failed.thresholdValue).toBe(1);
  const gate = policies.find((p) => p.displayName === "milton-release-gate")!;
  const jobs = gate.conditions.find(
    (c) => c.displayName === "gate: any failed job execution in 5 min",
  )!.conditionThreshold as unknown as { filter: string };
  expect(jobs.filter).toContain(
    'resource.labels.job_name = one_of("milton-auth-mail", "milton-auth-maint", "milton-finish")',
  );
});

test("the voice services share the error, startup and gate signals, and the worker pages on a failed stage, waiting stages, an overdue stage or a missed reap", async () => {
  const { stageFailedLine, stageOverdueLine, stageWaitingLine } =
    await import("../src/voice/worker.ts");
  const defs = loadDefinitions();
  const metric = (name: string) =>
    defs.find((d) => d.kind === "metric" && d.key === name)!.body as {
      filter: string;
    };
  const voice = '"milton-voice", "milton-voice-worker"';
  for (const name of ["milton-errors", "milton-startup-failures"])
    expect(metric(name).filter).toContain(
      '"milton-admit" OR "milton-voice" OR "milton-voice-worker")',
    );
  const gate = policies.find((p) => p.displayName === "milton-release-gate")!;
  const gated = gate.conditions
    .filter((c) =>
      (c.conditionThreshold as unknown as { filter: string }).filter.includes(
        voice,
      ),
    )
    .map((c) => c.displayName);
  expect(gated).toEqual([
    "gate: any 5xx in 5 min",
    "gate: any ERROR log entry in 5 min",
    "gate: any startup failure in 5 min",
    "gate: ≥ 10 429s in 5 min",
  ]);
  const start = policies.find(
    (p) => p.displayName === "milton-instance-start",
  )!;
  expect(
    (start.conditions[0]!.conditionThreshold as unknown as { filter: string })
      .filter,
  ).toContain(voice);
  // The line the worker prints is what the metric reads, as jsonPayload.
  const line = JSON.parse(stageFailedLine("summarize", "blocked")) as Record<
    string,
    string
  >;
  expect(line).toEqual({
    severity: "ERROR",
    message: "voice_stage_failed",
    stage: "summarize",
    reason: "blocked",
  });
  expect(metric("milton-voice-stage-failed").filter).toBe(
    'resource.type="cloud_run_revision" AND resource.labels.service_name="milton-voice-worker"' +
      ` AND jsonPayload.message="${line.message}"`,
  );
  const waitingLine = JSON.parse(
    stageWaitingLine("transcribe", "rate_limited"),
  ) as Record<string, string>;
  expect(waitingLine.message).toBe("voice_stage_waiting");
  expect(metric("milton-voice-stage-waiting").filter).toBe(
    'resource.type="cloud_run_revision" AND resource.labels.service_name="milton-voice-worker"' +
      ` AND jsonPayload.message="${waitingLine.message}"`,
  );
  expect(
    JSON.parse(stageOverdueLine("summarize")) as Record<string, string>,
  ).toEqual({
    severity: "WARNING",
    message: "voice_stage_overdue",
    stage: "summarize",
  });
  expect(metric("milton-voice-stage-overdue").filter).toBe(
    'resource.type="cloud_run_revision" AND resource.labels.service_name="milton-voice-worker"' +
      ' AND jsonPayload.message="voice_stage_overdue"',
  );
  expect(metric("milton-voice-reap-passes").filter).toContain(
    'httpRequest.requestUrl:"/internal/voice/reap" AND httpRequest.status=200',
  );
  const worker = policies.find((p) => p.displayName === "milton-voice-worker")!;
  type Spec = {
    filter: string;
    comparison?: string;
    thresholdValue?: number;
    duration: string;
    evaluationMissingData?: string;
    aggregations: { perSeriesAligner: string; alignmentPeriod: string }[];
  };
  const spec = (name: string) => {
    const c = worker.conditions.find((x) => x.displayName === name)!;
    return (c.conditionThreshold ?? c.conditionAbsent) as unknown as Spec;
  };
  // Any overdue line in a quarter hour pages: the reaper repeats it every
  // pass while the stage stays stuck.
  const overdue = spec("milton-voice-worker: ≥ 1 stage overdue an hour");
  expect(overdue.filter).toContain("user/milton-voice-stage-overdue");
  expect([
    overdue.aggregations[0]!.perSeriesAligner,
    overdue.aggregations[0]!.alignmentPeriod,
    overdue.comparison,
    overdue.thresholdValue,
    overdue.duration,
  ]).toEqual(["ALIGN_DELTA", "900s", "COMPARISON_GT", 0, "0s"]);
  const failed = spec("milton-voice-worker: ≥ 1 failed stage in 1 h");
  expect(failed.filter).toContain("user/milton-voice-stage-failed");
  expect([failed.comparison, failed.thresholdValue]).toEqual([
    "COMPARISON_GT",
    0,
  ]);
  // Two or more waiting lines summed over 2 hours.
  const waiting = spec("milton-voice-worker: ≥ 2 waiting stages in 2 h");
  expect(waiting.filter).toContain("user/milton-voice-stage-waiting");
  expect([
    waiting.aggregations[0]!.perSeriesAligner,
    waiting.aggregations[0]!.alignmentPeriod,
    waiting.comparison,
    waiting.thresholdValue,
    waiting.duration,
  ]).toEqual(["ALIGN_DELTA", "7200s", "COMPARISON_GT", 1, "0s"]);
  // Fewer than 1 pass in every 5-minute window for 30 minutes, an empty
  // window counting as none, whether or not the log metric writes zeros.
  const reap = spec("milton-voice-worker: no reap pass for 30 min");
  expect(reap.filter).toContain("user/milton-voice-reap-passes");
  expect([
    reap.aggregations[0]!.perSeriesAligner,
    reap.aggregations[0]!.alignmentPeriod,
    reap.comparison,
    reap.thresholdValue,
    reap.duration,
    reap.evaluationMissingData,
  ]).toEqual([
    "ALIGN_DELTA",
    "300s",
    "COMPARISON_LT",
    1,
    "1800s",
    "EVALUATION_MISSING_DATA_ACTIVE",
  ]);
  // The API is capped at 3 instances, so it has no instance condition.
  const api = policies.find((p) => p.displayName === "milton-voice")!;
  expect(api.conditions.some((c) => / instances: /.test(c.displayName))).toBe(
    false,
  );
});
