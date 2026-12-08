import { describe, expect, spyOn, test } from "bun:test";
import type pg from "pg";
import { format } from "node:util";
import { readConfig } from "../src/config.ts";
import { fixtureConfig } from "./fixture-config.ts";

test("the mail step's limits are one check, shared by the request guard", async () => {
  const { mailRecipientFits, mailLinkFits, verificationLinkFits } =
    await import("../src/mail.ts");
  const address = (n: number) => "e".repeat(n - 12) + "@example.com";
  expect(mailRecipientFits("")).toBe(false);
  expect(mailRecipientFits(address(320))).toBe(true);
  expect(mailRecipientFits(address(321))).toBe(false);
  // Native stores the address lowercased, and İ lowercases to two units.
  expect(mailRecipientFits("İ".repeat(200) + "@example.com")).toBe(false);
  // One İ at the limit: 320 units as sent, 321 lowercased.
  expect(mailRecipientFits("İ" + "a".repeat(307) + "@example.com")).toBe(false);
  // Measured as the message carries the link: parsed, so `'` is `%27`.
  const link = (n: number, fill = "a") =>
    "https://auth.meetmilton.com/api/auth/verify-email?token=" + fill.repeat(n);
  const head = link(0).length;
  expect(mailLinkFits(link(8192 - head))).toBe(true);
  expect(mailLinkFits(link(8193 - head))).toBe(false);
  expect(mailLinkFits(link(2712, "'"))).toBe(true);
  expect(mailLinkFits(link(2713, "'"))).toBe(false);
  expect(mailLinkFits("not a url")).toBe(false);
  // A callback is measured inside the link native builds around it, with
  // the token of the address it goes to (the longest address when unknown).
  const callback = (n: number) =>
    "https://auth.meetmilton.com/security?" + "'".repeat(n);
  expect(await verificationLinkFits(callback(2600), "a@example.com")).toBe(
    true,
  );
  expect(await verificationLinkFits(callback(2700), "a@example.com")).toBe(
    false,
  );
  let n = 2600;
  while (await verificationLinkFits(callback(n + 1), "a@example.com")) n++;
  expect(await verificationLinkFits(callback(n))).toBe(false);
  // With no address yet, the longest token any address the mail step takes
  // can give: a callback that fits then fits every such address.
  let m = 1000;
  while (await verificationLinkFits(callback(m + 1))) m++;
  for (const unit of ["e", "é", "字", "😀", "i̇", "\u0001", "\ud800"]) {
    const units = 320 - 12;
    const local = unit.repeat(Math.floor(units / unit.length));
    expect([
      unit,
      await verificationLinkFits(callback(m), local + "@example.com"),
    ]).toEqual([unit, true]);
  }
  // The default itself: the longest token any address the mail step takes.
  expect(await verificationLinkFits(callback(m), "\u0001".repeat(320))).toBe(
    true,
  );
});

test("verificationLinkFits short-circuits short well-formed callbacks without signing while preserving surrogate, email, and length checks", async () => {
  const { verificationLinkFits } = await import("../src/mail.ts");
  const { createEmailVerificationToken } = await import("better-auth/api");
  let signCalls = 0;
  const countingSignToken: typeof createEmailVerificationToken = (...args) => {
    signCalls++;
    return createEmailVerificationToken(...args);
  };

  // Valid short callbacks (<= 500 UTF-16 units) with valid or default email
  // return true in O(1) without calling signToken.
  for (const [callbackURL, email] of [
    ["", undefined],
    ["/security", "person@example.com"],
    ["a".repeat(500), undefined],
    ["字".repeat(500), "person@example.com"],
    ["🔒".repeat(250), undefined],
  ] as const) {
    expect(
      await verificationLinkFits(callbackURL, email, countingSignToken),
    ).toBe(true);
  }
  expect(signCalls).toBe(0);

  // Lone UTF-16 surrogate must NOT short-circuit and must still throw URIError.
  await expect(
    verificationLinkFits("\uD800", "person@example.com", countingSignToken),
  ).rejects.toThrow(URIError);
  expect(signCalls).toBe(1);

  // Invalid or oversized email must NOT short-circuit to true.
  signCalls = 0;
  expect(await verificationLinkFits("/security", "", countingSignToken)).toBe(
    true,
  );
  expect(signCalls).toBe(1);
  expect(
    await verificationLinkFits(
      "/security",
      "İ" + "a".repeat(307) + "@example.com",
      countingSignToken,
    ),
  ).toBe(true);
  expect(signCalls).toBe(2);
  expect(
    await verificationLinkFits(
      "/security",
      "a".repeat(7000) + "@example.com",
      countingSignToken,
    ),
  ).toBe(false);
  expect(signCalls).toBe(3);

  // Callback > 500 chars runs signToken; returns true when fitting and false
  // when the resulting verification link exceeds 8,192 chars.
  signCalls = 0;
  expect(
    await verificationLinkFits(
      "https://auth.meetmilton.com/security?" + "a".repeat(464),
      "person@example.com",
      countingSignToken,
    ),
  ).toBe(true);
  expect(signCalls).toBe(1);
  expect(
    await verificationLinkFits(
      "https://auth.meetmilton.com/security?" + "'".repeat(2700),
      "person@example.com",
      countingSignToken,
    ),
  ).toBe(false);
  expect(signCalls).toBe(2);
});

