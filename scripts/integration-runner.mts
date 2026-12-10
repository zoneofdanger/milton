// The stage runner both integration suites share (server/scripts/auth-integration.ts
// and apps/auth/scripts/integration.ts). Test-only: neither image's build context
// names scripts/, so it never ships.
import assert from "node:assert/strict";

export interface IntegrationStage<Ctx> {
  name: string;
  description: string;
  dependsOn?: readonly string[];
  run: (ctx: Ctx) => Promise<void>;
}

export interface ParsedCli {
  list: boolean;
  filter: string | undefined;
}

const SENSITIVE_KEY =
  /password|token|secret|authorization|cookie|key|hash|code|bearer/i;

const MAX_DIAGNOSTIC_CHARS = 200;

export function truncate(text: string, max = MAX_DIAGNOSTIC_CHARS): string {
  return text.length <= max ? text : text.slice(0, max - 3) + "...";
}

export function redactString(input: string): string {
  let out = input;
  // Redact credentials in URLs of any scheme (e.g. https://user:pass@host, postgresql://...)
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, "$1[REDACTED]@");
  // Redact Bearer / Basic authorization values
  out = out.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    "$1 [REDACTED]",
  );
  // Redact Milton connection keys (mk_<id>_<secret>)
  out = out.replace(
    /\bmk_[A-Za-z0-9_-]{8,}_[A-Za-z0-9_-]{8,}\b/g,
    "[REDACTED]",
  );
  // Redact JWTs (three base64url segments starting with eyJ)
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
    "[REDACTED]",
  );
  // Redact JSON-quoted key/value pairs matching sensitive names
  out = out.replace(
    /("[^"]*(?:password|token|secret|authorization|cookie|key|hash|code|bearer)[^"]*"\s*:\s*)("[^"\\]*(?:\\.[^"\\]*)*"|[^\s,}\]]+)/gi,
    '$1"[REDACTED]"',
  );
  // Redact query/header/kv/util.inspect assignments matching sensitive names
  out = out.replace(
    /\b([A-Za-z0-9_.-]*(?:password|token|secret|authorization|cookie|key|hash|code|bearer)[A-Za-z0-9_.-]*)\s*([=:])\s*(?:"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|[^\s&;,}"'\n]+)/gi,
    "$1$2[REDACTED]",
  );
  // Redact __Host- / __Secure- cookie values
  out = out.replace(
    /\b(__(?:Host|Secure)-[A-Za-z0-9_.-]+)=([^\s;,]+)/g,
    "$1=[REDACTED]",
  );
  // Redact long hex digests/secrets (32+ hex chars)
  out = out.replace(/\b[0-9a-f]{32,}\b/gi, "[REDACTED]");
  return out;
}

function redactDiagnosticString(input: string): string {
  const scrubbed = redactString(input);
  if (SENSITIVE_KEY.test(scrubbed)) return "[REDACTED]";
  return truncate(scrubbed);
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactDiagnosticString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "symbol") return String(value);
  if (typeof value === "function") return `[Function ${value.name || "anon"}]`;
  if (value instanceof RegExp) return truncate(redactString(String(value)));
  if (value instanceof Date) return value.toISOString();
  if (value instanceof URL) return truncate(redactString(value.href));
  if (value instanceof Uint8Array) return `[Uint8Array(${value.byteLength})]`;
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      if (value instanceof Headers) {
        const obj: Record<string, unknown> = {};
        for (const [k, v] of value.entries()) {
          obj[k] = SENSITIVE_KEY.test(k)
            ? "[REDACTED]"
            : sanitizeValue(v, seen);
        }
        return obj;
      }
      if (value instanceof Map) {
        const obj: Record<string, unknown> = {};
        for (const [k, v] of value.entries()) {
          const key = String(k);
          obj[key] = SENSITIVE_KEY.test(key)
            ? "[REDACTED]"
            : sanitizeValue(v, seen);
        }
        return obj;
      }
      if (value instanceof Set) {
        return [...value].map((v) => sanitizeValue(v, seen));
      }
      if (Array.isArray(value)) {
        return value.map((v) => sanitizeValue(v, seen));
      }
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        obj[k] = SENSITIVE_KEY.test(k) ? "[REDACTED]" : sanitizeValue(v, seen);
      }
      return obj;
    } finally {
      seen.delete(value);
    }
  }
  return "[Unknown]";
}

