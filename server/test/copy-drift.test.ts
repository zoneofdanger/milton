import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { z } from "zod";
import { PRICE_USD, STANDING_LINE, TRIAL_DAYS } from "@milton/theme/facts";
import { MCP_URL } from "../../apps/site/src/data/connect";
import { cookieName } from "../src/auth-oidc";
import type { RuntimeConfig } from "../src/config";
import { MAX_REQUEST_BYTES } from "../src/http";
import {
  intentInput,
  memoContextInput,
  memoInput,
  REQUEST_ID,
  saveMemoInput,
} from "../src/mcp-tools";
import { SERVED_PER_EXAMPLE } from "../src/store/changes";
import { keyName } from "../src/store/connection-keys";
import { EXAMPLE_BUDGET, MAX_STEERED } from "../src/store/memos";
import { MAX_REQUEST_CHARS, MAX_REQUEST_LINES } from "../src/store/save";
import { SCOREBOARD_DAYS_AT, scoreboard } from "../src/store/score";
import { setupScript } from "../src/store/setup";
import {
  getTranscriptInput,
  listTranscriptsInput,
  searchTranscriptsInput,
  TRANSCRIPT_RESULT_BYTES,
} from "../src/store/voice-mcp";
import { FAILED_AUDIO_DAYS, PAUSED_AUDIO_DAYS } from "../src/voice/store";

