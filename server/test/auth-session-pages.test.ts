import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { resolveIdentityAccount } from "../src/store";
import { memoSave, vendorIntent } from "./store-fixtures";
import {
  accountFixture,
  appFor,
  appOrigin,
  browser,
  issuer,
  memoPageFixture,
  otherAccount,
  pageFixture,
  protocolFixture,
  resource,
} from "./auth-fixtures";
import { beginLogin } from "../src/auth-oidc";

afterEach(() => {
  setSystemTime();
});

test("connection keys: create shows the key once, the list never shows secrets, revoke confirms first, and forms need CSRF and a fresh sign-in", async () => {
  const fixture = await accountFixture();
  const { local, send, jar } = fixture;
  const count = async () =>
    (await local.db.query(sql`SELECT 1 FROM connection_keys`)).length;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const empty = await (await send("/assistants")).text();
    expect(empty).toContain("Connection keys");
    expect(empty).toContain("No connection keys.");
    expect(empty).toMatch(
      /<form method="post" action="\/assistants\/keys" class="key-form"><input type="hidden" name="csrf"/,
    );
    expect(empty).toContain('value="read" checked=""');
    expect(empty).toContain('value="90" checked=""');
    // CSRF and Origin are enforced; nothing is created.
    for (const headers of [{ Origin: "https://evil.example" }, {}] as Record<
      string,
      string
    >[]) {
      const refused = await send(
        "/assistants/keys",
        new URLSearchParams({
          csrf: Object.keys(headers).length
            ? jar.get("milton-csrf")!
            : "x".repeat(43),
          name: "Refused",
          scope: "read",
          expiry: "90",
        }),
        headers,
      );
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("Reload the page");
    }
    expect(await count()).toBe(0);
    // Creating a key needs a recent sign-in, and returns to this page after it.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false`,
    );
    const staleListing = await send("/assistants");
    expect(staleListing.status).toBe(200);
    const staleHtml = await staleListing.text();
    expect(staleHtml).not.toContain('action="/assistants/keys"');
    expect(staleHtml).toContain(
      "Creating a connection key needs a sign-in from the last 5 minutes.",
    );
    expect(staleHtml).toContain(
      '<a class="button" href="/login?fresh=1&amp;next=/assistants">Sign in again</a>',
    );
    const stale = await send("/assistants/keys", {
      name: "Stale",
      scope: "read",
      expiry: "90",
    });
    expect(stale.status).toBe(403);
    expect(await stale.text()).toContain(
      'href="/login?fresh=1&amp;next=/assistants"',
    );
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=true`,
    );
    const created = await send("/assistants/keys", {
      name: "Nightly <job>",
      scope: "read",
      expiry: "90",
    });
    expect(created.status).toBe(200);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    const html = await created.text();
    const key = /mk_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{43}/.exec(html)![0];
    expect(html).toContain("You won’t see it again");
    expect(html).toContain(
      `claude mcp add --transport http milton ${resource} --header &quot;Authorization: Bearer ${key}&quot;`,
    );
    expect(html).toContain("Nightly &lt;job&gt;");
    const never = await send("/assistants/keys", {
      name: "CI",
      scope: "read_write",
      expiry: "never",
    });
    expect(never.status).toBe(200);
    const neverKey = /mk_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{43}/.exec(
      await never.text(),
    )![0];
    for (const bad of [
      { name: "", scope: "read", expiry: "90" },
      { name: "Two\nlines", scope: "read", expiry: "90" },
      { name: "Odd", scope: "admin", expiry: "90" },
      { name: "Odd", scope: "read", expiry: "7" },
    ])
      expect((await send("/assistants/keys", bad)).status).toBe(400);
    // A refused name comes back on the form, escaped, with the other choices
    // kept, so it can be corrected and sent again.
    for (const name of ["   ", "Family 👨‍👩‍👧", '"><script>alert(1)</script>‮']) {
      const refused = await send("/assistants/keys", {
        name,
        scope: "read_write",
        expiry: "never",
      });
      expect(refused.status).toBe(400);
      const page = await refused.text();
      expect(page).toContain("Name the key in 1 to 60 characters on one line");
      expect(page).toMatch(
        /<form method="post" action="\/assistants\/keys" class="key-form"><input type="hidden" name="csrf"/,
      );
      const echoed = name
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
      expect(page).toContain(`value="${echoed}"`);
      expect(page).not.toContain("<script>alert");
      expect(page).toContain('value="read_write" checked=""');
      expect(page).toContain('value="never" checked=""');
      expect(page).not.toContain('value="read" checked=""');
      expect(page).toContain('href="/assistants#connection-keys"');
    }
    // The list shows each key's details, never a secret or hash.
    const listed = await (await send("/assistants")).text();
    const hashes = await local.db.query<{ secret_hash: string }>(
      sql`SELECT secret_hash FROM connection_keys`,
    );
    expect(hashes).toHaveLength(2);
    for (const secret of [
      key.slice(26),
      neverKey.slice(26),
      ...hashes.map((row) => row.secret_hash),
    ])
      expect(listed).not.toContain(secret);
    expect(listed).toContain(
      "<p><strong><bdi>Nightly &lt;job&gt;</bdi></strong></p>",
    );
    expect(listed).toContain("Read only · Created");
    expect(listed).toContain("Read and write · Created");
    expect(listed).toContain("Never used");
    expect(listed).toContain("<strong>Never expires</strong>");
    expect(listed).toMatch(/Expires <time datetime="/);
    // When stale, existing keys and Revoke links stay visible while creation asks to sign in again.
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false`,
    );
    const staleWithKeys = await (await send("/assistants")).text();
    expect(staleWithKeys).toContain(
      "<p><strong><bdi>Nightly &lt;job&gt;</bdi></strong></p>",
    );
    expect(staleWithKeys).toContain(
      `href="/assistants/keys/revoke?key=${key.slice(3, 25)}"`,
    );
    expect(staleWithKeys).not.toContain('action="/assistants/keys"');
    expect(staleWithKeys).toContain(
      '<a class="button" href="/login?fresh=1&amp;next=/assistants">Sign in again</a>',
    );
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=true`,
    );
    // Expired keys move to their own bounded history, and a key bound to an
    // earlier native generation is marked as stopped.
    const id = key.slice(3, 25);
    await local.db.query(
      sql`UPDATE connection_keys SET generation='f:0' WHERE name='CI'`,
    );
    await local.db.query(
      sql`UPDATE connection_keys SET created_at=now()-interval '91 days',expires_at=now()-interval '1 day' WHERE id=${id}`,
    );
    const history = await (await send("/assistants")).text();
    expect(history).toContain("<h3>Expired keys</h3>");
    expect(history.indexOf("Nightly &lt;job&gt;")).toBeGreaterThan(
      history.indexOf("<h3>Expired keys</h3>"),
    );
    expect(history).toContain("<strong>Stopped working.</strong>");
    // Revoking asks first, with a plain form, then refuses the key.
    const confirm = await send(`/assistants/keys/revoke?key=${id}`);
    expect(confirm.status).toBe(200);
    const confirmHtml = await confirm.text();
    expect(confirmHtml).toContain("Revoke this key?");
    expect(confirmHtml).toMatch(
      /<form method="post" action="\/assistants\/keys\/revoke"><input type="hidden" name="csrf"/,
    );
    expect(await count()).toBe(2);
    expect(
      (
        await send(
          "/assistants/keys/revoke",
          new URLSearchParams({ csrf: "x".repeat(43), key: id }),
        )
      ).status,
    ).toBe(403);
    const revoked = await send("/assistants/keys/revoke", { key: id });
    expect(revoked.status).toBe(303);
    expect(revoked.headers.get("Location")).toBe(
      appOrigin + "/assistants#connection-keys",
    );
    expect(
      (
        await local.db.query<{ revoked: boolean }>(
          sql`SELECT revoked_at IS NOT NULL AS revoked FROM connection_keys WHERE id=${id}`,
        )
      )[0]!.revoked,
    ).toBe(true);
    expect(await (await send("/assistants")).text()).not.toContain(
      "Nightly &lt;job&gt;",
    );
    expect((await send(`/assistants/keys/revoke?key=${id}`)).status).toBe(404);
    // Another account's 20 keys are its own: never found here, and never
    // counted toward this account's cap.
    const other = await resolveIdentityAccount(local.env, {
      provider: issuer,
      subject: "other-keys",
    });
    await local.db
      .query(sql`INSERT INTO connection_keys(id,user_id,issuer,subject,incarnation,generation,secret_hash,name,scope)
      SELECT 'other-key-'||lpad(n::text,12,'0'),${other.miltonUserId},${issuer},'other-keys','f:1','f:2',repeat('0',64),'Other job '||n,'read'
      FROM generate_series(1,20) n`);
    const foreign = await send(
      "/assistants/keys/revoke?key=other-key-000000000001",
    );
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).not.toContain("Other job");
    expect(
      (
        await send("/assistants/keys", {
          name: "After",
          scope: "read",
          expiry: "90",
        })
      ).status,
    ).toBe(200);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("connection keys: sending the same create form again, as a reload does, makes no second key", async () => {
  const fixture = await accountFixture();
  const { local, send, jar } = fixture;
  const count = async () =>
    (await local.db.query(sql`SELECT 1 FROM connection_keys`)).length;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await send("/assistants");
    const form = new URLSearchParams({
      csrf: jar.get("milton-csrf")!,
      name: "Nightly summary job",
      scope: "read",
      expiry: "90",
    });
    const created = await send("/assistants/keys", form);
    expect(created.status).toBe(200);
    // The created page's own forms, Sign out among them, carry the new token.
    const tokens = [
      ...(await created.text()).matchAll(/name="csrf" value="([^"]*)"/g),
    ].map((match) => match[1]);
    expect(jar.get("milton-csrf")).not.toBe(form.get("csrf"));
    expect(tokens.length).toBeGreaterThan(0);
    expect(new Set(tokens)).toEqual(new Set([jar.get("milton-csrf")]));
    const resent = await send("/assistants/keys", form);
    expect(resent.status).toBe(403);
    expect(await resent.text()).toContain("Reload the page");
    expect(await count()).toBe(1);
    // A new submission from the page still works, up to the cap.
    for (let n = 2; n <= 20; n++)
      expect(
        (
          await send("/assistants/keys", {
            name: `Job ${n}`,
            scope: "read",
            expiry: "90",
          })
        ).status,
      ).toBe(200);
    expect(
      (
        await send("/assistants/keys", {
          name: "One too many",
          scope: "read",
          expiry: "90",
        })
      ).status,
    ).toBe(409);
    expect(await count()).toBe(20);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET fresh=false`,
    );
    const capped = await (await send("/assistants")).text();
    expect(capped).toContain("You have 20 active keys");
    expect(capped).not.toContain("Sign in again");
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("session_required keeps safe login destinations only, and security_status outages fail closed with 503", async () => {
  const fixture = await accountFixture();
  const { local, send } = fixture;
  const signedOut = browser(appFor(local.config));
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [path, href] of [
      ["/assistants", "/login?next=/assistants"],
      ["/assistants/keys/revoke?key=fictional", "/login?next=/assistants"],
      ["/account/delete", "/login?next=/account/delete"],
      ["/tps-report", "/login"],
      ["/account/memos", "/login"],
    ] as const) {
      const response = await signedOut(path);
      expect([path, response.status]).toEqual([path, 403]);
      expect(await response.text()).toContain(
        `<a class="button" href="${href}">Sign in to Milton</a>`,
      );
    }
    await local.pg.exec(`
      CREATE OR REPLACE FUNCTION milton_guard.security_status(text,text,text,text)
      RETURNS jsonb LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture security_status outage'; END $$;
    `);
    for (const path of ["/assistants", "/account/delete"]) {
      const response = await send(path);
      expect([path, response.status]).toEqual([path, 503]);
      const html = await response.text();
      expect(html).toContain("Sign-in is unavailable. Try again.");
      expect(html).not.toContain('action="/assistants/keys"');
      expect(html).not.toContain('action="/account/delete"');
    }
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("the TPS page lists memos newest first, escaped, opens each only for its own account, and downloads TPS.md", async () => {
  const fixture = await memoPageFixture();
  try {
    const empty = await (await fixture.send("/")).text();
    expect(empty).toContain("No memos on file yet.");
    expect(empty).toContain('href="/assistants#connect"');
    // The Comments line's office jokes may name a cover sheet; no section
    // does.
    expect(empty).not.toMatch(/id="cover-sheet"|No cover sheet yet|<textarea/);
    for (const [path, method] of [
      ["/download", "PUT"],
      ["/download", "POST"],
      ["/tps/forget", "GET"],
      ["/tps/memo/" + crypto.randomUUID(), "POST"],
    ] as const)
      expect(
        (
          await fixture.app(
            new Request(appOrigin + path, {
              method,
              headers: { Host: "localhost:3001" },
            }),
          )
        ).status,
      ).toBe(405);
    const steered = await fixture.author.saveMemo(
      memoSave({
        first_draft: "Hi! Hope you're well. <script>alert('draft')</script>",
        final: "No, thanks. <script>alert('final')</script>\n\n–P",
        mode: "draft",
        new_kind: "vendor decline",
      }),
    );
    const untouched = await fixture.author.saveMemo(
      memoSave({ first_draft: "Same.", final: "Same.", mode: "draft" }),
    );
    const own = await fixture.author.saveMemo(
      memoSave({ final: "My own words & more." }),
    );
    const [a, b, c] = [steered, untouched, own].map((s) => s.memo!.memo_id) as [
      string,
      string,
      string,
    ];
    const alpha = await otherAccount(fixture);
    const html = await (await fixture.send("/tps-report")).text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("Email · <bdi>vendor decline</bdi>");
    expect(html).toContain("ai.example · steered by you");
    expect(html).toContain("ai.example · accepted untouched");
    expect(html).toContain("ai.example · your words");
    // Each memo shows its tweaks: the changes code found, escaped.
    expect(html).toContain('<span class="tweak-label">Tweaks:</span>');
    expect(html).toContain(
      '<li class="change-row"><p><bdi class="typed">“&#39;draft&#39;”</bdi> → <bdi class="typed">“&#39;final&#39;”</bdi></p></li>',
    );
    expect(html).toContain(
      "First drafts: 2 scored memos so far. 8 more to start the scoreboard.",
    );
    // No retired section: cover sheet, tweak list, reword form, rounds or
    // tweak score.
    for (const retired of [
      'id="cover-sheet"',
      'id="tweaks"',
      "/tps/tweaks",
      "Reword",
      " round",
      "Rounds",
      "needed again",
      "Served:",
      "Taught:",
    ])
      expect([retired, html.includes(retired)]).toEqual([retired, false]);
    // Newest first.
    const at = (id: string) => html.indexOf(`href="/tps/memo/${id}"`);
    expect(at(c)).toBeGreaterThan(0);
    expect(at(c)).toBeLessThan(at(b));
    expect(at(b)).toBeLessThan(at(a));
    for (const foreign of ["Alpha", alpha.memo, alpha.userId])
      expect(html).not.toContain(foreign);
    const full = await fixture.send(`/tps/memo/${a}`);
    expect(full.status).toBe(200);
    const memo = await full.text();
    for (const text of [
      "Hi! Hope you&#39;re well. &lt;script&gt;alert(&#39;draft&#39;)&lt;/script&gt;",
      "No, thanks. &lt;script&gt;alert(&#39;final&#39;)&lt;/script&gt;\n\n–P",
      "decline a vendor&#39;s meeting request",
      "Drafted by your AI",
      `<input type="hidden" name="memo" value="${a}"/>`,
    ])
      expect(memo).toContain(text);
    expect(memo).not.toContain("<script>");
    expect(await (await fixture.send(`/tps/memo/${c}`)).text()).toContain(
      "Your own writing: there’s no first draft.",
    );
    for (const path of [
      `/tps/memo/${alpha.memo}`,
      `/tps/memo/${crypto.randomUUID()}`,
      "/tps/memo/not-a-memo",
    ]) {
      const missing = await fixture.send(path);
      expect([path, missing.status]).toEqual([path, 404]);
      expect(await missing.text()).not.toContain("Alpha");
    }
    const download = await fixture.send("/download");
    expect(download.headers.get("Content-Type")).toBe(
      "text/markdown; charset=utf-8",
    );
    expect(download.headers.get("Content-Disposition")).toBe(
      'attachment; filename="TPS.md"',
    );
    expect(download.headers.get("Cache-Control")).toBe("no-store");
    const text = await download.text();
    expect(text).toBe(await fixture.store.exportTps());
    expect(text).toContain(
      "~~~text\nNo, thanks. <script>alert('final')</script>",
    );
    expect(text).not.toMatch(/alpha/i);
    expect(text).not.toContain("## Earlier notes from your edits");
    expect(text).not.toContain("## Cover sheet");
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("the TPS page counts exactly 200 memos as 200, and only more as 200+", async () => {
  const fixture = await memoPageFixture();
  try {
    const add = (from: number, to: number) =>
      fixture.pg.query(
        `INSERT INTO memos(user_id,id,medium,summary,first_draft_state,final,tier,client_json,request_id,created_at)
         SELECT $1,gen_random_uuid(),'email','fictional note '||i,'none','Fictional final.','own','{}',gen_random_uuid(),
           timestamptz '2026-01-01T00:00:00Z'+i*interval '1 hour'
         FROM generate_series($2::int,$3::int) i`,
        [fixture.userId, from, to],
      );
    await add(1, 200);
    const exact = await (await fixture.send("/tps-report")).text();
    expect(exact).toContain('<dd class="fill">200</dd>');
    expect(exact).toContain('<span class="report-counts">200</span>');
    expect(exact).not.toContain("200+");
    expect(exact).not.toContain("This page lists your newest");
    await add(201, 201);
    const more = await (await fixture.send("/tps-report")).text();
    expect(more).toContain('<dd class="fill">200+</dd>');
    expect(more).toContain('<span class="report-counts">200+</span>');
    expect(more).toContain("This page lists your newest 200 memos.");
    expect(more.match(/class="memo-row"/g)).toHaveLength(200);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("right-to-left writing takes its own direction: memo texts and summaries per block, kind, request and change sides isolated", async () => {
  const fixture = await memoPageFixture();
  try {
    const saved = await fixture.author.saveMemo(
      memoSave({
        first_draft: "مرحبًا سارة،\n\nلا شكرًا.\n\nسام",
        final: "Hi Sara,\n\nشكرًا، لكن لا.\n\nسام",
        mode: "draft",
        new_kind: "رفض مورّد",
        request: "اكتب ردًا قصيرًا!",
        context: {
          summary: "رفض طلب اجتماع، بلطف.",
          medium: "email",
          audience: "مورّد",
          purpose: "رفض",
        },
      }),
    );
    const list = await (await fixture.send("/")).text();
    for (const text of [
      '<span class="memo-label">Email · <bdi>رفض مورّد</bdi></span>',
      '<p class="typed" dir="auto">رفض طلب اجتماع، بلطف.</p>',
      '<bdi class="typed">اكتب ردًا قصيرًا!</bdi>',
      '<p>added: <bdi class="typed">“لكن”</bdi></p>',
    ])
      expect([text, list.includes(text)]).toEqual([text, true]);
    const memo = await (
      await fixture.send(`/tps/memo/${saved.memo!.memo_id}`)
    ).text();
    for (const text of [
      '<p class="memo-label">Email · <bdi>رفض مورّد</bdi></p>',
      "<dd><bdi>رفض مورّد</bdi></dd>",
      '<p dir="auto">رفض طلب اجتماع، بلطف.</p>',
      "<dd><bdi>مورّد</bdi></dd>",
      "<dd><bdi>رفض</bdi></dd>",
      '<pre class="memo-text" dir="auto"><span>اكتب ردًا قصيرًا!</span></pre>',
      '<pre class="memo-text" dir="auto"><span>Hi Sara,\n\nشكرًا، لكن لا.\n\nسام</span></pre>',
    ])
      expect([text, memo.includes(text)]).toEqual([text, true]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("a memo page lists code's changes unlabelled and what the person asked, and Remove clears the request", async () => {
  const fixture = await memoPageFixture();
  try {
    const asked =
      "Say no to the call, politely. ".repeat(5) + "\nKeep it short.";
    const long = "We looked at it closely. ".repeat(14).trim();
    const saved = await fixture.author.saveMemo(
      memoSave({
        first_draft: `Hi Dana, I hope you're well! Thanks so much for the demo. It was a **useful** look at the tool.\n\n${long}\n\nWe can't take a call this month.\n\nBest,\nSam`,
        final:
          "Dana — thanks for the demo. It was a useful look at the tool.\n\nWe'll pass for now.\n\n–S",
        mode: "draft",
        request: asked,
      }),
    );
    const id = saved.memo!.memo_id;
    const list = await (await fixture.send("/")).text();
    expect(list).toContain(
      `<span class="tweak-label">You asked:</span> <bdi class="typed">${"Say no to the call, politely. ".repeat(4)}…</bdi>`,
    );
    const page = await (await fixture.send(`/tps/memo/${id}`)).text();
    // The list shows every row the memo page lists, formatting included.
    const rows = page.match(/<li class="change-row/g)?.length ?? 0;
    expect(rows).toBeGreaterThan(3);
    expect(list.match(/<li class="change-row/g)?.length).toBe(rows);
    expect(list).toContain("ai.example · steered by you");
    expect(page).not.toMatch(/Rounds|Served tweaks|Taught tweaks/);
    for (const text of [
      '<h2 id="memo-asked">You asked</h2>',
      "Keep it short.",
      'action="/tps/request/remove"',
      '<h2 id="memo-changes">Tweaks</h2>',
      '<bdi class="typed">“Hi Dana, I hope you&#39;re well! Thanks so much”</bdi> → <bdi class="typed">“Dana — thanks”</bdi>',
      // A Markdown-only spot says so; a side cut at 300 characters says so.
      "<span>formatting</span>",
      "…”</bdi>",
      "<span>shortened to 300 characters</span>",
    ])
      expect(page).toContain(text);
    // No labels, no typed share, no tweak line on a change.
    for (const text of [
      "how it sounds",
      "<span>you typed</span>",
      "not labelled",
      "% of this final",
      '<span class="tweak-label">Tweak:</span>',
    ])
      expect(page).not.toContain(text);
    expect(await fixture.store.exportTps()).toContain(
      `~~~text\ndecline a vendor's meeting request\n~~~\nAsked:\n~~~text\n${"Say no to the call, politely. ".repeat(5)}\nKeep it short.\n~~~\n\n~~~text\nDana`,
    );
    // An edit of spacing alone lists no change, and never claims the first
    // draft was accepted as it was.
    const spacing = await fixture.author.saveMemo(
      memoSave({
        first_draft: "One line.\n\nAnother line.",
        final: "One line. Another line.",
        mode: "draft",
      }),
    );
    const spaced = await (
      await fixture.send(`/tps/memo/${spacing.memo!.memo_id}`)
    ).text();
    expect(spaced).toContain("Only spacing or line breaks changed");
    expect(spaced).not.toContain("you accepted the first draft as it was");
    // A memo whose changes a report may serve says so; one with nothing a
    // report would serve says nothing.
    const mayServe =
      "Your AIs may see a few of these changes when this memo is used as an example.";
    expect(page).toContain(mayServe);
    expect(spaced).not.toContain(mayServe);
    // A request's HTML and fences reach TPS.md as literal text in a fence
    // longer than any run of tildes inside it.
    await fixture.author.saveMemo(
      memoSave({
        first_draft: "Draft.",
        final: "Final.",
        mode: "draft",
        request: "<h1>Big</h1> <script>x</script>\n~~~\n# not a heading",
      }),
    );
    expect(await fixture.store.exportTps()).toContain(
      "Asked:\n~~~~text\n<h1>Big</h1> <script>x</script>\n~~~\n# not a heading\n~~~~\n",
    );
    // Remove takes the CSRF and Origin checks, then reloads the memo.
    expect(
      (
        await fixture.send(
          "/tps/request/remove",
          { memo: id },
          { Origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);
    const removed = await fixture.send("/tps/request/remove", { memo: id });
    expect(removed.status).toBe(303);
    expect(removed.headers.get("Location")).toBe(
      `${appOrigin}/tps/memo/${id}?done=request-removed#memo-asked`,
    );
    const after = await (
      await fixture.send(`/tps/memo/${id}?done=request-removed`)
    ).text();
    expect(after).toContain('<p role="status">Request removed.</p>');
    expect(after).not.toContain("Keep it short.");
    expect(await fixture.store.exportTps()).not.toContain("Say no to the call");
    // A memo saved before changes were listed shows no list; a too-large one
    // says the changes were too many to list.
    await fixture.db.query(
      sql`UPDATE memos SET changes_state=NULL WHERE id=${id}`,
    );
    expect(await (await fixture.send(`/tps/memo/${id}`)).text()).not.toContain(
      '<h2 id="memo-changes">',
    );
    await fixture.db.query(sql`DELETE FROM memo_changes WHERE memo_id=${id}`);
    await fixture.db.query(
      sql`UPDATE memos SET changes_state='too_large' WHERE id=${id}`,
    );
    const large = await (await fixture.send(`/tps/memo/${id}`)).text();
    expect(large).toContain(
      "Too many changes to list; the first draft and final above show them all.",
    );
    expect(large).not.toContain('<li class="change-row');
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("forget changes only the session account's memos; the retired tweak and cover sheet routes are gone, and a stale POST to one changes nothing", async () => {
  const fixture = await memoPageFixture();
  try {
    const alpha = await otherAccount(fixture);
    const saved = await fixture.author.saveMemo(
      memoSave({
        first_draft: "Hi! Long draft.",
        final: "Short.",
        mode: "draft",
      }),
    );
    const memo = saved.memo!.memo_id;
    const dummyTweak = crypto.randomUUID();
    const otherTweak = crypto.randomUUID();
    const counts = async (userId: string) =>
      (
        await fixture.db.query(
          sql`SELECT (SELECT count(*)::int FROM memos WHERE user_id=${userId}) AS memos,
            (SELECT count(*)::int FROM memo_changes WHERE user_id=${userId}) AS changes`,
        )
      )[0];
    const before = [await counts(alpha.userId), await counts(fixture.userId)];
    await fixture.send("/");
    // Stale POSTs from an old page, valid CSRF and Origin included: not
    // found, and nothing changes, for this account or another.
    for (const [path, fields] of [
      ["/tps/tweaks/reword", { tweak: dummyTweak, text: "taken over" }],
      ["/tps/tweaks/reword", { tweak: otherTweak, text: "taken over" }],
      ["/tps/tweaks/delete", { tweak: dummyTweak }],
      ["/tps/tweaks/delete", { tweak: otherTweak }],
      ["/tps/cover-sheet", { text: "Mine.", expected_version: "1" }],
      ["/tps/forget", { memo: alpha.memo }],
      ["/tps/request/remove", { memo: alpha.memo }],
      ["/tps/forget", { memo: "not-a-memo" }],
    ] as const)
      expect([path, (await fixture.send(path, fields)).status]).toEqual([
        path,
        404,
      ]);
    expect([await counts(alpha.userId), await counts(fixture.userId)]).toEqual(
      before,
    );
    expect(
      await fixture.db.query(
        sql`SELECT request FROM memos WHERE user_id=${alpha.userId}`,
      ),
    ).toEqual([{ request: "alpha asked for this" }]);
    // Forgetting a memo takes its changes and leaves other accounts untouched.
    const forgot = await fixture.send("/tps/forget", { memo });
    expect(forgot.status).toBe(303);
    expect(forgot.headers.get("Location")).toBe(
      appOrigin + "/?done=forgot#memos",
    );
    expect((await fixture.store.read()).memos).toEqual([]);
    expect(await counts(fixture.userId)).toEqual({ memos: 0, changes: 0 });
    expect(await counts(alpha.userId)).toEqual(before[0]);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("Keep memos turns off and on, and Delete all memos asks first, then deletes memos and kinds while leaving other accounts untouched", async () => {
  const fixture = await memoPageFixture();
  try {
    const alpha = await otherAccount(fixture);
    const settings = await (await fixture.send("/account/memos")).text();
    expect(settings).toContain("Turn off Keep memos");
    // The settings pages read the setting alone, never the memos the TPS
    // page lists: with the memos out of reach, both still render.
    await fixture.db.query(sql`ALTER TABLE memos RENAME TO hidden_memos`);
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const path of ["/account/memos", "/account/memos/delete"])
        expect([path, (await fixture.send(path)).status]).toEqual([path, 200]);
    } finally {
      quiet.mockRestore();
      await fixture.db.query(sql`ALTER TABLE hidden_memos RENAME TO memos`);
    }
    const off = await fixture.send("/account/memos", { keep: "off" });
    expect(off.status).toBe(303);
    expect(off.headers.get("Location")).toBe(
      appOrigin + "/account/memos?done=off",
    );
    expect((await fixture.store.read()).keep_memos).toBe(false);
    expect(
      await (await fixture.send("/account/memos?done=off")).text(),
    ).toContain("Turn on Keep memos");
    expect(await (await fixture.send("/")).text()).toContain(
      "Keep memos is off",
    );
    expect(
      (await fixture.send("/account/memos", { keep: "maybe" })).status,
    ).toBe(400);
    // A page's body is bounded before it is read.
    expect(
      (await fixture.send("/account/memos", { keep: "x".repeat(300_000) }))
        .status,
    ).toBe(413);
    expect(
      (
        await fixture.send(
          "/account/memos",
          { keep: "on" },
          { Origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);
    expect((await fixture.store.read()).keep_memos).toBe(false);
    expect((await fixture.send("/account/memos", { keep: "on" })).status).toBe(
      303,
    );
    expect((await fixture.store.read()).keep_memos).toBe(true);

    await fixture.author.saveMemo(
      memoSave({
        first_draft: "Draft.",
        final: "Final.",
        mode: "draft",
        new_kind: "vendor decline",
      }),
    );
    const counts = (userId: string) =>
      fixture.db.query(
        sql`SELECT (SELECT count(*) FROM memos WHERE user_id=${userId})::int AS memos,
          (SELECT count(*) FROM memo_changes WHERE user_id=${userId})::int AS changes,
          (SELECT count(*) FROM memo_kinds WHERE user_id=${userId})::int AS kinds`,
      );
    const confirm = await (await fixture.send("/account/memos/delete")).text();
    expect(confirm).toContain('<input type="hidden" name="confirm"');
    expect(confirm).toContain(
      "This deletes every memo with its tweaks, and every kind. It cannot be undone.",
    );
    expect(confirm).not.toContain("cover sheet");
    expect(confirm).not.toContain("earlier notes");
    // The download it offers as a backup leaves out first drafts; say so.
    expect(confirm).toContain("it leaves out first drafts");
    expect(
      (await fixture.send("/account/memos/delete", { confirm: "yes" })).status,
    ).toBe(400);
    expect(await counts(fixture.userId)).toEqual([
      { memos: 1, changes: 1, kinds: 1 },
    ]);
    const deleted = await fixture.send("/account/memos/delete", {
      confirm: "delete all memos",
    });
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get("Location")).toBe(
      appOrigin + "/account/memos?done=deleted",
    );
    expect(await counts(fixture.userId)).toEqual([
      { memos: 0, changes: 0, kinds: 0 },
    ]);
    expect(await counts(alpha.userId)).toEqual([
      { memos: 1, changes: 1, kinds: 1 },
    ]);
    const exported = await fixture.store.exportTps();
    expect(exported).not.toContain("## Cover sheet");
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("a live session whose account is closing refuses its pages with account_unavailable", async () => {
  const fixture = await memoPageFixture();
  try {
    await fixture.db.query(sql`UPDATE users SET status='deleting'`);
    // The settings read checks the account itself, as every read does.
    await expect(fixture.store.readSettings()).rejects.toMatchObject({
      code: "account_unavailable",
      status: 403,
    });
    for (const path of [
      "/",
      "/tps-report",
      "/assistants",
      "/account/memos",
      "/account/memos/delete",
    ]) {
      const response = await fixture.send(path);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain(
        "Sign in to Milton before connecting your AI.",
      );
    }
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("OIDC callback is correlated once, checks native proof on every use, and classifies real library outages", async () => {
  const local = await pageFixture("oidc-person");
  const protocol = await protocolFixture(local.config);
  let slowUserInfo = false;
  let rotatedSecret = false;
  const config = {
    ...local.config,
    authFetch: (async (input, init) => {
      if (slowUserInfo && String(input).endsWith("/oauth2/userinfo"))
        await Bun.sleep(50);
      if (rotatedSecret && String(input).endsWith("/oauth2/token"))
        return Response.json(
          {
            error: "invalid_client",
            error_description: "Fictional rejected client fixture-secret-text",
          },
          { status: 401 },
        );
      return protocol.transport(input, init);
    }) satisfies typeof protocol.transport,
  };
  const app = appFor(config);
  const jar = new Map<string, string>();
  const send = browser(app, jar);
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const start = async () => {
    const login = await send("/login");
    expect(login.status).toBe(303);
    const authorize = new URL(login.headers.get("Location")!);
    expect(authorize.origin).toBe(new URL(issuer).origin);
    expect(authorize.searchParams.get("scope")).toBe("openid profile email");
    expect(authorize.searchParams.has("resource")).toBe(false);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    protocol.state.nonce = authorize.searchParams.get("nonce")!;
    protocol.state.challenge = authorize.searchParams.get("code_challenge")!;
    return (
      "/auth/callback?code=fictional&state=" +
      authorize.searchParams.get("state")
    );
  };
  try {
    // A callback completes only in the browser that started it, and only
    // while its flow is unexpired.
    const other = browser(app, new Map());
    await other("/login");
    expect((await other(await start())).status).toBe(401);
    const late = await start();
    await local.db.query(sql`UPDATE milton_app.flow SET expires_at=now()`);
    expect((await send(late)).status).toBe(401);
    let callback = await start();
    const signedIn = await send(callback);
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get("Cache-Control")).toBe("no-store");
    // The native access token proves the sign-in and is never stored: no field
    // of the fixture's session or the new one holds it.
    const stored = await local.db.query<{ row: string }>(
      sql`SELECT row_to_json(s)::text AS row FROM milton_app.session s`,
    );
    expect(stored).toHaveLength(2);
    expect(stored.filter((s) => s.row.includes("fictional-opaque"))).toEqual(
      [],
    );
    expect((await send("/tps-report")).status).toBe(403); // verified identity has not been admitted in this protocol unit fixture
    await resolveIdentityAccount(config, {
      provider: issuer,
      subject: "oidc-person",
    });
    expect((await send("/tps-report")).status).toBe(200);
    expect((await send("/auth/logged-out")).status).toBe(303);
    expect((await send("/tps-report")).status).toBe(200);
    expect((await send(callback)).status).toBe(401);
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET active=false`,
    );
    expect((await send("/tps-report")).status).toBe(403);
    callback = await start();
    expect((await send(callback)).status).toBe(401); // delayed callback after fence
    await local.db.query(
      sql`UPDATE milton_guard.fixture_authority SET active=true`,
    );
    // An app session past its expiry signs nothing in, whatever the cookie.
    await local.db.query(
      sql`UPDATE milton_app.session SET expires_at=created_at`,
    );
    expect((await send("/tps-report")).status).toBe(403);
    await local.db.query(
      sql`UPDATE milton_app.session SET expires_at=created_at+interval '1 hour'`,
    );
    expect((await send("/tps-report")).status).toBe(200);
    for (const fault of ["/oauth2/token", "/oauth2/userinfo", "network"]) {
      callback = await start();
      protocol.state.down = fault;
      expect((await send(callback)).status).toBe(503);
      expect((await send(callback)).status).toBe(401);
      protocol.state.down = "";
    }
    // A one-sided secret rotation refuses every sign-in: logged once per attempt,
    // class and code only. A person declining at the auth service is not logged.
    logged.mockClear();
    callback = await start();
    rotatedSecret = true;
    expect((await send(callback)).status).toBe(401);
    rotatedSecret = false;
    callback = (await start()).replace("code=fictional", "error=access_denied");
    expect((await send(callback)).status).toBe(401);
    const lines = logged.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual([
      '{"event":"unexpected_error","where":"oidc","class":"ResponseBodyError","code":"OAUTH_RESPONSE_BODY_ERROR"}',
    ]);
    for (const secret of [
      config.oidc.clientSecret,
      "fixture-secret-text",
      "invalid_client",
      "fictional",
    ])
      expect(lines.join()).not.toContain(secret);
    callback = await start();
    await local.db.query(
      sql`UPDATE milton_app.flow SET verifier='corrupted-verifier'`,
    );
    expect((await send(callback)).status).toBe(401);
    for (const fault of [
      "wrongNonce",
      "wrongSubject",
      "wrongIssuer",
      "wrongAudience",
      "wrongSid",
      "unverified",
      "refresh",
    ] as const) {
      callback = await start();
      protocol.state[fault] = true;
      expect((await send(callback)).status).toBe(401);
      protocol.state[fault] = false;
    }
    // UserInfo and introspection run together; when both fail, the slower
    // UserInfo refusal is reported, as when they ran one after the other.
    callback = await start();
    slowUserInfo = protocol.state.wrongSubject = true;
    protocol.state.down = "/oauth2/introspect";
    expect((await send(callback)).status).toBe(401);
    slowUserInfo = protocol.state.wrongSubject = false;
    protocol.state.down = "";
    callback = await start();
    protocol.state.sid = "";
    expect((await send(callback)).status).toBe(401);
    protocol.state.sid = "sid";
    callback = await start();
    expect((await send(callback)).status).toBe(303);
    await send("/tps-report");
    expect(
      (await send("/logout", {}, { Origin: "https://foreign.example" })).status,
    ).toBe(403);
    const logout = await send("/logout", {});
    expect(logout.status).toBe(200);
    expect(logout.headers.get("Content-Security-Policy")).toContain(
      "form-action 'self'",
    );
    const destination = new URL(
      /content="0;url=([^"]+)"/
        .exec(await logout.text())![1]!
        .replaceAll("&amp;", "&"),
    );
    expect(destination.pathname).toBe("/api/auth/oauth2/end-session");
    expect([...destination.searchParams.keys()].sort()).toEqual([
      "client_id",
      "post_logout_redirect_uri",
    ]);
    expect(destination.searchParams.get("post_logout_redirect_uri")).toBe(
      appOrigin + "/auth/logged-out",
    );
    expect((await send("/tps-report")).status).toBe(403);
    // "Switch account" ends the session the same way and carries one fixed
    // logout state back; only that exact value turns into a fresh sign-in.
    callback = await start();
    expect((await send(callback)).status).toBe(303);
    await send("/tps-report");
    const switched = new URL(
      /content="0;url=([^"]+)"/
        .exec(await (await send("/logout", { next: "login" })).text())![1]!
        .replaceAll("&amp;", "&"),
    );
    expect(switched.pathname).toBe("/api/auth/oauth2/end-session");
    expect(switched.searchParams.get("post_logout_redirect_uri")).toBe(
      appOrigin + "/auth/logged-out",
    );
    const state = switched.searchParams.get("state");
    expect((await send("/tps-report")).status).toBe(403);
    const back = await send("/auth/logged-out?state=" + state);
    expect(back.status).toBe(303);
    expect(back.headers.get("Location")).toBe(appOrigin + "/login?fresh=1");
    for (const forged of [
      "state=login",
      "state=" + encodeURIComponent("https://foreign.example/"),
      `state=${state}&state=${state}`,
    ]) {
      const signedOut = await send("/auth/logged-out?" + forged);
      expect(signedOut.status).toBe(200);
      expect(await signedOut.text()).toContain("Signed out");
    }
  } finally {
    logged.mockRestore();
    await local.dispose();
  }
}, 30000);

test("GET /login starts at most 30 sign-ins a minute per network: the 31st gets 429 and writes nothing, another network is unaffected, and a minute later the first starts again", async () => {
  const local = await pageFixture("oidc-person");
  const protocol = await protocolFixture(local.config);
  const send = browser(
    appFor({ ...local.config, authFetch: protocol.transport }),
  );
  const from = (client: string) => ({
    "X-Forwarded-For": `${client}, 203.0.113.1`,
  });
  const flows = async () =>
    (
      await local.db.query<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM milton_app.flow`,
      )
    )[0]!.n;
  // The gate refills a token every 2 seconds of Date.now(), so the clock
  // stands still until the minute passes: otherwise a run slowed past 2
  // seconds before the 31st start would let it through.
  const start = Date.now();
  setSystemTime(new Date(start));
  try {
    for (let n = 1; n <= 30; n++) {
      expect(
        (await send("/login", undefined, from("198.51.100.7"))).status,
      ).toBe(303);
      expect(await flows()).toBe(n);
    }
    const refused = await send("/login", undefined, from("198.51.100.7"));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await refused.text()).toContain(
      "Too many attempts. Wait a minute and try again.",
    );
    expect(await flows()).toBe(30);
    expect((await send("/login", undefined, from("198.51.100.8"))).status).toBe(
      303,
    );
    expect(await flows()).toBe(31);
    setSystemTime(new Date(start + 60_000));
    expect((await send("/login", undefined, from("198.51.100.7"))).status).toBe(
      303,
    );
    expect(await flows()).toBe(32);
  } finally {
    setSystemTime();
    await local.dispose();
  }
});
