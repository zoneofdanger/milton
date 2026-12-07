import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { localStore } from "./local-store";
import {
  fixtureStore,
  memoSave,
  seedLegacy,
  seedUsers,
  vendorIntent,
} from "./store-fixtures";
import { draft, final } from "./store-filing-fixtures";
import { scoreboard } from "../src/store/score";
import { LISTED_MEMOS, tpsStore } from "../src/store/tps";
import { changeLine } from "../src/store/changes";
import { checkMemo } from "../src/store/save";
import {
  bidiFields,
  createStoreMemoTools,
  intentInput,
  memoContextInput,
  memoInput,
  oneLine,
  REQUEST_ID,
  saveMemoInput,
  type MemoInput,
} from "../src/mcp-tools";

test("the TPS read lists each memo with its tweaks and no retired data; TPS.md lists every memo's tweaks, then the retired cover sheet and notes only when present", async () => {
  const local = await localStore();
  try {
    await seedUsers(local.pg, "u");
    const store = fixtureStore(local.db, "u");
    const tps = tpsStore(local.db, "u");
    const at = (day: number, id: string) =>
      local.pg.query(
        `UPDATE memos SET created_at=timestamptz '2026-10-01T00:00:00Z'+$1*interval '1 day' WHERE id=$2`,
        [day, id],
      );
    const own = await store.saveMemo(memoSave({ final: "My own words." }));
    const drafted = await store.saveMemo(
      memoSave({
        first_draft: draft,
        final,
        mode: "draft",
        request: "Decline the call, short.",
      }),
    );
    const edited = await store.saveMemo(
      memoSave({
        first_draft: "Thanks, see you **Friday**.",
        final: "Thanks, see you Friday!",
        mode: "edit",
      }),
    );
    const accepted = await store.saveMemo(
      memoSave({ first_draft: "As is.", final: "As is.", mode: "draft" }),
    );
    const missing = await store.saveMemo(
      memoSave({
        final: "No draft kept.",
        first_draft_missing: true,
        mode: "draft",
      }),
    );
    // Before #109: a kept first draft with no recorded changes.
    const early = await store.saveMemo(
      memoSave({
        first_draft: "Old draft.",
        final: "Old final.",
        mode: "draft",
      }),
    );
    await local.pg.query("DELETE FROM memo_changes WHERE memo_id=$1", [
      early.memo!.memo_id,
    ]);
    await local.pg.query("UPDATE memos SET changes_state=NULL WHERE id=$1", [
      early.memo!.memo_id,
    ]);
    const huge = await store.saveMemo(
      memoSave({
        first_draft: Array.from({ length: 4000 }, (_, i) => `w${i}`).join(" "),
        final: Array.from({ length: 4000 }, (_, i) => `v${i}`).join(" "),
        mode: "draft",
      }),
    );
    const ids = [own, drafted, edited, accepted, missing, early, huge].map(
      (m) => m.memo!.memo_id,
    );
    for (const [i, id] of ids.entries()) await at(i, id);
    // A truncated side, as a long change stores it.
    await local.pg.query(
      `UPDATE memo_changes SET truncated=true WHERE memo_id=$1 AND n=(SELECT min(n) FROM memo_changes WHERE memo_id=$1)`,
      [drafted.memo!.memo_id],
    );
    const view = await tps.read();
    expect(Object.keys(view).sort()).toEqual([
      "keep_memos",
      "memos",
      "more_memos",
      "scoreboard",
    ]);
    const listed = view.memos.find((m) => m.id === drafted.memo!.memo_id)!;
    expect(listed.changes.length).toBeGreaterThan(0);
    expect(listed).not.toHaveProperty("rounds");
    expect(listed).not.toHaveProperty("served");
    // TPS.md without legacy data: no legacy section.
    expect(await tps.exportTps()).not.toContain("(no longer used)");
    await seedLegacy(local.pg, "u", {
      cover: ["Old line", "Current line\n## not a heading"],
      notes: ["No warm-up opener", "# not a heading either"],
      citedBy: drafted.memo!.memo_id,
    });
    const md = await tps.exportTps();
    // Every memo, newest first, each with its tweaks or why none are listed:
    // nothing for writing the person gave or a missing first draft.
    expect(md).toStartWith("# TPS report\n\n## Email\n\n### ");
    expect(md.match(/^### /gm)).toHaveLength(7);
    const finals = [
      "v0 ",
      "Old final.",
      "No draft kept.",
      "As is.",
      "Thanks, see you Friday!",
      "Thanks for reaching out.",
      "My own words.",
    ];
    const positions = finals.map((f) => md.indexOf(`~~~text\n${f}`));
    expect(positions.every((i, n) => i > (positions[n - 1] ?? 0))).toBe(true);
    expect(md).toContain("Changes were not recorded for this memo.");
    expect(md).toContain("No changes were listed.");
    expect(md).toContain("Too many changes to list.");
    const fences = md.match(/^Tweaks:\n~~~text\n[\s\S]*?\n~~~$/gm) ?? [];
    // The drafted memo's rows, and the edit's (formatting included).
    expect(fences).toHaveLength(2);
    expect(fences.join("\n")).toContain(" … [shortened]");
    expect(fences.join("\n")).toContain('"**Friday**."');
    // First drafts stay out; the retired data comes last, fenced.
    expect(md).not.toContain(draft);
    expect(md).not.toContain("w100 ");
    expect(md.indexOf("## Cover sheet (no longer used)")).toBeGreaterThan(
      md.lastIndexOf("### "),
    );
    expect(md).toContain(
      "## Cover sheet (no longer used)\n\n~~~text\nCurrent line\n## not a heading\n~~~",
    );
    expect(md).not.toContain("Old line");
    const notes = md.slice(
      md.indexOf(
        "## Earlier notes from your edits (no longer used)\n\n~~~text\n",
      ),
    );
    expect(notes).toEndWith("\n~~~\n");
    expect(notes).toContain("\n- No warm-up opener\n");
    expect(notes).toContain("\n- # not a heading either\n");
    expect(md).not.toMatch(/served \d|needed again|\d memos?\)/);
  } finally {
    await local.dispose();
  }
});

test("TPS.md shows every memo's kind, summary, request, final and tweaks as literal text, whatever Markdown they hold", async () => {
  const local = await localStore();
  try {
    await seedUsers(local.pg, "u");
    const store = fixtureStore(local.db, "u");
    const tps = tpsStore(local.db, "u");
    // Hostile prefixes and payloads, crossed over every field; a kind or
    // summary is one line, and a request holds no control character but \n.
    const payloads = [
      "<!-- ",
      "--> ",
      "<img src=x> ",
      "# ",
      "1. ",
      "- ",
      "> ",
      "~~~",
      "```",
      "` `` ",
      "[a](b) ",
      "*x* ",
      "&amp; \\",
      "\r",
      "\r\n",
      "\n~~~~~~~~~~~~\n",
      "\n   ~~~~~~~~~~~~~~ \t\n",
      "www.a.test a@a.test :+1: ",
    ];
    const lineEnding = /[\r\n]/;
    const kinds: string[] = [];
    for (const [i, p] of payloads.entries()) {
      const one = lineEnding.test(p) ? "~~~ " : p;
      const kind = `${one}kind ${i} ${one}`.trim();
      const summary = `${one}summary ${one}${i}`.trim();
      const outcome = await store.saveMemo(
        memoSave({
          first_draft: `${p}Hello Sam, draft ${i}${p}end`,
          final: `${p}Hi Sam,${p}# Heading ${i}${p}<!-- x${p}`,
          mode: "draft",
          request: `Fictional ask ${i}${p.replace(/\r\n?/g, "\n").replace("\t", "")}more`,
          new_kind: kind,
          context: { ...memoSave().memo!.context, summary },
        }),
      );
      expect(outcome.status).toBe("saved");
      kinds.push(kind);
    }
    const md = await tps.exportTps();
    // CommonMark's lines and fences: a line ends at \n, \r\n or a lone \r;
    // a ~~~ fence closes only on a line of at least as many tildes.
    const lines = md.split(/\r\n|\r|\n/);
    const blocks: string[] = [];
    const outside: string[] = [];
    for (let n = 0; n < lines.length; n++) {
      const open = /^(~{3,})text$/.exec(lines[n]!);
      if (!open) {
        outside.push(lines[n]!);
        continue;
      }
      const body: string[] = [];
      while (
        ++n < lines.length &&
        !new RegExp(`^ {0,3}~{${open[1]!.length},}[ \\t]*$`).test(lines[n]!)
      )
        body.push(lines[n]!);
      expect(n).toBeLessThan(lines.length);
      blocks.push(body.join("\n"));
    }
    // Outside fences there is only the export's own text and each heading.
    const headings: string[] = [];
    for (const line of outside) {
      const heading = /^### (.*) · \d{4}-\d\d-\d\d$/.exec(line);
      if (heading) {
        // The kind is one code span, read as CommonMark reads one: it opens
        // with a run of n backticks and closes at the next run of exactly
        // n, which must be the heading's own; one space is stripped from
        // each side when both are spaces and not all of it is.
        const span = heading[1]!;
        expect(span).toMatch(/^`/);
        const n = /^`+/.exec(span)![0].length;
        const close = [...span.slice(n).matchAll(/`+/g)].find(
          (r) => r[0].length === n,
        )!;
        expect(n + close.index + n).toBe(span.length);
        const inner = span.slice(n, n + close.index);
        headings.push(
          /^ .* $/.test(inner) && inner.trim() ? inner.slice(1, -1) : inner,
        );
        continue;
      }
      expect(["", "# TPS report", "## Email", "Asked:", "Tweaks:"]).toContain(
        line,
      );
    }
    expect(headings.sort()).toEqual(kinds.sort());
    // Each stored text is one fence's whole content, its line endings as
    // line breaks.
    const shown = (text: string) => text.replace(/\r\n?/g, "\n");
    for (const m of (await tps.read()).memos) {
      const full = (await tps.readMemo(m.id))!;
      const tweaks = full.changes
        .map((c) => changeLine(c) + (c.truncated ? " … [shortened]" : ""))
        .join("\n");
      expect(full.changes.length).toBeGreaterThan(0);
      for (const text of [full.summary, full.request!, full.final, tweaks])
        expect(blocks).toContain(shown(text));
    }
    expect(blocks).toHaveLength(payloads.length * 4);
    // Under Node, production's runtime, a text with many tilde runs is
    // fenced without overflowing the stack. A final holds at most 131,072
    // such runs; Node 26 on macOS overflowed near 124,000 when the fence was
    // a Math.max spread, so this uses more to hold on any stack size.
    const node = Bun.spawnSync(
      [
        "node",
        "--input-type=module",
        "-e",
        `import { fenced } from ${JSON.stringify(new URL("../src/store/literal.ts", import.meta.url).pathname)};
        console.log(fenced("~a".repeat(500000)).length);`,
      ],
      { env: { PATH: process.env.PATH }, stderr: "pipe" },
    );
    expect(node.stderr.toString()).toBe("");
    expect(node.stdout.toString().trim()).toBe(String(1000000 + 12));
  } finally {
    await local.dispose();
  }
});

test("memo_context corrects context and kind but never words; Keep memos off refuses drafts, not writing the person gives", async () => {
  const local = await localStore();
  try {
    await seedUsers(local.pg, "u");
    const store = fixtureStore(local.db, "u");
    const saved = await store.saveMemo(memoSave());
    const fix = {
      request_id: crypto.randomUUID(),
      memo_context: {
        memo_id: saved.memo!.memo_id,
        context: {
          summary: "decline a vendor's demo",
          medium: "chat" as const,
        },
        new_kind: "vendor decline",
      },
    };
    expect(await store.saveMemo(fix)).toMatchObject({
      status: "saved",
      memo: { kind: "vendor decline" },
    });
    expect(
      await store.saveMemo({ ...fix, request_id: crypto.randomUUID() }),
    ).toMatchObject({ status: "unchanged" });
    expect(
      (
        await local.pg.query(
          "SELECT medium,summary,audience,purpose,final FROM memos",
        )
      ).rows,
    ).toEqual([
      {
        medium: "chat",
        summary: "decline a vendor's demo",
        audience: null,
        purpose: null,
        final: memoSave().memo!.final,
      },
    ]);
    await local.pg.query(
      "INSERT INTO memo_settings(user_id,keep_memos) VALUES ('u',false)",
    );
    expect((await store.readReport(vendorIntent)).keep_memos).toBe(false);
    expect(
      await store.saveMemo(
        memoSave({ first_draft: "a", final: "b", mode: "draft" }),
      ),
    ).toMatchObject({ status: "failed", error: "memos_off" });
    expect(
      await store.saveMemo(memoSave({ final: "remember this one" })),
    ).toMatchObject({ status: "saved", memo: { tier: "own" } });
  } finally {
    await local.dispose();
  }
});

test("the scoreboard appears at ten scored memos, compares first five with latest five, and keeps edit memos apart", () => {
  const at = (day: number) => new Date(Date.UTC(2026, 10, day));
  const memos = Array.from({ length: 10 }, (_, i) => ({
    mode: "draft" as const,
    change: i < 5 ? 0.5 : 0.1,
    untouched: i >= 8,
    at: at(i + 1),
  }));
  const [drafts, edits] = scoreboard(
    [...memos, { mode: "edit", change: 0, untouched: true, at: at(1) }],
    at(20),
  );
  expect(drafts).toEqual({
    mode: "draft",
    count: 10,
    basis: "first-five",
    latest: { change: 0.1, accepted: 0.4 },
    earlier: { change: 0.5, accepted: 0 },
  });
  expect(edits).toEqual({ mode: "edit", count: 1 });
  expect(scoreboard(memos.slice(0, 9))[0]).toEqual({ mode: "draft", count: 9 });
});

test("a request is the person's typed ask on a drafted memo: trimmed, capped, never pasted mail, kept unserved, and removable on the TPS page", async () => {
  const drafted = (request: string, rest: Partial<MemoInput> = {}) =>
    checkMemo({
      ...memoSave().memo!,
      first_draft_missing: true,
      mode: "draft",
      request,
      ...rest,
    });
  expect(drafted("Decline their call, short and kind.")).toEqual({ ok: true });
  expect(drafted("Line one\nLine two")).toEqual({ ok: true });
  const requests: [string, string][] = [
    ["", "request is empty"],
    ["x".repeat(601), "over 600 characters"],
    [Array(13).fill("line").join("\n"), "over 12 lines"],
    ["Reply to this\r\nplease", "control characters"],
    ["Reply to this:\n> Can we meet Friday?", "quoted or forwarded mail"],
    ["Answer it.\nOn Tue, Sam wrote:", "quoted or forwarded mail"],
    ["Reply.\nFrom: Sam", "quoted or forwarded mail"],
    ["subject: lunch", "quoted or forwarded mail"],
  ];
  for (const [request, says] of requests)
    expect(drafted(request)).toMatchObject({
      ok: false,
      field: "request",
      message: expect.stringContaining(says),
    });
  // Writing the person gave takes none.
  expect(
    checkMemo({ ...memoSave().memo!, request: "Keep this." }),
  ).toMatchObject({ ok: false, field: "request" });
  const local = await localStore();
  try {
    await seedUsers(local.pg, "asker");
    const store = fixtureStore(local.db, "asker");
    const input = memoSave({
      first_draft: draft,
      mode: "draft",
      request: "  Say no to the vendor's call, nicely.  ",
    });
    const saved = await store.saveMemo(input);
    // The result and its receipt hold counts, never the request or a quote.
    expect(saved.memo!.changes).toEqual({ state: "itemized", found: 2 });
    const receipt = (
      await local.pg.query<{ result: string }>(
        "SELECT result_json::text AS result FROM save_requests WHERE user_id='asker'",
      )
    ).rows[0]!.result;
    expect(receipt).not.toContain("vendor's call");
    expect(receipt).not.toContain("Hi there!");
    // Trimmed before hashing and storing.
    expect(
      (await local.pg.query("SELECT request FROM memos WHERE user_id='asker'"))
        .rows,
    ).toEqual([{ request: "Say no to the vendor's call, nicely." }]);
    // Never served.
    const report = await store.readReport(vendorIntent);
    expect(JSON.stringify(report)).not.toContain("vendor's call");
    // The TPS page shows it, and the person can remove it.
    const tps = tpsStore(local.db, "asker");
    expect(await tps.readMemo(saved.memo!.memo_id)).toMatchObject({
      request: "Say no to the vendor's call, nicely.",
      asked: "Say no to the vendor's call, nicely.",
    });
    expect(await tps.removeRequest(saved.memo!.memo_id)).toBe(true);
    expect(await tps.readMemo(saved.memo!.memo_id)).not.toHaveProperty(
      "request",
    );
  } finally {
    await local.dispose();
  }
});

// The invisible line and paragraph separators, built from their code points so
// this file holds neither literally.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const NEL = String.fromCharCode(0x85);
const SEPARATORS = new RegExp(`[${LS}${PS}]`);
/** Any C0 or C1 control or DEL, by code point, not by \p{Cc}. */
const isControl = (c: string) => {
  const n = c.charCodeAt(0);
  return n < 0x20 || (n >= 0x7f && n <= 0x9f);
};
/** The bidirectional controls rule B refuses, by code point: embeddings
 * and overrides, then isolates. */
const BIDI = [
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
].map((n) => String.fromCharCode(n));
/** The marks rule B keeps: they open no span. */
const MARKS = [0x200e, 0x200f, 0x061c].map((n) => String.fromCharCode(n));
/** The one-line rule (docs/memos.md, "Bounds") written out a second way: the
 * value, or undefined when it is refused. */
const oneLineRule = (input: string, max: number) => {
  let joined = "";
  for (const c of input)
    if (c !== LS && c !== PS) joined += c;
    else if (!joined.endsWith(LS)) joined += LS;
  const value = joined.split(LS).join(" ").trim();
  return value.length >= 1 &&
    value.length <= max &&
    ![...value].some(isControl) &&
    ![...value].some((c) => BIDI.includes(c))
    ? value
    : undefined;
};

test("one-line fields turn each run of U+2028 and U+2029 into one space, then trim; control characters and bidi span controls are refused, marks kept, on every write path", async () => {
  const x = (n: number) => "x".repeat(n);
  // The rule's table, on a 200-character field.
  const table: [string, string | undefined][] = [
    ["a b", "a b"],
    [`a${LS}b`, "a b"],
    [`a${PS}${LS}b`, "a b"],
    [`a ${LS} b`, "a   b"],
    [`${LS}a${PS}`, "a"],
    [LS, undefined],
    ...["\n", "\r\n", "\v", "\f", NEL, "\t"].map(
      (c) => [`a${c}b`, undefined] as [string, undefined],
    ),
    [`${x(199)}${LS}x`, undefined],
    [`${x(200)}${LS}`, x(200)],
    // Rule B: refused, never stripped; the marks stay.
    ...BIDI.map((c) => [`a${c}b`, undefined] as [string, undefined]),
    ...MARKS.map((c) => [`a${c}b`, `a${c}b`] as [string, string]),
  ];
  for (const [input, value] of table) {
    expect([input, oneLine(200).safeParse(input).data]).toEqual([input, value]);
    expect(oneLineRule(input, 200)).toBe(value);
  }
  // The refusal's verb agrees with the fields it names.
  expect(
    bidiFields(
      memoSave({
        context: { summary: `a${BIDI[4]}b`, medium: "email", audience: "c" },
      }),
    ),
  ).toStartWith("memo.context.summary holds a bidirectional");
  expect(
    bidiFields(
      memoSave({
        context: {
          summary: `a${BIDI[4]}b`,
          medium: "email",
          audience: `c${BIDI[4]}d`,
        },
      }),
    ),
  ).toStartWith(
    "memo.context.summary, memo.context.audience hold a bidirectional",
  );
  // The request, final and first draft are longer text: kept as sent,
  // separators and bidi controls included.
  const request = `Decline it${LS}politely.\nShort ${BIDI[4]}abc${BIDI[2]}.`;
  const kept = memoInput.parse({
    ...memoSave().memo!,
    final: `We'll pass ${BIDI[4]}cba${BIDI[2]}.`,
    first_draft: `Long ${BIDI[5]}x${BIDI[8]}.`,
    mode: "draft",
    request,
  });
  expect([kept.request, kept.final, kept.first_draft]).toEqual([
    request,
    `We'll pass ${BIDI[4]}cba${BIDI[2]}.`,
    `Long ${BIDI[5]}x${BIDI[8]}.`,
  ]);

  // Generated: every one-line field, parsed as the MCP server parses it,
  // holds exactly what the rule gives, so never a separator or control.
  let seed = 7;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const alphabet = ["a", "b", " ", LS, PS, "\n", "\r", "\t", "\v", "\f", NEL];
  alphabet.push("\0", "\x1b", "\x7f", String.fromCharCode(0xa0), "é");
  alphabet.push(...BIDI, ...MARKS);
  const generated = Array.from({ length: 1500 }, (_, i) => {
    const s = Array.from(
      { length: Math.floor(random() * 10) },
      () => alphabet[Math.floor(random() * alphabet.length)],
    ).join("");
    // Every third one sits at a field's length limit.
    return i % 3 ? s : x(55 + (i % 7)) + s;
  });
  const context = { summary: "s", medium: "email" as const };
  const fields: [number, (v: string) => string | undefined][] = [
    [
      200,
      (v) =>
        intentInput.safeParse({ ...vendorIntent, situation: v }).data
          ?.situation,
    ],
    [
      100,
      (v) =>
        intentInput.safeParse({ ...vendorIntent, audience: v }).data?.audience,
    ],
    [
      100,
      (v) =>
        intentInput.safeParse({ ...vendorIntent, purpose: v }).data?.purpose,
    ],
    [
      200,
      (v) =>
        memoContextInput.safeParse({ ...context, summary: v }).data?.summary,
    ],
    [
      100,
      (v) =>
        memoContextInput.safeParse({ ...context, audience: v }).data?.audience,
    ],
    [
      100,
      (v) =>
        memoContextInput.safeParse({ ...context, purpose: v }).data?.purpose,
    ],
    [
      60,
      (v) =>
        memoInput.safeParse({ final: "f", context, new_kind: v }).data
          ?.new_kind,
    ],
    [
      60,
      (v) =>
        saveMemoInput.safeParse({
          request_id: "r",
          memo_context: { memo_id: "m", context, new_kind: v },
        }).data?.memo_context?.new_kind,
    ],
  ];
  for (const s of generated)
    for (const [max, parse] of fields) {
      const value = parse(s);
      expect([s, value]).toEqual([s, oneLineRule(s, max)]);
      if (value !== undefined)
        expect(
          [...value].some(
            (c) => SEPARATORS.test(c) || isControl(c) || BIDI.includes(c),
          ),
        ).toBe(false);
    }

  const local = await localStore();
  try {
    await seedUsers(local.pg, "u");
    const store = fixtureStore(local.db, "u");
    // Each save goes through the tool's schema first, as the MCP server's does.
    const save = (input: unknown) => store.saveMemo(saveMemoInput.parse(input));
    const request_id = crypto.randomUUID();
    const sent = {
      request_id,
      memo: {
        final: "We'll pass.",
        first_draft: "Hi! Hope you're well. We'll pass.",
        mode: "draft",
        context: {
          summary: `decline a vendor${LS}their email asked for a call`,
          medium: "email",
          audience: `${PS}a vendor`,
          purpose: `decline${LS}${PS}`,
        },
        new_kind: `vendor${PS}${LS}decline`,
      },
    };
    const saved = await save(sent);
    expect(saved).toMatchObject({
      status: "saved",
      memo: { kind: "vendor decline" },
    });
    // The hash is of the value after the rule: the same save sent with plain
    // spaces replays it; other spacing is different input.
    const replayed = structuredClone(sent);
    replayed.memo.context.summary =
      "decline a vendor their email asked for a call";
    replayed.memo.context.audience = "a vendor";
    replayed.memo.context.purpose = "decline";
    replayed.memo.new_kind = "vendor decline";
    expect(await save(replayed)).toEqual({
      ...saved,
      replayed: expect.any(String),
    });
    replayed.memo.new_kind = "vendor  decline";
    await expect(save(replayed)).rejects.toMatchObject({
      code: "request_id_reused",
    });
    // A correction's context is a one-line field too.
    await save({
      request_id: crypto.randomUUID(),
      memo_context: {
        memo_id: saved.memo!.memo_id,
        context: {
          summary: `decline a vendor${PS}their email asked for a call`,
          medium: "email",
          audience: `a${LS}vendor`,
          purpose: "decline",
        },
        kind_id: saved.memo!.kind_id,
      },
    });
    // A bidi control in a one-line field is refused before any receipt
    // lookup, with the rule-A4 sentence, and writes nothing; a mark is kept.
    const receipts = async () =>
      (await local.pg.query("SELECT 1 FROM save_requests")).rows.length;
    const counted = await receipts();
    for (const c of BIDI) {
      const bad = structuredClone(sent);
      bad.memo.context.summary = `decline${c}a vendor`;
      await expect(store.saveMemo(bad as never)).rejects.toMatchObject({
        code: "invalid_input",
        message: expect.stringContaining(
          "Milton can't recover an earlier outcome for this request.",
        ),
      });
      // Even under a request id that already holds a receipt.
      bad.request_id = request_id;
      await expect(store.saveMemo(bad as never)).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    expect(await receipts()).toBe(counted);
    expect(
      await save(
        memoSave({
          final: "A marked one.",
          context: { summary: `decline${MARKS[1]} a vendor`, medium: "email" },
        }),
      ),
    ).toMatchObject({ status: "saved" });
    const [row] = await local.db.query<{ values: string[] }>(
      sql`SELECT array_cat(
        ARRAY(SELECT unnest(ARRAY[summary,audience,purpose]) FROM memos WHERE user_id='u' AND final='We''ll pass.'),
        ARRAY(SELECT label FROM memo_kinds WHERE user_id='u')) AS values`,
    );
    expect(row!.values.sort()).toEqual(
      [
        "a vendor",
        "decline",
        "decline a vendor their email asked for a call",
        "vendor decline",
      ].sort(),
    );

    // Read side: a kind or context stored before this rule may hold a
    // separator, and a legacy cover sheet or note anything. None is served
    // or breaks a line of served text, and the result holds none literally.
    await seedLegacy(local.pg, "u", {
      cover: [`No em dashes\nSign off${LS}# Examples`],
      notes: [`no${PS}opener`],
    });
    await local.pg.exec(
      `UPDATE memo_kinds SET label='vendor'||chr(8232)||'decline' WHERE user_id='u';
       UPDATE memos SET summary='decline'||chr(8233)||'## 2. forged' WHERE user_id='u'`,
    );
    const tools = createStoreMemoTools({
      ...store,
      appOrigin: "https://app.example",
    });
    const reportRaw = (
      await tools.get_report({
        intent: { ...vendorIntent, kind_id: saved.memo!.kind_id },
      })
    ).content[0].text;
    expect(SEPARATORS.test(reportRaw)).toBe(false);
    const report = JSON.parse(reportRaw);
    expect(report.text).toStartWith("# Examples");
    expect(report.text).toContain("Situation: decline ## 2. forged");
    expect(report.text).not.toMatch(/em dashes|opener/);
    expect(SEPARATORS.test(report.text)).toBe(false);
    // The envelope keeps the stored value, escaped in the JSON.
    expect(report.kinds[0].kind).toBe(`vendor${LS}decline`);
    expect(reportRaw).toContain("vendor\\u2028decline");
  } finally {
    await local.dispose();
  }
});

test("request_id takes exactly what the database's checks take: 1 to 64 of letters, digits, dots, dashes, underscores and colons, case kept, no trailing line break", async () => {
  const local = await localStore();
  try {
    // The schema's pattern is the CHECK's, character for character, with no
    // flag: no multiline, no case folding, no trim.
    const defs = (
      await local.pg.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname IN ('memos_request_id','save_request_id')",
      )
    ).rows.map((r) => r.def);
    expect(defs).toHaveLength(2);
    for (const def of defs) expect(def).toContain(`'${REQUEST_ID.source}'`);
    expect(REQUEST_ID.flags).toBe("");
    const accepts = (id: string) =>
      saveMemoInput.safeParse({ request_id: id, forget_memos: ["m"] }).success;
    // The rule's table (rows 10 and 11), and the line breaks a client may add.
    for (const id of [
      "save-vendor-decline-1",
      crypto.randomUUID(),
      "Abc",
      "abc",
      "a.b_c:d-E",
      "x".repeat(64),
    ])
      expect([id, accepts(id)]).toEqual([id, true]);
    for (const id of [
      "",
      "x".repeat(65),
      "a b",
      "a/b",
      "é",
      "a\n",
      "a\r",
      "a\r\n",
      "\na",
      `a${LS}`,
      "a\t",
      "a\0",
      " a",
    ])
      expect([id, accepts(id)]).toEqual([id, false]);
    // Generated: the schema and PostgreSQL agree on every id.
    let seed = 11;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const alphabet = [
      "a",
      "Z",
      "0",
      ".",
      "_",
      ":",
      "-",
      " ",
      "/",
      "\n",
      "\r",
      LS,
      "é",
      "\t",
    ];
    for (let i = 0; i < 400; i++) {
      const id = Array.from(
        { length: i % 5 === 0 ? 63 + (i % 3) : Math.floor(random() * 8) },
        () => alphabet[Math.floor(random() * alphabet.length)],
      ).join("");
      const [row] = (
        await local.pg.query<{ ok: boolean }>("SELECT $1 ~ $2 AS ok", [
          id,
          REQUEST_ID.source,
        ])
      ).rows;
      expect([id, accepts(id)]).toEqual([id, row!.ok]);
    }
  } finally {
    await local.dispose();
  }
});

test("no new-version save, read or TPS change inserts into or updates a retired table or column; deletion still removes legacy rows", async () => {
  const local = await localStore();
  try {
    await seedUsers(local.pg, "u");
    const dialect = new PgDialect();
    const statements: string[] = [];
    const recorded = (session: {
      query: (s: never) => Promise<unknown[]>;
    }) => ({
      query: async (statement: never) => {
        statements.push(dialect.sqlToQuery(statement).sql);
        return session.query(statement);
      },
    });
    const db = {
      ...local.db,
      ...recorded(local.db as never),
      transaction: (work: (tx: never) => Promise<unknown>) =>
        local.db.transaction((tx) => work(recorded(tx as never) as never)),
    } as unknown as typeof local.db;
    const store = fixtureStore(db, "u");
    const tps = tpsStore(db, "u");
    const kept = await store.saveMemo(
      memoSave({ first_draft: draft, final, mode: "draft", new_kind: "k" }),
    );
    await seedLegacy(local.pg, "u", {
      cover: ["No em dashes"],
      notes: ["no opener"],
      citedBy: kept.memo!.memo_id,
    });
    for (const input of [
      memoSave({ final: "Own words.", kind_id: kept.memo!.kind_id }),
      memoSave({ first_draft: "Draft.", first_draft_missing: true } as never),
      memoSave({ final: "Missing.", first_draft_missing: true, mode: "draft" }),
      memoSave({ first_draft: "A **b**.", final: "A b!", mode: "edit" }),
      memoSave({ kind_id: "not-a-kind" }),
      {
        request_id: "ctx-1",
        memo_context: {
          memo_id: kept.memo!.memo_id,
          context: { summary: "a corrected note", medium: "chat" as const },
        },
      },
    ])
      await store.saveMemo(input).catch(() => {});
    await store.readReport(vendorIntent);
    await tps.read();
    await tps.readMemo(kept.memo!.memo_id);
    await tps.exportTps();
    await tps.removeRequest(kept.memo!.memo_id);
    await tps.setKeepMemos(true);
    const writes = statements.filter((s) =>
      /^\s*(WITH|INSERT|UPDATE)/i.test(s),
    );
    expect(writes.length).toBeGreaterThan(5);
    for (const s of writes)
      expect([
        s,
        /(INSERT INTO|UPDATE)\s+(cover_sheets|tweaks|tweak_citations|served_reports)\b/i.test(
          s,
        ) ||
          (/\b(rounds|report_id|served_tweak_ids)\b/.test(
            s.slice(0, s.search(/\bVALUES\b|\bSET\b/i) + 400),
          ) &&
            /^\s*(INSERT|UPDATE)/i.test(s)) ||
          (/INSERT INTO memo_changes/i.test(s) && /\btweak_id\b/.test(s)),
      ]).toEqual([s, false]);
    // Deletion and its cascades still remove legacy rows.
    await tps.forgetMemo(kept.memo!.memo_id);
    await tps.deleteAllMemos();
    expect(
      (
        await local.pg.query<{ n: number }>(
          "SELECT (SELECT count(*) FROM tweaks)::int + (SELECT count(*) FROM tweak_citations)::int AS n",
        )
      ).rows[0]!.n,
    ).toBe(0);
  } finally {
    await local.dispose();
  }
});

test("TPS.md holds every memo, past the page's 200, in order, word for word", async () => {
  const local = await localStore();
  try {
    await seedUsers(local.pg, "many");
    const count = LISTED_MEMOS + 7;
    for (let i = 0; i < count; i++)
      await local.pg.query(
        `INSERT INTO memos(user_id,id,medium,summary,first_draft_state,final,tier,client_json,request_id,created_at)
         VALUES ('many',$1,'email',$2,'none',$3,'own','{}',$4,timestamptz '2026-01-01T00:00:00Z'+$5*interval '1 hour')`,
        [
          `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          `fictional note ${i}`,
          `Fictional final ${i}.`,
          crypto.randomUUID(),
          i,
        ],
      );
    const tps = tpsStore(local.db, "many");
    expect((await tps.read()).memos).toHaveLength(LISTED_MEMOS);
    const day = (i: number) =>
      new Date(Date.UTC(2026, 0, 1, i)).toISOString().slice(0, 10);
    const expected =
      ["# TPS report", "## Email"]
        .concat(
          Array.from({ length: count }, (_, k) => count - 1 - k).map(
            (i) =>
              `### ${day(i)}\n~~~text\nfictional note ${i}\n~~~\n\n~~~text\nFictional final ${i}.\n~~~`,
          ),
        )
        .join("\n\n") + "\n";
    expect(await tps.exportTps()).toBe(expected);
  } finally {
    await local.dispose();
  }
});