// Copy drifts wherever no test reads it. These checks read the copy people see.
const root = new URL("../../", import.meta.url).pathname;
const tracked = (...pathspecs: string[]) =>
  execFileSync("git", ["-C", root, "ls-files", "-z", "--", ...pathspecs], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
const read = (path: string) => readFileSync(root + path, "utf8");
const lineOf = (text: string, index: number) =>
  text.slice(0, index).split("\n").length;

/** Copy served to AIs: /agents.md, /llms.txt, the connect commands and the
 * setup prompt. */
const AI_COPY = [
  ":(glob)apps/site/src/pages/*.ts",
  "apps/site/src/data/connect.ts",
  "packages/theme/setup-prompt.ts",
];

/** The site, the consent screen, the app's pages, copy served to AIs and the
 * docs read first. */
const COPY = [
  ":(glob)apps/site/src/**/*.astro",
  ...AI_COPY,
  "apps/auth/src/screens.tsx",
  ":(glob)server/src/*.tsx",
  "README.md",
  "TODO.md",
  "AGENTS.md",
];

/** Words #76 retired: memos replaced rules, samples, list_reports and exact
 * edits, and copy says "AI", not "assistant". Words may wrap across lines. */
const RETIRED =
  /list_reports|exact[\s_-]+edits?|instruction\s+cards?|writing\s+rules|your\s+rules|rules\s+and\s+samples|samples?|assistants?/gi;

/** A match inside code is not copy: part of a longer word, identifier, path,
 * tag or call (`AssistantSetup`, `/assistants`, `.samples`, `assistants(`); a
 * word quoted on its own, which is a key, a class or a mention ("assistant");
 * or a declared or imported name. */
const inCode = (text: string, start: number, end: number) =>
  /[-_/.<\w]/.test(text[start - 1] ?? "") ||
  /[-_(\w]/.test(text[end] ?? "") ||
  (text[start - 1] === '"' && text[end] === '"') ||
  /(?:\bconst|\bimport\s*\{)\s*$/.test(text.slice(0, start));

/** Lines from one containing `retired-words: off` through one containing
 * `retired-words: on` are historical and skipped; each marker says why. */
const historical = (text: string) => {
  let off = false;
  return text.split("\n").map((line) => {
    if (line.includes("retired-words: off")) off = true;
    const skip = off;
    if (line.includes("retired-words: on")) off = false;
    return skip;
  });
};

test("user copy uses none of the retired product words", () => {
  const hits: string[] = [];
  for (const file of tracked(...COPY)) {
    const text = read(file);
    const skip = historical(text);
    for (const match of text.matchAll(RETIRED)) {
      const line = lineOf(text, match.index);
      if (
        skip[line - 1] ||
        inCode(text, match.index, match.index + match[0].length)
      )
        continue;
      hits.push(`${file}:${line}: ${match[0].replace(/\s+/g, " ")}`);
    }
  }
  expect(hits).toEqual([]);
});

/** Trial-length claims; the scoreboard's "the 30 days before" is a window, not
 * the trial. Claims may wrap and use curly apostrophes. */
const TRIAL_CLAIMS = [
  /(\d+)[\s‑-]+day(?:\s+\w+)?\s+trial/gi,
  /free\s+for\s+(\d+)\s+days/gi,
  /(\d+)\s+days\s+free\b/gi,
  /first\s+(\d+)\s+days[’']?\s+are\s+free/gi,
  /\bthe\s+(\d+)\s+days\b(?![’']?\s+before)/gi,
];
const PRICES = /\$(\d+\.\d{2})(?!\d)/g;
/** The server's own code, where text an AI relays or a page shows can state
 * the price or trial too. */
const SERVER_CODE = [":(glob)server/src/**/*.ts"];

test("copy states the standing line, trial length and price that code uses", () => {
  expect(read("README.md")).toContain(STANDING_LINE);
  const wrong: string[] = [];
  let trials = 0;
  let prices = 0;
  const scanned: string[] = [];
  for (const file of tracked(
    ":(glob)apps/site/src/pages/*.astro",
    ":(glob)server/src/*.tsx",
    ...AI_COPY,
    // The demo clip's closing card states the trial too.
    "apps/site/src/data/milton-demo.cast",
    ...SERVER_CODE,
  )) {
    scanned.push(file);
    const text = read(file);
    for (const claim of TRIAL_CLAIMS)
      for (const match of text.matchAll(claim)) {
        trials++;
        if (Number(match[1]) !== TRIAL_DAYS)
          wrong.push(`${file}:${lineOf(text, match.index)}: ${match[0]}`);
      }
    for (const match of text.matchAll(PRICES)) {
      prices++;
      if (match[1] !== PRICE_USD)
        wrong.push(`${file}:${lineOf(text, match.index)}: ${match[0]}`);
    }
  }
  expect(wrong).toEqual([]);
  // The patterns still find the claims they guard.
  expect(trials).toBeGreaterThan(5);
  expect(prices).toBeGreaterThan(5);
  // The server's TypeScript is scanned, served text included.
  expect(scanned).toContain("server/src/store/trials.ts");
});

/** Agent notes live in the ignored .agents folder, so a tracked link into its
 * tmp notes is dead for everyone else. Known links, with why each stays. */
const TMP_LINKS: Record<string, string> = {
  ".github/workflows/checks.yml": "names the folder the agent-docs step guards",
  "docs/checks.md": "describes these checks",
  "scripts/agent-docs.ts": "the vendored checker matches the folder it guards",
  "docs/research/derived-systems-2026.md":
    "its source reports; moves with the held docs restructure",
};

test("no tracked file links into untracked agent notes", () => {
  const linking = tracked().filter((file) => {
    let bytes: Buffer;
    try {
      bytes = readFileSync(root + file);
    } catch {
      return false; // deleted in the working tree
    }
    return !bytes.includes(0) && /\.agents\/tmp/.test(bytes.toString("utf8"));
  });
  expect(linking.sort()).toEqual(Object.keys(TMP_LINKS).sort());
});

test("the privacy page limits 'no longer served' to reports and discloses historical receipt retention and replay", () => {
  const privacy = read("apps/site/src/pages/privacy.astro").replace(
    /\s+/g,
    " ",
  );
  expect(privacy).not.toContain("no longer uses or serves any of it");
  expect(privacy).toContain("no longer serves it in the reports your AIs read");
  expect(privacy).toContain(
    "Milton returns that stored receipt as it was, which can include those notes, rounds or your cover sheet’s text, marked as a past receipt, not current guidance",
  );
  expect(privacy).toContain(
    "Historical save receipts remain stored until account deletion and are not included in these views.",
  );
  expect(privacy).toContain(
    "Receipts of past saves remain until account deletion.",
  );
});

test("the homepage demo's footer qualifies the same-request claim as its provenance does", () => {
  const home = read("apps/site/src/pages/index.astro");
  expect(home).toContain(
    '"Same request, made on different days (one company name changed); the model may have changed. Em dashes added for dramatic effect."',
  );
  expect(read("apps/site/src/data/try-it.json")).toContain(
    "except Bill's employer",
  );
});

describe("the periods and limits pages state are the ones the code enforces", () => {
  /** A file's text with runs of whitespace as one space, since claims wrap. */
  const flat = (text: string) => text.replace(/\s+/g, " ");
  const authMigrations = () =>
    tracked(":(glob)apps/auth/migrations/*.sql")
      .map((file) => flat(read(file)))
      .join("\n");
  const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, five: 5 };
  const num = (s: string) =>
    WORDS[s.toLowerCase()] ??
    (/^\d[\d,]*$/.test(s) ? Number(s.replaceAll(",", "")) : NaN);
  /** The numbers `pattern` captures where it matches exactly once, so a
   * reworded claim or a changed shape fails instead of passing unread. */
  const once = (text: string, pattern: RegExp) => {
    const found = [...text.matchAll(new RegExp(pattern, "g"))];
    if (found.length !== 1)
      throw new Error(`${pattern} matches ${found.length} times, not once`);
    return found[0]!.slice(1).map(num);
  };
  /** One value when every source agrees, else NaN, which no claim equals. */
  const same = (...values: number[]) =>
    values.every((v) => v === values[0]) ? values[0]! : NaN;
  /** The smallest and largest n that `ok` accepts, for a bound accepting
   * every n between; probing stops at 2^20. */
  const range = (ok: (n: number) => boolean) => {
    const cap = 1 << 20;
    let min = 0;
    while (!ok(min)) if (++min > cap) return [NaN, NaN];
    if (ok(cap)) return [min, Infinity];
    let [lo, hi] = [min, cap];
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (ok(mid)) lo = mid;
      else hi = mid;
    }
    return [min, lo];
  };
  const chars = (schema: z.ZodType) => (n: number) =>
    schema.safeParse("a".repeat(n)).success;
  const longest = (schema: z.ZodType) => range(chars(schema))[1]!;
  /** The scoreboard's day windows, measured: [the latest, the one before]. */
  const scoreWindows = () => {
    const now = new Date();
    const board = (days: number) =>
      scoreboard(
        Array.from({ length: SCOREBOARD_DAYS_AT }, () => ({
          mode: "draft" as const,
          change: 0.5,
          untouched: false,
          at: new Date(now.getTime() - days * 86_400_000),
        })),
        now,
      )[0]!;
    let latest = 0;
    while (latest < 400 && board(latest + 0.5).latest) latest++;
    let earlier = latest;
    while (earlier < 800 && board(earlier + 0.5).earlier) earlier++;
    return [latest, earlier - latest];
  };

  /** Each claim: the page, the words that state it (numbers captured), and
   * the same numbers read from what enforces it. */
  const CLAIMS: Record<
    string,
    { page: string; says: RegExp; code: () => number[] }
  > = {
    "verification links expire after one hour": {
      page: "apps/site/src/pages/privacy.astro",
      says: /Verification links expire after (\w+) hours?;/,
      code: () =>
        once(
          flat(read("apps/auth/src/provider.ts")),
          /\bemailVerification: \{[^{}]*?\bexpiresIn: (\d+),/,
        ).map((seconds) => seconds / 3600),
    },
    "verification records are cleaned up one day after expiry": {
      page: "apps/site/src/pages/privacy.astro",
      says: /eligible for cleanup (\w+) days? after expiry/,
      code: () =>
        once(
          authMigrations(),
          /DELETE FROM milton_auth\.verification WHERE id IN \(SELECT id FROM milton_auth\.verification WHERE "expiresAt"<now\(\)-interval '(\d+) days?'/,
        ),
    },
    "mail delivery stops 15 minutes after acceptance": {
      page: "apps/site/src/pages/privacy.astro",
      says: /the earlier of the link’s expiry and (\d+) minutes after acceptance/,
      code: () => {
        const sql = authMigrations();
        return [
          same(
            ...once(
              sql,
              /least\(t\+interval '(\d+) minutes',coalesce\(p_proof_expiry,t\+interval '(\d+) minutes'\)\)/,
            ),
            ...once(
              sql,
              /CHECK \(expires_at<=created_at\+interval '(\d+) minutes'\)/,
            ),
          ),
        ];
      },
    },
    "mail receipts can be removed 24 hours after acceptance": {
      page: "apps/site/src/pages/privacy.astro",
      says: /eligible for removal (\d+) hours after acceptance/,
      code: () =>
        once(
          authMigrations(),
          /DELETE FROM milton_guard\.mail_job WHERE id IN \(SELECT id FROM milton_guard\.mail_job WHERE state<>'pending' AND created_at<t-interval '(\d+) hours'/,
        ),
    },
    "a failed renewal keeps access 3 days": {
      page: "apps/site/src/pages/terms.astro",
      says: /continue for (\d+) days after the renewal date/,
      code: () =>
        once(
          flat(read("server/src/store/trials.ts")),
          /current_period_start \+ interval '(\d+) days'/,
        ),
    },
    "setup's mail search: the last 90 days, about 30 messages": {
      page: "apps/site/src/pages/setup.astro",
      says: /emails you sent in the last (\d+) days\. It reads at most about (\d+),/,
      code: () =>
        once(
          setupScript,
          /sent mail from the last (\d+) days, read at most about (\d+) messages/,
        ),
    },
    "the scoreboard's last 30 days and the 30 before": {
      page: "server/src/memo-views.tsx",
      says: /, last (\d+) days: \$\{[^`]*?\(the (\d+) days before: /,
      code: scoreWindows,
    },
    "a request body of 256 KiB": {
      page: "apps/site/src/pages/tools.astro",
      says: /A request body of (\d+) KiB;/,
      code: () => [MAX_REQUEST_BYTES / 1024],
    },
    "a final or first draft of 256 KiB": {
      page: "apps/site/src/pages/tools.astro",
      says: /a final or first draft of (\d+) KiB\./,
      code: () => [
        same(
          longest(memoInput.shape.final),
          longest(memoInput.shape.first_draft),
        ) / 1024,
      ],
    },
    "a summary of 200 characters": {
      page: "apps/site/src/pages/tools.astro",
      says: /A summary of (\d+) characters;/,
      code: () => [longest(memoContextInput.shape.summary)],
    },
    "an audience or purpose of 100": {
      page: "apps/site/src/pages/tools.astro",
      says: /an audience or purpose of (\d+);/,
      code: () => [
        same(
          longest(memoContextInput.shape.audience),
          longest(memoContextInput.shape.purpose),
          longest(intentInput.shape.audience),
          longest(intentInput.shape.purpose),
        ),
      ],
    },
    "a kind label of 60": {
      page: "apps/site/src/pages/tools.astro",
      says: /a kind label of (\d+);/,
      code: () => [longest(memoInput.shape.new_kind)],
    },
    "a request of 600 characters and 12 lines (tools)": {
      page: "apps/site/src/pages/tools.astro",
      says: /a request of (\d+) characters and (\d+) lines\./,
      code: () => [MAX_REQUEST_CHARS, MAX_REQUEST_LINES],
    },
    "a request over 600 characters or 12 lines is refused (privacy)": {
      page: "apps/site/src/pages/privacy.astro",
      says: /over (\d+) characters or (\d+) lines/,
      code: () => [MAX_REQUEST_CHARS, MAX_REQUEST_LINES],
    },
    // About 4 UTF-8 bytes a token, as EXAMPLE_BUDGET's comment counts.
    "examples fit about 8,000 tokens": {
      page: "apps/site/src/pages/tools.astro",
      says: /examples fit about ([\d,]+) tokens/,
      code: () => [Math.round(EXAMPLE_BUDGET / 4 / 1000) * 1000],
    },
    "at most three steered drafts (tools)": {
      page: "apps/site/src/pages/tools.astro",
      says: /at most (\w+) AI drafts the person steered/,
      code: () => [MAX_STEERED],
    },
    "at most three steered drafts (research)": {
      page: "apps/site/src/pages/research.astro",
      says: /at most (\w+) drafts you steered/,
      code: () => [MAX_STEERED],
    },
    "up to three changes quoted per example": {
      page: "apps/site/src/pages/privacy.astro",
      says: /quote up to (\w+) of those changes/,
      code: () => [SERVED_PER_EXAMPLE],
    },
    "a request_id of 1 to 64 characters": {
      page: "apps/site/src/pages/tools.astro",
      says: /\(any new id, (\d+) to (\d+) letters/,
      code: () => range((n) => REQUEST_ID.test("a".repeat(n))),
    },
    "forget_memos takes 1 to 100 ids": {
      page: "apps/site/src/pages/tools.astro",
      says: /forget_memos<\/code>: (\d+) to (\d+) memo ids/,
      code: () =>
        range(
          (n) =>
            saveMemoInput.shape.forget_memos.safeParse(
              Array.from({ length: n }, (_, i) => `m${i}`),
            ).success,
        ),
    },
    "list_transcripts takes a limit of 1 to 50": {
      page: "apps/site/src/pages/tools.astro",
      says: /<code>limit<\/code> \((\d+) to (\d+) recordings\)/,
      code: () =>
        range((n) => listTranscriptsInput.shape.limit.safeParse(n).success),
    },
    "search_transcripts takes a limit of 1 to 20": {
      page: "apps/site/src/pages/tools.astro",
      says: /<code>limit<\/code> \((\d+) to (\d+) passages\)/,
      code: () =>
        range((n) => searchTranscriptsInput.shape.limit.safeParse(n).success),
    },
    "get_transcript pages of 4,096 to 40,960 bytes": {
      page: "apps/site/src/pages/tools.astro",
      says: /a page of ([\d,]+) to ([\d,]+) bytes/,
      code: () =>
        range((n) => getTranscriptInput.shape.max_bytes.safeParse(n).success),
    },
    "a transcript tool's result of 40 KiB": {
      page: "apps/site/src/pages/tools.astro",
      says: /A transcript tool’s result of (\d+) KiB/,
      code: () => [TRANSCRIPT_RESULT_BYTES / 1024],
    },
    "failed call audio is kept 7 days for a Retry": {
      page: "apps/site/src/pages/privacy.astro",
      says: /is kept (\d+) days after the failure/,
      code: () => [FAILED_AUDIO_DAYS],
    },
    "paused call audio is deleted after 60 days": {
      page: "apps/site/src/pages/privacy.astro",
      says: /is deleted (\d+) days after it began waiting/,
      code: () => [PAUSED_AUDIO_DAYS],
    },
    "the 30 days audio choice": {
      page: "apps/site/src/pages/privacy.astro",
      says: /audio: Keep, (\d+) days, or Delete after transcription\. .*? and under (\d+) days no sooner/,
      code: () => {
        const days = once(
          flat(read("server/src/voice/store.ts")),
          /const THIRTY_DAYS_DUE = sql`r\.audio_retention='30d' AND r\.finalized_at<now\(\)-interval '(\d+) days'/,
        )[0]!;
        return [days, days];
      },
    },
    "a connection key's name of 1 to 60 characters": {
      page: "server/src/auth-keys.tsx",
      says: /Name the key in (\d+) to (\d+) characters/,
      code: () => range((n) => keyName("a".repeat(n)) !== undefined),
    },
  };

  test.each(Object.entries(CLAIMS))("%s", (_, { page, says, code }) => {
    // A failure here means the page and the code disagree, or one was
    // reworded: make them agree, then update this claim's pattern.
    expect(once(flat(read(page)), says)).toEqual(code());
  });

  test("the app's and sign-in service's cookies are each limited to its own hostname", () => {
    expect(flat(read("apps/site/src/pages/privacy.astro"))).toContain(
      "The app and sign-in service use separate cookies, each limited to its own hostname",
    );
    // __Host- cookies carry no Domain, so browsers keep them to one host.
    const app = { appOrigin: "https://app.meetmilton.com" } as RuntimeConfig;
    expect(cookieName(app, "session")).toStartWith("__Host-");
    expect(cookieName(app, "login")).toStartWith("__Host-");
    once(
      flat(read("server/src/auth.tsx")),
      /const csrfName = secure \? "__Host-milton-csrf" : "milton-csrf";/,
    );
    // The sign-in service's cookies get no Domain either.
    const provider = flat(read("apps/auth/src/provider.ts"));
    once(provider, /crossSubDomainCookies: \{ enabled: false \}/);
    const [attributes] = provider.match(
      /defaultCookieAttributes: \{[^{}]*\}/g,
    ) ?? [""];
    expect(attributes).toMatch(/httpOnly: true/);
    expect(attributes).not.toMatch(/domain/i);
    for (const file of tracked(
      ":(glob)apps/auth/src/*.ts",
      ":(glob)apps/auth/src/*.tsx",
      ":(glob)server/src/*.ts",
      ":(glob)server/src/*.tsx",
    ))
      expect(`${file}: ${/;\s*Domain=/i.test(read(file))}`).toBe(
        `${file}: false`,
      );
  });
});

test("site pages take Milton's MCP server URL from connect.ts", () => {
  // One home for connection facts (docs/site.md), so pages can't drift apart.
  // Scans everything the site builds from: the site and the theme it imports.
  const hits = tracked("apps/site", "packages/theme")
    .filter((file) => file !== "apps/site/src/data/connect.ts")
    .filter((file) => /mcp\.meetmilton\.com/i.test(read(file)));
  expect(hits).toEqual([]);
});

test("every AI the site lists has a setup section, and /agents.md gives each setup command", () => {
  // A listed AI with no section is a dead link; a command /setup shows that
  // /agents.md lacks leaves an AI that follows it without that client.
  const setup = read("apps/site/src/pages/setup.astro");
  const home = read("apps/site/src/pages/index.astro");
  const lists = [
    /<nav class="clients"[^>]*>([\s\S]*?)<\/nav>/.exec(setup)?.[1] ?? "",
    /const guides = \[([\s\S]*?)\];/.exec(home)?.[1] ?? "",
  ];
  expect(lists.map((list) => list.includes("#codex"))).toEqual([true, true]);
  const listed = lists.flatMap((list) =>
    [...list.matchAll(/#([\w-]+)/g)].map((m) => m[1]),
  );
  const sections = new Set(
    [...setup.matchAll(/<section id="([\w-]+)"/g)].map((m) => m[1]),
  );
  expect(listed.filter((anchor) => !sections.has(anchor))).toEqual([]);

  const imported = /import \{([^}]*)\} from "\.\.\/data\/connect";/.exec(
    setup,
  )?.[1];
  const commands = (imported ?? "").match(/\b\w+_COMMAND\b/g) ?? [];
  expect(commands.length).toBeGreaterThan(2);
  const agents = read("apps/site/src/pages/agents.md.ts");
  expect(commands.filter((name) => !agents.includes(`\${${name}}`))).toEqual(
    [],
  );
});

test("robots.txt points at www's sitemap, and sitemap.xml lists every indexable page and no noindex page", async () => {
  const robots = read("apps/site/src/pages/robots.txt.ts");
  expect(robots).toContain("User-agent: *");
  expect(robots).toContain("Allow: /");
  expect(robots).toContain("Sitemap: https://www.meetmilton.com/sitemap.xml");

  const expected = tracked(":(glob)apps/site/src/pages/*.astro")
    .filter((file) => !/\bnoindex\b/.test(read(file)))
    .map((file) => {
      const slug = file
        .replace(/^apps\/site\/src\/pages\//, "")
        .replace(/\.astro$/, "");
      return slug === "index"
        ? "https://www.meetmilton.com/"
        : `https://www.meetmilton.com/${slug}`;
    })
    .sort();

  const { GET } = await import("../../apps/site/src/pages/sitemap.xml.ts");
  const res = await GET({
    site: new URL("https://www.meetmilton.com"),
  } as never);
  const xml = await res.text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((m) => m[1]!)
    .sort();
  expect(locs).toEqual(expected);
  expect(locs).not.toContain("https://www.meetmilton.com/404");
  expect(locs).not.toContain("https://www.meetmilton.com/demo");
  expect(locs).not.toContain("https://www.meetmilton.com/lab");

  const vercel = JSON.parse(read("apps/site/vercel.json")) as {
    trailingSlash?: boolean;
    headers: { source: string; headers: { key: string; value: string }[] }[];
  };
  expect(vercel.trailingSlash).toBe(false);
  const globalHeaders = vercel.headers.find(
    (entry) => entry.source === "/(.*)",
  )?.headers;
  const csp = globalHeaders?.find(
    (h) => h.key === "Content-Security-Policy",
  )?.value;
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("'wasm-unsafe-eval'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(
    globalHeaders?.find((h) => h.key === "Permissions-Policy")?.value,
  ).toBe("camera=(), microphone=(), geolocation=()");
  const headerOf = (source: string) =>
    vercel.headers
      .find((entry) => entry.source === source)
      ?.headers.find((h) => h.key === "Content-Type")?.value;
  expect(headerOf("/robots.txt")).toBe("text/plain; charset=utf-8");
  expect(headerOf("/sitemap.xml")).toBe("application/xml; charset=utf-8");
});

test("server.json matches the MCP Registry contract and Milton's shared facts", () => {
  const manifest = JSON.parse(read("server.json")) as {
    $schema: string;
    name: string;
    title: string;
    description: string;
    version: string;
    websiteUrl: string;
    repository?: { url: string; source: string };
    icons?: { src: string; mimeType?: string; sizes?: string[] }[];
    remotes: { type: string; url: string }[];
  };
  expect(manifest.$schema).toBe(
    "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  );
  expect(manifest.name).toBe("com.meetmilton/milton");
  expect(manifest.title).toBe("Milton");
  expect(manifest.description.length).toBeGreaterThanOrEqual(1);
  expect(manifest.description.length).toBeLessThanOrEqual(100);
  expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(manifest.websiteUrl).toBe("https://www.meetmilton.com");
  expect(manifest.repository).toEqual({
    url: "https://github.com/zoneofdanger/milton",
    source: "github",
  });
  expect(manifest.remotes).toEqual([{ type: "streamable-http", url: MCP_URL }]);
  expect(manifest.icons?.length).toBeGreaterThan(0);
  for (const icon of manifest.icons ?? []) {
    expect(icon.src.startsWith("https://www.meetmilton.com/")).toBe(true);
    const asset = icon.src.replace("https://www.meetmilton.com/", "");
    expect(
      tracked("apps/site/public", "packages/theme/public").some((file) =>
        file.endsWith(`/${asset}`),
      ),
    ).toBe(true);
  }
});