test("the mail step itself refuses a recipient or link past its limits", async () => {
  const { stashMail } = await import("../src/mail.ts");
  const { createEmailVerificationToken } = await import("better-auth/api");
  const attempt = async (email: string, linkLength: number) => {
    const user = {
      id: "fictional-user",
      email,
      miltonIdentityIncarnation: "f:1",
      miltonSecurityGeneration: "f:1",
    };
    const s = {
      users: new Map([[user.id, user]]),
    } as unknown as import("../src/adapter.ts").RequestState;
    const token = await createEmailVerificationToken(
      "fictional-secret",
      email,
      undefined,
      3600,
      { userId: user.id },
    );
    const head = `https://auth.meetmilton.com/api/auth/verify-email?token=${token}&callbackURL=`;
    stashMail(s, {
      user,
      url: head + "a".repeat(linkLength - head.length),
      token,
      kind: "verify",
    });
    return s.mail ? "mailed" : s.mailFault ? "refused" : "none";
  };
  const address = (n: number) => "e".repeat(n - 12) + "@example.com";
  expect(await attempt(address(320), 8192)).toBe("mailed");
  expect(await attempt(address(321), 8192)).toBe("refused");
  expect(await attempt(address(320), 8193)).toBe("refused");
});

describe("auth mail queueing", () => {
  type State = import("../src/adapter.ts").RequestState;
  // A pool that records each statement; take_rate admits three per key.
  const queue = () => {
    const calls: { text: string; values: unknown[] }[] = [];
    const hits = new Map<unknown, number>();
    const pool = {
      query: async (text: string, values: unknown[] = []) => {
        calls.push({ text, values });
        if (!text.includes("take_rate")) return { rows: [] };
        hits.set(values[0], (hits.get(values[0]) ?? 0) + 1);
        return { rows: [{ allowed: hits.get(values[0])! <= 3 }] };
      },
    } as unknown as import("pg").Pool;
    // Per accept_mail call: whether it queued a message (a payload).
    const queued = () =>
      calls
        .filter((c) => c.text.includes("accept_mail"))
        .map((c) => c.values[6] !== null);
    return { pool, calls, queued };
  };
  const state = (to?: string, kind: "verify" | "reset" = "reset"): State => ({
    path: "/request-password-reset",
    cleanupPath: false,
    revokePath: false,
    users: new Map(),
    credentials: new Map(),
    admissions: new Map(),
    ...(to
      ? {
          mail: {
            kind,
            to,
            url: "https://auth.meetmilton.com/api/auth/reset-password/fictional",
            user: "fictional-user",
            incarnation: "fictional-incarnation",
            generation: "fictional-generation",
            proofExpiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        }
      : {}),
  });

  test("mail domain lookup: MX, null MX, A/AAAA fallback, and fail open", async () => {
    const { mailDomain } = await import("../src/mail-domain.ts");
    type Resolver = import("../src/mail-domain.ts").MailResolver;
    // A string answer is the resolver error code it throws.
    const answer = (v: unknown) => async () => {
      if (typeof v === "string") throw Object.assign(new Error(v), { code: v });
      return v;
    };
    const resolver = (mx: unknown, a: unknown = "ENODATA", aaaa = a) =>
      ({
        resolveMx: answer(mx),
        resolve4: answer(a),
        resolve6: answer(aaaa),
        cancel: () => {},
      }) as unknown as Resolver;
    const mx = (exchange: string) => [{ exchange, priority: 0 }];
    const cases: [Resolver, import("../src/mail-domain.ts").MailDomain][] = [
      [resolver(mx("mx.example.com")), "deliverable"],
      [resolver(mx("")), "undeliverable"],
      [resolver(mx(".")), "undeliverable"],
      [resolver("ENOTFOUND"), "undeliverable"],
      [resolver("ENODATA", ["192.0.2.1"], "ENODATA"), "deliverable"],
      [resolver("ENODATA", "ENODATA", ["2001:db8::1"]), "deliverable"],
      [resolver("ENODATA"), "undeliverable"],
      [resolver("ESERVFAIL"), "unknown"],
      [resolver("ETIMEOUT"), "unknown"],
      [resolver("ECONNREFUSED"), "unknown"],
      [resolver("ENODATA", "ESERVFAIL", "ENODATA"), "unknown"],
    ];
    for (const [r, expected] of cases)
      expect(await mailDomain("example.com", r)).toBe(expected);
    // A lookup that never answers is cancelled at the deadline and sends.
    let cancelled = false;
    const hang = {
      resolveMx: () => new Promise(() => {}),
      cancel: () => {
        cancelled = true;
      },
    } as unknown as Resolver;
    expect(await mailDomain("example.com", hang, 20)).toBe("unknown");
    expect(cancelled).toBe(true);
    expect(await mailDomain("", resolver(mx("")))).toBe("unknown");
  });

  test("mail to an undeliverable domain commits the no-op receipt, logging only a domain digest", async () => {
    const { acceptMail } = await import("../src/mail.ts");
    const { domainDigest } = await import("../src/mail-domain.ts");
    const config = fixtureConfig();
    const { pool, queued } = queue();
    const looked: string[] = [];
    const domain = async (d: string) => {
      looked.push(d);
      return d === "no-mail.example"
        ? ("undeliverable" as const)
        : d === "dns-down.example"
          ? ("unknown" as const)
          : ("deliverable" as const);
    };
    const logs: unknown[][] = [];
    const log = spyOn(console, "log").mockImplementation((...a) => {
      logs.push(a);
    });
    try {
      await acceptMail(pool, config, state("person@No-Mail.example."), {
        domain,
      });
      // An unknown address still looks its domain up, so both take as long.
      await acceptMail(pool, config, state(), {
        domain,
        requested: "nobody@no-mail.example",
      });
      await acceptMail(pool, config, state("person@example.com"), { domain });
      // DNS failing answers "unknown": the message is sent.
      await acceptMail(pool, config, state("person@dns-down.example"), {
        domain,
      });
      await acceptMail(pool, config, state("e2e@milton-test.invalid"), {
        domain,
      });
    } finally {
      log.mockRestore();
    }
    expect(queued()).toEqual([false, false, true, true, false]);
    expect(looked).toEqual([
      "no-mail.example",
      "no-mail.example",
      "example.com",
      "dns-down.example",
    ]);
    expect(logs.map((l) => JSON.parse(String(l[0])))).toEqual([
      {
        message: "auth_mail_skipped",
        reason: "undeliverable_domain",
        kind: "reset",
        domain: domainDigest("no-mail.example"),
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain("no-mail");
  });

  test("each address gets at most 3 messages of a kind an hour; the fourth commits the no-op receipt", async () => {
    const { acceptMail } = await import("../src/mail.ts");
    const config = fixtureConfig();
    const { pool, calls, queued } = queue();
    const domain = async () => "deliverable" as const;
    const logs: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    try {
      for (const to of [
        "person@example.com",
        "Person@Example.com",
        "person@example.com",
        "person@example.com",
      ])
        await acceptMail(pool, config, state(to), { domain });
      await acceptMail(pool, config, state("person@example.com", "verify"), {
        domain,
      });
    } finally {
      log.mockRestore();
    }
    // The verify message has its own bucket.
    expect(queued()).toEqual([true, true, true, false, true]);
    const takes = calls.filter((c) => c.text.includes("take_rate"));
    expect(takes.map((c) => c.values.slice(1))).toEqual(
      Array(5).fill([3600, 3]),
    );
    const keys = takes.map((c) => c.values[0]);
    expect(new Set(keys.slice(0, 4)).size).toBe(1);
    expect(keys[4]).not.toBe(keys[0]);
    expect(String(keys[0])).toMatch(/^[0-9a-f]{64}$/);
    expect(logs.map((l) => JSON.parse(l))).toEqual([
      { message: "auth_mail_skipped", reason: "account_cap", kind: "reset" },
    ]);
    expect(logs.join()).not.toContain("person");
  });

  test("requests that send nothing never spend an address's bucket", async () => {
    const { acceptMail } = await import("../src/mail.ts");
    const config = fixtureConfig();
    const { pool, calls, queued } = queue();
    const domain = async () => "deliverable" as const;
    // Before the account exists: verification asks native sends nothing for.
    for (let n = 0; n < 5; n++)
      await acceptMail(pool, config, state(), {
        domain,
        kind: "verify",
        requested: "new@example.com",
      });
    // Its first real message still goes out.
    await acceptMail(pool, config, state("new@example.com", "verify"), {
      domain,
    });
    expect(queued()).toEqual([false, false, false, false, false, true]);
    const keys = calls
      .filter((c) => c.text.includes("take_rate"))
      .map((c) => c.values[0]);
    // The no-mail takes share one key that is not the address's own.
    expect(new Set(keys.slice(0, 5)).size).toBe(1);
    expect(keys[5]).not.toBe(keys[0]);
  });

  test("every generic outcome runs the same acceptance statements", async () => {
    const { acceptMail } = await import("../src/mail.ts");
    const config = fixtureConfig();
    const domain = async (d: string) =>
      d === "no-mail.example"
        ? ("undeliverable" as const)
        : ("deliverable" as const);
    const sequence = async (
      run: (pool: import("pg").Pool) => Promise<void>,
    ) => {
      const { pool, calls } = queue();
      await run(pool);
      return calls.map((c) => c.text);
    };
    const quiet = spyOn(console, "log").mockImplementation(() => {});
    const outcomes: Record<string, string[]> = {};
    try {
      const reset = { domain, kind: "reset" as const };
      outcomes.sent = await sequence((pool) =>
        acceptMail(pool, config, state("person@example.com"), reset),
      );
      outcomes.capped = await sequence(async (pool) => {
        for (let n = 0; n < 4; n++)
          await acceptMail(pool, config, state("person@example.com"), reset);
      }).then((all) => all.slice(-2));
      // No account, or one native sends nothing for (verified, social-only).
      outcomes.unknown = await sequence((pool) =>
        acceptMail(pool, config, state(), {
          ...reset,
          requested: "nobody@example.com",
        }),
      );
      outcomes.undeliverable = await sequence((pool) =>
        acceptMail(pool, config, state("person@no-mail.example"), reset),
      );
      outcomes.reserved = await sequence((pool) =>
        acceptMail(pool, config, state("e2e@milton-test.invalid"), reset),
      );
    } finally {
      quiet.mockRestore();
    }
    for (const statements of Object.values(outcomes))
      expect(statements).toEqual(outcomes.sent!);
    expect(
      outcomes.sent!.map((t) => t.match(/milton_guard\.\w+/)?.[0]),
    ).toEqual(["milton_guard.take_rate", "milton_guard.accept_mail"]);
  });

  test("at most four requests hold a native slot, and a slow domain lookup holds none", async () => {
    const { createProvider } = await import("../src/provider.ts");
    const pool = {
      on: () => pool,
      query: async (text: string) =>
        text.includes("with g as")
          ? { rows: [{ allowed: [true, true] }] }
          : { rows: [] },
    } as unknown as import("pg").Pool;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let lookups = 0;
    const service = createProvider(fixtureConfig(), {
      pool,
      boundaries: {
        mailDomain: async () => (lookups++, await held, "deliverable"),
      },
    });
    // Native answers at once; each reset then waits on its lookup.
    service.provider.handler = async () => Response.json({ status: true });
    const call = (path: string, method = "POST") =>
      service.handler(
        new Request("https://auth.meetmilton.com/api/auth" + path, {
          method,
          headers: {
            origin: "https://auth.meetmilton.com",
            ...(method === "POST"
              ? { "content-type": "application/json" }
              : {}),
          },
          ...(method === "POST"
            ? { body: JSON.stringify({ email: "person@slow.example" }) }
            : {}),
        }),
        "127.0.0.1",
      );
    // Five resets in turn, each started once the one before is in its lookup.
    const waiting: Promise<Response>[] = [];
    for (let n = 1; n <= 5; n++) {
      waiting.push(call("/request-password-reset"));
      while (lookups < n) await new Promise((r) => setTimeout(r, 1));
    }
    expect((await call("/ok", "GET")).status).toBe(200);
    release();
    for (const r of await Promise.all(waiting)) expect(r.status).toBe(200);
    // Four requests inside native hold every slot: a fifth is refused at
    // once, or, without the cap, reaches native.
    let entered = 0;
    let free = () => {};
    const busy = new Promise<void>((r) => (free = r));
    let fourIn = () => {};
    const four = new Promise<void>((r) => (fourIn = r));
    let fifthIn = (_: string) => {};
    const fifthInNative = new Promise<string>((r) => (fifthIn = r));
    service.provider.handler = async () => {
      entered++;
      if (entered === 4) fourIn();
      if (entered === 5) fifthIn("reached native");
      await busy;
      return Response.json({ status: true });
    };
    const inside = [1, 2, 3, 4].map(() => call("/ok", "GET"));
    await four;
    const fifth = await Promise.race([
      call("/ok", "GET").then(
        async (r) => r.status + " " + (await r.json()).error,
      ),
      fifthInNative,
    ]);
    free();
    expect(fifth).toBe("429 busy_retry");
    for (const r of await Promise.all(inside)) expect(r.status).toBe(200);
  });

  test("delivery logs one line per failed or throttled send, none for a sent one", async () => {
    const { acceptMail, deliverMail } = await import("../src/mail.ts");
    const { pauseLine, problemLine } = await import("../src/mail-log.ts");
    const config = fixtureConfig();
    const accepted = queue();
    await acceptMail(accepted.pool, config, state("person@example.com"), {
      domain: async () => "deliverable",
    });
    const [id, kind, user, incarnation, generation, proof, payload] =
      accepted.calls.find((c) => c.text.includes("accept_mail"))!
        .values as string[];
    const job = {
      state: "pending",
      id,
      lease: "fictional-lease",
      kind,
      origin_user: user,
      incarnation,
      generation,
      proof_expires_at: new Date(proof!),
      expires_at: new Date(Date.now() + 900000),
    };
    // Claims hand out each job once; an unreadable payload fails to open.
    const jobs = [
      { ...job, payload },
      { ...job, payload: "$ba$1$unreadable" },
      { ...job, payload },
    ];
    const pool = {
      query: async (text: string) =>
        text.includes("claim_mail")
          ? { rows: jobs.length ? [jobs.shift()] : [] }
          : { rows: [{ done: true }] },
    } as unknown as import("pg").Pool;
    const statuses = [200, 429];
    const logs: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    try {
      // The 429 asks for an hour's pause.
      const counts = await deliverMail(pool, config, async () => {
        const status = statuses.shift()!;
        return new Response(null, {
          status,
          headers: status === 429 ? { "retry-after": "3600" } : {},
        });
      });
      expect(counts).toEqual({
        claimed: 3,
        sent: 1,
        retry: 0,
        failed: 1,
        throttled: 1,
      });
    } finally {
      log.mockRestore();
    }
    expect(logs).toEqual([
      problemLine("failed"),
      problemLine("throttled"),
      pauseLine(3600),
    ]);
  });

  test("auth mail replies to the support address; the text is unchanged", async () => {
    const { acceptMail, openMail } = await import("../src/mail.ts");
    const env = Object.fromEntries(
      Object.entries(fixtureConfig()).map(([k, v]) => [k, String(v)]),
    );
    delete env.AUTH_MAIL_REPLY_TO;
    expect(readConfig(env).AUTH_MAIL_REPLY_TO).toBe("support@meetmilton.com");
    expect(
      readConfig({ ...env, AUTH_MAIL_REPLY_TO: "help@meetmilton.com" })
        .AUTH_MAIL_REPLY_TO,
    ).toBe("help@meetmilton.com");
    for (const bad of ["", "support", "support@meetmilton.com, x@evil.example"])
      expect(() => readConfig({ ...env, AUTH_MAIL_REPLY_TO: bad })).toThrow(
        "invalid_auth_configuration",
      );
    const config = fixtureConfig();
    const { pool, calls } = queue();
    const s = state("person@example.com");
    await acceptMail(pool, config, s, { domain: async () => "deliverable" });
    const [id, kind, user, incarnation, generation, proof, payload] =
      calls.find((c) => c.text.includes("accept_mail"))!.values as string[];
    const message = await openMail(config.AUTH_SECRET, {
      state: "pending",
      id: id!,
      lease: "fictional-lease",
      kind: kind as "reset",
      origin_user: user!,
      incarnation: incarnation!,
      generation: generation!,
      proof_expires_at: new Date(proof!),
      expires_at: new Date(Date.now() + 900000),
      payload: payload!,
    });
    expect(message).toEqual({
      from: "Milton <auth@notifications.meetmilton.com>",
      to: ["person@example.com"],
      reply_to: "support@meetmilton.com",
      subject: "Reset your Milton password",
      text: `Set a new password: ${s.mail!.url}\n\nIf you did not request this, ignore this message.`,
    });
  });

  test("openMail accepts copy, key-order, reply_to omission, and valid tags while rejecting tampered bindings and unsafe Resend fields", async () => {
    const { makeSignature, symmetricEncrypt } =
      await import("better-auth/crypto");
    const { openMail } = await import("../src/mail.ts");
    const { isAllowedMailFromAddress } = await import("../src/config.ts");

    expect(isAllowedMailFromAddress("auth@notifications.meetmilton.com")).toBe(
      true,
    );
    for (const badFrom of [
      "",
      "auth@meetmilton.com",
      "auth@evil.example",
      "auth@notifications.meetmilton.com.evil.example",
      "auth@xnotifications.meetmilton.com",
      "@notifications.meetmilton.com",
      "a b@notifications.meetmilton.com",
    ])
      expect(isAllowedMailFromAddress(badFrom)).toBe(false);

    const config = fixtureConfig();
    const mailKey = {
      currentVersion: 1,
      keys: new Map([
        [1, await makeSignature("milton auth mail v1", config.AUTH_SECRET)],
      ]),
    };
    const proofDate = new Date(Date.now() + 3600000);
    const baseJob = {
      state: "pending",
      id: "00000000-0000-4000-8000-000000000001",
      lease: "fictional-lease",
      kind: "verify" as const,
      origin_user: "fictional-user",
      incarnation: "fictional-incarnation",
      generation: "fictional-generation",
      proof_expires_at: proofDate,
      expires_at: new Date(Date.now() + 900000),
    };
    const baseUrl =
      "https://auth.meetmilton.com/api/auth/verify-email?token=fictional-token&callbackURL=%2Fsecurity";
    const baseEnvelope = () => ({
      version: 1,
      id: baseJob.id,
      kind: baseJob.kind,
      to: "person@example.com",
      url: baseUrl,
      user: baseJob.origin_user,
      incarnation: baseJob.incarnation,
      generation: baseJob.generation,
      proofExpiresAt: proofDate.toISOString(),
      body: {
        from: "Milton <auth@notifications.meetmilton.com>",
        to: ["person@example.com"],
        reply_to: "support@meetmilton.com",
        subject: "Verify your Milton email",
        text: `Verify your email: ${baseUrl}\n\nIf you did not request this, ignore this message.`,
      },
    });
    const seal = async (
      rawJson: string,
      jobOverride: Partial<typeof baseJob> = {},
    ) =>
      openMail(config.AUTH_SECRET, {
        ...baseJob,
        ...jobOverride,
        payload: await symmetricEncrypt({ key: mailKey, data: rawJson }),
      });

    // Positive: modified subject, modified text (still containing url), reordered keys, omitted reply_to, valid tags.
    const customBody = {
      text: `New rolling-deploy copy with link ${baseUrl} inside.`,
      tags: [
        { name: "kind", value: "verify" },
        { name: "template_v2", value: "rollout-1" },
      ],
      subject: "Confirm your Milton email address",
      to: ["person@example.com"],
      from: "Milton Support <noreply@notifications.meetmilton.com>",
    };
    const openedCustom = await seal(
      JSON.stringify({ ...baseEnvelope(), body: customBody }),
    );
    expect(openedCustom).toEqual(customBody);
    expect(Object.keys(openedCustom)).toEqual(Object.keys(customBody));
    expect("reply_to" in openedCustom).toBe(false);

    // Positive: empty tags array is allowed.
    const emptyTagsBody = { ...baseEnvelope().body, tags: [] };
    expect(
      await seal(JSON.stringify({ ...baseEnvelope(), body: emptyTagsBody })),
    ).toEqual(emptyTagsBody);

    const expectBindingRefusal = async (
      label: string,
      rawJson: string,
      jobOverride: Partial<typeof baseJob> = {},
    ) => {
      let caught: unknown;
      try {
        await seal(rawJson, jobOverride);
      } catch (error) {
        caught = error;
      }
      expect([
        label,
        caught instanceof Error ? caught.name : typeof caught,
        caught instanceof Error ? caught.message : caught,
      ]).toEqual([label, "Error", "invalid_mail_binding"]);
    };

    // Non-object top-level payloads refuse with invalid_mail_payload.
    for (const rawPayload of ["null", "[]", '"string"', "42"])
      await expect(seal(rawPayload)).rejects.toThrow("invalid_mail_payload");

    // Forbidden Resend keys and unknown keys (including __proto__).
    for (const [key, value] of [
      ["cc", ["spy@evil.example"]],
      ["bcc", ["spy@evil.example"]],
      ["html", `<a href="${baseUrl}">verify</a>`],
      ["headers", { "X-Evil": "1" }],
      ["attachments", [{ filename: "a.txt", content: "QQ==" }]],
      ["scheduled_at", "2026-12-31T00:00:00Z"],
      ["unknown_field", "x"],
    ] as const) {
      const env = baseEnvelope();
      await expectBindingRefusal(
        `forbidden-key:${key}`,
        JSON.stringify({ ...env, body: { ...env.body, [key]: value } }),
      );
    }
    const envForProto = baseEnvelope();
    const protoBodyJson = JSON.stringify(envForProto.body).replace(
      /\}$/,
      ',"__proto__":{"polluted":true}}',
    );
    await expectBindingRefusal(
      "forbidden-key:__proto__",
      JSON.stringify({ ...envForProto, body: "__REPLACE__" }).replace(
        '"__REPLACE__"',
        protoBodyJson,
      ),
    );

    // Non-plain body values.
    for (const [label, bodyValue] of [
      ["body:null", null],
      ["body:array", []],
      ["body:string", "raw"],
      ["body:number", 7],
    ] as const)
      await expectBindingRefusal(
        label,
        JSON.stringify({ ...baseEnvelope(), body: bodyValue }),
      );

    // Unsafe `from`: RFC 5322 injection, disallowed domain, invalid syntax, oversized.
    for (const badFrom of [
      "attacker@evil.com, Milton <noreply@notifications.meetmilton.com>",
      "Milton <auth@notifications.meetmilton.com>, attacker@evil.com",
      '"Milton" <auth@notifications.meetmilton.com>',
      "Milton; <auth@notifications.meetmilton.com>",
      "Milton\\ <auth@notifications.meetmilton.com>",
      "Milton\r\n <auth@notifications.meetmilton.com>",
      "Milton <auth@meetmilton.com>",
      "Milton <auth@evil.example>",
      "Milton <auth@notifications.meetmilton.com.evil.example>",
      "Milton <auth@xnotifications.meetmilton.com>",
      "Milton <@notifications.meetmilton.com>",
      "auth@notifications.meetmilton.com",
      `${"M".repeat(65)} <auth@notifications.meetmilton.com>`,
      `Milton <${"a".repeat(380)}@notifications.meetmilton.com>`,
      "",
    ]) {
      const env = baseEnvelope();
      await expectBindingRefusal(
        `bad-from:${badFrom.slice(0, 32)}`,
        JSON.stringify({ ...env, body: { ...env.body, from: badFrom } }),
      );
    }

    // Invalid `reply_to`: empty string, bare CR/LF/NUL, oversized, non-string.
    for (const [label, badReplyTo] of [
      ["reply_to:empty", ""],
      ["reply_to:cr", "support@meetmilton.com\r"],
      ["reply_to:lf", "support@meetmilton.com\nBcc: spy@evil.example"],
      ["reply_to:nul", "support@meetmilton.com\0"],
      ["reply_to:long", `${"a".repeat(240)}@meetmilton.com`],
      ["reply_to:null", null],
      ["reply_to:array", ["support@meetmilton.com"]],
    ] as const) {
      const env = baseEnvelope();
      await expectBindingRefusal(
        label,
        JSON.stringify({ ...env, body: { ...env.body, reply_to: badReplyTo } }),
      );
    }

    // Invalid `subject`: empty, oversized, bare CR/LF/NUL, non-string.
    for (const [label, badSubject] of [
      ["subject:empty", ""],
      ["subject:long", "a".repeat(257)],
      ["subject:cr", "Verify\r"],
      ["subject:lf", "Verify\nBcc: spy@evil.example"],
      ["subject:nul", "Verify\0"],
      ["subject:number", 123],
    ] as const) {
      const env = baseEnvelope();
      await expectBindingRefusal(
        label,
        JSON.stringify({ ...env, body: { ...env.body, subject: badSubject } }),
      );
    }

    // Invalid `to`: mismatched, extra recipient, empty, non-array.
    for (const [label, badTo] of [
      ["to:mismatch", ["other@example.com"]],
      ["to:two", ["person@example.com", "other@example.com"]],
      ["to:empty", []],
      ["to:string", "person@example.com"],
    ] as const) {
      const env = baseEnvelope();
      await expectBindingRefusal(
        label,
        JSON.stringify({ ...env, body: { ...env.body, to: badTo } }),
      );
    }

    // Invalid `text`: missing url, empty, oversized, non-string.
    for (const [label, badText] of [
      [
        "text:missing-url",
        "Verify your email: https://auth.meetmilton.com/other",
      ],
      ["text:empty", ""],
      ["text:long", `${baseUrl} ${"a".repeat(16384)}`],
      ["text:null", null],
    ] as const) {
      const env = baseEnvelope();
      await expectBindingRefusal(
        label,
        JSON.stringify({ ...env, body: { ...env.body, text: badText } }),
      );
    }

    // Invalid `tags`: non-array, > 20 items, bad elements, extra/missing keys, bad chars.
    for (const [label, badTags] of [
      ["tags:null", null],
      ["tags:object", { name: "a", value: "b" }],
      [
        "tags:too-many",
        Array.from({ length: 21 }, (_, idx) => ({
          name: `k${idx}`,
          value: "v",
        })),
      ],
      ["tags:null-elem", [null]],
      ["tags:array-elem", [[]]],
      ["tags:missing-value", [{ name: "kind" }]],
      ["tags:extra-key", [{ name: "kind", value: "verify", extra: "1" }]],
      ["tags:empty-name", [{ name: "", value: "verify" }]],
      ["tags:space", [{ name: "bad name", value: "verify" }]],
      ["tags:newline", [{ name: "kind", value: "verify\n" }]],
      ["tags:overlong", [{ name: "a".repeat(257), value: "v" }]],
    ] as const) {
      const env = baseEnvelope();
      await expectBindingRefusal(
        label,
        JSON.stringify({ ...env, body: { ...env.body, tags: badTags } }),
      );
    }

    // Malformed m.url (must throw invalid_mail_binding, NEVER TypeError), wrong origin, bad m.to.
    for (const [label, patch] of [
      ["url:malformed", { url: "not a url" }],
      ["url:bad-scheme", { url: "://broken" }],
      ["url:non-string", { url: 42 }],
      [
        "url:wrong-origin",
        {
          url: "https://evil.example/api/auth/verify-email?token=fictional",
        },
      ],
      [
        "url:overlong",
        {
          url: `https://auth.meetmilton.com/api/auth/verify-email?token=${"a".repeat(8200)}`,
        },
      ],
      ["to:empty", { to: "" }],
      ["to:non-string", { to: 123 }],
      ["to:overlong", { to: `${"a".repeat(310)}@example.com` }],
    ] as const) {
      const env = { ...baseEnvelope(), ...patch };
      env.body = {
        ...env.body,
        to: [env.to as string],
        text: `Link: ${String(env.url)}`,
      };
      await expectBindingRefusal(label, JSON.stringify(env));
    }

    // Swapped row bindings on every single bound column.
    for (const [label, patch] of [
      ["row:version", { version: 2 }],
      ["row:id", { id: "00000000-0000-4000-8000-000000000099" }],
      ["row:kind", { kind: "reset" }],
      ["row:user", { user: "other-user" }],
      ["row:incarnation", { incarnation: "other-incarnation" }],
      ["row:generation", { generation: "other-generation" }],
      [
        "row:proofExpiresAt",
        { proofExpiresAt: new Date(proofDate.getTime() + 1000).toISOString() },
      ],
    ] as const)
      await expectBindingRefusal(
        label,
        JSON.stringify({ ...baseEnvelope(), ...patch }),
      );
  });
});