export function formatRedactedDiagnostic(value: unknown): string {
  try {
    if (typeof value === "string") return redactDiagnosticString(value);
    const sanitized = sanitizeValue(value, new WeakSet<object>());
    const serialized =
      typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized);
    return truncate(redactString(serialized ?? String(sanitized)));
  } catch {
    return "[Unserializable]";
  }
}

export function formatRedactedStack(error: unknown): string {
  if (!(error instanceof Error) || !error.stack) return "";
  return error.stack
    .split("\n")
    .filter((line) => /^\s+at\s+/.test(line))
    .join("\n");
}

export function parseIntegrationCli(argv: readonly string[]): ParsedCli {
  let list = false;
  let filter: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--list") {
      list = true;
    } else if (arg === "--filter") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        throw new Error("--filter requires a non-empty substring");
      }
      filter = next;
    } else if (arg.startsWith("--filter=")) {
      const value = arg.slice("--filter=".length);
      if (!value) throw new Error("--filter requires a non-empty substring");
      filter = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { list, filter };
}

export function selectStages<Ctx>(
  stages: readonly IntegrationStage<Ctx>[],
  filter: string | undefined,
): IntegrationStage<Ctx>[] {
  if (filter === undefined) return [...stages];
  const needle = filter.toLowerCase();
  return stages.filter((s) => s.name.toLowerCase().includes(needle));
}

export async function runSelectedStages<Ctx>(options: {
  stages: readonly IntegrationStage<Ctx>[];
  selected: readonly IntegrationStage<Ctx>[];
  ctx: Ctx;
  onStageStart: (stageName: string) => void;
}): Promise<number> {
  const { stages, selected, ctx, onStageStart } = options;
  const byName = new Map(stages.map((s) => [s.name, s]));
  assert.equal(byName.size, stages.length, "duplicate integration stage names");
  const selectedNames = new Set(selected.map((s) => s.name));
  const completed = new Set<string>();
  const visiting = new Set<string>();
  let ran = 0;

  const execute = async (stage: IntegrationStage<Ctx>): Promise<void> => {
    if (completed.has(stage.name)) return;
    if (visiting.has(stage.name)) {
      throw new Error(`cyclic stage dependency: ${stage.name}`);
    }
    visiting.add(stage.name);
    for (const depName of stage.dependsOn ?? []) {
      const dep = byName.get(depName);
      if (!dep) throw new Error(`unknown dependency stage: ${depName}`);
      await execute(dep);
    }
    onStageStart(stage.name);
    await stage.run(ctx);
    completed.add(stage.name);
    visiting.delete(stage.name);
    if (selectedNames.has(stage.name)) {
      ran++;
      console.log(`PASS [${stage.name}] ${stage.description}`);
    }
  };

  for (const stage of selected) {
    await execute(stage);
  }
  return ran;
}

export function reportIntegrationFailure(
  label: string,
  stage: string,
  error: unknown,
): void {
  const name = error instanceof Error ? error.name : "unknown";
  const message =
    error instanceof assert.AssertionError
      ? error.generatedMessage
        ? `assertion failed (operator=${error.operator})`
        : truncate(redactString(error.message.split("\n")[0] ?? ""))
      : error instanceof Error
        ? truncate(redactString(error.message))
        : formatRedactedDiagnostic(error);
  console.error(`FAIL ${label} [stage=${stage}] ${name}: ${message}`);
  if (error instanceof assert.AssertionError) {
    console.error(`  expected: ${formatRedactedDiagnostic(error.expected)}`);
    console.error(`  actual:   ${formatRedactedDiagnostic(error.actual)}`);
  }
  if (error instanceof Error) {
    const stack = formatRedactedStack(error);
    if (stack) console.error(stack);
  }
}
