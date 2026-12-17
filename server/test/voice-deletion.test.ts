// Account deletion with voice: a person's request ends Stripe and stops;
// milton-finish, the purge's one caller, runs the worker's pre-erase before
// the account's rows are erased and its post-erase sweep after, each on
// record in milton_app.voice_purge, and a purge that fails stops the deletion
// before anything is erased. The worker runs in process over a stand-in
// Cloud Storage; fictional people and words only.
import { expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { appFor, browser, deletionFixture, operationIn } from "./auth-fixtures";
import type { VoicePurgeConfig } from "../src/config";
import { finishStalled, type FinishConfig } from "../scripts/finish";
import { createVoiceWorker } from "../src/voice/worker";
import { voiceStore } from "../src/voice/store";
import { WORKER_SECRET_HEADER } from "../src/voice/tasks";
import {
  fakeGcs,
  fakeProvider,
  fakeSummarizer,
  fakeTasks,
  PURGE_SECRET,
  WORKER_SECRET,
} from "./voice-fixtures";

async function voiceDeletion() {
  const fixture = await deletionFixture();
  const { local, userId } = fixture;
  const gcs = fakeGcs();
  const worker = createVoiceWorker(
    {
      storeDatabase: local.db,
      workerSecret: WORKER_SECRET,
      purgeSecret: PURGE_SECRET,
    },
    {
      gcs: gcs.client,
      tasks: fakeTasks().queue,
      provider: fakeProvider({ mic: [], system: [] }).provider,
      summarizer: fakeSummarizer(() => {
        throw new Error("not called");
      }).summarizer,
      // The wait for writes in flight taken at once; voice-api.test.ts
      // checks it.
      sleep: async () => {},
    },
  );
  // Every purge call, with whether the account's row still existed then.
  const calls: { phase: string; account: number }[] = [];
  // down: no answer. answers: replies given instead of the worker's.
  // before: run before each call reaches the worker.
  const state = {
    down: false,
    answers: [] as unknown[],
    before: undefined as ((phase: string) => Promise<void>) | undefined,
  };
  const voicePurge: VoicePurgeConfig = {
    url: "http://127.0.0.1:9",
    secret: PURGE_SECRET,
    async fetch(input, init) {
      if (state.down) throw new TypeError("fictional network failure");
      const { phase } = JSON.parse(String(init.body)) as { phase: string };
      calls.push({
        phase,
        account: (
          await local.db.query(sql`SELECT 1 FROM users WHERE id=${userId}`)
        ).length,
      });
      await state.before?.(phase);
      const given = state.answers.shift();
      if (given === undefined) return worker(new Request(input, init));
      return Response.json(given);
    },
  };
  // A finalized recording's audio and an upload still open.
  const store = voiceStore(local.db, userId);
  const kept = crypto.randomUUID();
  const open = crypto.randomUUID();
  for (const id of [kept, open]) {
    const object = `staging/${userId}/${id}/mic.flac`;
    await store.createRecording({
      id,
      capture_mode: "mic_only",
      recorded_at: new Date("2026-12-01T17:00:00Z"),
      tracks: [{ role: "mic", object, bytes: 100 }],
    });
    const uri = await gcs.client.createUploadSession(object, { size: 100 });
    await store.saveUploadSessions(id, [
      { role: "mic", object, bytes: 100, session_uri: uri },
    ]);
  }
  await store.finalize(kept, [
    {
      role: "mic",
      object: `audio/${userId}/${kept}/mic.flac`,
      bytes: 100,
      duration_ms: 2000,
    },
  ]);
  await gcs.client.write(
    `audio/${userId}/${kept}/mic.flac`,
    new Uint8Array(100),
  );
  await gcs.client.write(
    `stt-raw/${userId}/${kept}/mic-0.flac`,
    new Uint8Array(10),
  );
  await gcs.client.write(
    `staging/${userId}/${open}/mic.flac`,
    new Uint8Array(50),
  );
  const send = browser(appFor(local.config), fixture.jar);
  /** The person confirms the deletion: their request ends Stripe and
   * answers 202 without calling the worker. */
  const confirm = async () => {
    const operation = operationIn(await (await send("/account/delete")).text());
    return send("/account/delete", { operation, confirm: "delete my account" });
  };
  /** A milton-finish run, once the operation is old enough for it. */
  const finish = async (
    config: FinishConfig = { ...local.config, voicePurge },
  ) => {
    await local.db.query(
      sql`UPDATE milton_app.lifecycle SET created_at=least(created_at,now()-interval '11 minutes')`,
    );
    const { found, finished, failed } = await finishStalled(config);
    return { found, finished, failed };
  };
  const purgeRow = async () =>
    (
      await local.db.query<{ pre: boolean; purged: boolean }>(
        sql`SELECT pre_erased_at IS NOT NULL AS pre, storage_purged_at IS NOT NULL AS purged FROM milton_app.voice_purge`,
      )
    )[0];
  return {
    fixture,
    gcs,
    calls,
    state,
    send,
    confirm,
    finish,
    purgeRow,
    open,
    worker,
    userId,
  };
}

test("a person's request ends Stripe and answers 202 without the worker; milton-finish purges voice storage around the erase and records both steps", async () => {
  const { fixture, gcs, calls, confirm, finish, purgeRow, open } =
    await voiceDeletion();
  try {
    const before = await fixture.remains();
    const started = await confirm();
    expect(started.status).toBe(202);
    const page = await started.text();
    expect(page).toContain(
      "Milton finishes it on its own within about half an hour; you need do nothing more.",
    );
    expect(page).not.toContain("Retry deletion");
    expect(calls).toEqual([]);
    expect(await fixture.remains()).toEqual({ ...before, customer: null });
    expect(await finish()).toEqual({ found: 1, finished: 1, failed: 0 });
    expect(calls).toEqual([
      { phase: "pre-erase", account: 1 },
      { phase: "post-erase", account: 0 },
    ]);
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
    expect(gcs.objects.size).toBe(0);
    // The open upload was ended, so nothing more can land in it.
    const [session] = [...gcs.sessions.values()].filter((s) =>
      s.object.includes(open),
    );
    expect(session!.aborted).toBe(true);
    expect((await fixture.remains()).account).toBe(0);
    const [voice] = await fixture.local.db.query<{ n: number }>(
      sql`SELECT (SELECT count(*) FROM voice_accounts)+(SELECT count(*) FROM voice_recordings) AS n`,
    );
    expect(Number(voice!.n)).toBe(0);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("voice stops at the person's confirmation, before any milton-finish run: a queued stage takes no lease and a voice request is refused", async () => {
  const { fixture, confirm, worker, userId } = await voiceDeletion();
  try {
    const [queued] = await fixture.local.db.query<{
      id: string;
      stage_version: number;
      status: string;
    }>(
      sql`SELECT id,stage_version,status FROM voice_recordings WHERE user_id=${userId} AND finalized_at IS NOT NULL`,
    );
    expect(queued!.status).toBe("transcribing");
    expect((await confirm()).status).toBe(202);
    const task = await worker(
      new Request("http://worker.example/internal/voice/tasks/transcribe", {
        method: "POST",
        headers: {
          [WORKER_SECRET_HEADER]: WORKER_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: userId,
          recording_id: queued!.id,
          stage_version: Number(queued!.stage_version),
        }),
      }),
    );
    expect(await task.json()).toEqual({ status: "account_unavailable" });
    const [lease] = await fixture.local.db.query<{ lease_id: string | null }>(
      sql`SELECT lease_id FROM voice_recordings WHERE id=${queued!.id}`,
    );
    expect(lease!.lease_id).toBeNull();
    // No pre-erase ran: the account is not yet marked deleting.
    const [marked] = await fixture.local.db.query<{ deleting: boolean }>(
      sql`SELECT deleting FROM voice_accounts WHERE user_id=${userId}`,
    );
    expect(marked!.deleting).toBe(false);
    await expect(
      voiceStore(fixture.local.db, userId).settings(),
    ).rejects.toMatchObject({
      code: "account_unavailable",
    });
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("not finished is no error: the phase waits for the next run, one call a run, and nothing is logged", async () => {
  const { fixture, calls, state, confirm, finish, purgeRow } =
    await voiceDeletion();
  const errors = spyOn(console, "error");
  const others = [spyOn(console, "warn"), spyOn(console, "log")];
  try {
    expect((await confirm()).status).toBe(202);
    // A worker from before this change: { finished: false, more: true } and
    // { remaining: 0 } are not finished.
    state.answers = [{ finished: false, more: true }, { remaining: 0 }];
    expect(await finish()).toEqual({ found: 1, finished: 0, failed: 0 });
    expect(await finish()).toEqual({ found: 1, finished: 0, failed: 0 });
    expect(calls.map((c) => c.phase)).toEqual(["pre-erase", "pre-erase"]);
    expect(await purgeRow()).toEqual({ pre: false, purged: false });
    expect((await fixture.remains()).account).toBe(1);
    expect(await finish()).toEqual({ found: 1, finished: 1, failed: 0 });
    expect(errors).not.toHaveBeenCalled();
    for (const spy of others)
      for (const [line] of spy.mock.calls)
        expect(String(line)).not.toMatch(/ERROR|unexpected_error/);
  } finally {
    errors.mockRestore();
    for (const spy of others) spy.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("objects left after the erase: the post-erase answers not finished, so the deletion is incomplete, native cleanup waits and storage_purged_at stays null; the next run completes it", async () => {
  const { fixture, gcs, state, confirm, finish, purgeRow, userId } =
    await voiceDeletion();
  const native = async () =>
    (
      await fixture.local.db.query<{ app: string; native: string }>(
        sql`SELECT l.progress AS app,f.progress AS native FROM milton_app.lifecycle l JOIN milton_guard.fixture_operation f ON f.operation_id=l.operation_id::text`,
      )
    )[0];
  try {
    expect((await confirm()).status).toBe(202);
    // A late write found by the post-erase, which this run cannot delete.
    const late = `stt-raw/${userId}/${crypto.randomUUID()}/mic-0.flac`;
    state.before = async (phase) => {
      if (phase !== "post-erase") return;
      await gcs.client.write(late, new Uint8Array(10));
      gcs.limits.deletePrefix = 0;
    };
    expect(await finish()).toEqual({ found: 1, finished: 0, failed: 0 });
    expect((await fixture.remains()).account).toBe(0);
    expect(await purgeRow()).toEqual({ pre: true, purged: false });
    expect(await native()).toEqual({
      app: "writing-erased",
      native: "refused",
    });
    expect([...gcs.objects.keys()]).toEqual([late]);
    state.before = undefined;
    gcs.limits.deletePrefix = Number.POSITIVE_INFINITY;
    expect(await finish()).toEqual({ found: 1, finished: 1, failed: 0 });
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
    expect(await native()).toEqual({ app: "complete", native: "complete" });
    expect(gcs.objects.size).toBe(0);
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("a voice purge that fails stops the deletion before anything is erased, logged; the next run finishes it", async () => {
  const { fixture, gcs, calls, state, confirm, finish, purgeRow } =
    await voiceDeletion();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await confirm()).status).toBe(202);
    const before = await fixture.remains();
    state.down = true;
    expect(await finish()).toEqual({ found: 1, finished: 0, failed: 1 });
    expect(String(logged.mock.calls.at(-1)?.[0])).toContain(
      "voice_purge_unavailable",
    );
    expect(await fixture.remains()).toEqual(before);
    expect(await purgeRow()).toEqual({ pre: false, purged: false });
    expect(gcs.objects.size).toBe(3);
    state.down = false;
    expect(await finish()).toEqual({ found: 1, finished: 1, failed: 0 });
    expect(calls.map((c) => c.phase)).toEqual(["pre-erase", "post-erase"]);
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
    expect((await fixture.remains()).account).toBe(0);
    expect(gcs.objects.size).toBe(0);
  } finally {
    logged.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("deletion fails closed: no purge configured, a failed abort or a forged purge erases nothing", async () => {
  const { fixture, gcs, confirm, finish, purgeRow, worker, userId } =
    await voiceDeletion();
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await confirm()).status).toBe(202);
    const before = await fixture.remains();
    // The account touched voice: without the purge its deletion refuses.
    expect(await finish(fixture.local.config)).toEqual({
      found: 1,
      finished: 0,
      failed: 1,
    });
    expect(await fixture.remains()).toEqual(before);
    // A purge with the task secret, or naming no deletion, touches nothing.
    const purge = (secret: string, operationId: string) =>
      worker(
        new Request("http://worker.example/internal/voice/purge-user", {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}` },
          body: JSON.stringify({
            operation_id: operationId,
            user_id: userId,
            phase: "pre-erase",
          }),
        }),
      );
    expect((await purge(WORKER_SECRET, crypto.randomUUID())).status).toBe(401);
    expect((await purge(PURGE_SECRET, crypto.randomUUID())).status).toBe(403);
    expect(gcs.objects.size).toBe(3);
    // An upload that cannot be ended stops the deletion, its session kept.
    gcs.faults.abort = true;
    expect(await finish()).toEqual({ found: 1, finished: 0, failed: 1 });
    expect(await purgeRow()).toEqual({ pre: false, purged: false });
    expect(await fixture.remains()).toEqual(before);
    const [kept] = await fixture.local.db.query<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM voice_recordings WHERE upload_sessions IS NOT NULL`,
    );
    expect(Number(kept!.n)).toBe(1);
    gcs.faults.abort = false;
    expect(await finish()).toEqual({ found: 1, finished: 1, failed: 0 });
    expect((await fixture.remains()).account).toBe(0);
    expect(gcs.objects.size).toBe(0);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("an account that never used voice is deleted in the request without the worker; a voice row made before the erase stops it until milton-finish purges", async () => {
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  // No voice row: the request deletes it whole.
  const plain = await deletionFixture();
  try {
    const send = browser(appFor(plain.local.config), plain.jar);
    const operation = operationIn(await (await send("/account/delete")).text());
    const done = await send("/account/delete", {
      operation,
      confirm: "delete my account",
    });
    expect(done.status).toBe(200);
    expect((await plain.remains()).account).toBe(0);
  } finally {
    await plain.dispose();
  }
  // A voice row committed after the first check but before the erase (here
  // queued while Stripe's step holds the database): the erase's recheck,
  // under the account's lock, refuses; the retry stops after Stripe, and
  // milton-finish purges, then erases.
  const { fixture, calls, send, finish, purgeRow, userId } =
    await voiceDeletion();
  try {
    await fixture.local.db.query(
      sql`DELETE FROM voice_recordings WHERE user_id=${userId}`,
    );
    await fixture.local.db.query(
      sql`DELETE FROM voice_accounts WHERE user_id=${userId}`,
    );
    fixture.stripe.onDelete = async () => {
      void fixture.local.db.query(
        sql`INSERT INTO voice_accounts(user_id) VALUES(${userId}) ON CONFLICT DO NOTHING`,
      );
    };
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    expect((await send("/account/delete", confirm)).status).toBe(503);
    expect((await fixture.remains()).account).toBe(1);
    fixture.stripe.onDelete = async () => {};
    expect((await send("/account/delete", confirm)).status).toBe(202);
    expect(calls).toEqual([]);
    expect(await finish()).toEqual({ found: 1, finished: 1, failed: 0 });
    expect(calls.map((c) => c.phase)).toEqual(["pre-erase", "post-erase"]);
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
    expect((await fixture.remains()).account).toBe(0);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("writing erased with no pre-erase on record, as callers before this purge could leave it: milton-finish runs both phases, then finishes", async () => {
  const { fixture, gcs, calls, confirm, finish, purgeRow, userId } =
    await voiceDeletion();
  try {
    expect((await confirm()).status).toBe(202);
    await fixture.local.db.query(
      sql`INSERT INTO milton_app.voice_purge(operation_id,user_id) SELECT operation_id,user_id FROM milton_app.lifecycle`,
    );
    await fixture.local.db.query(sql`DELETE FROM users WHERE id=${userId}`);
    await fixture.local.db.query(
      sql`UPDATE milton_app.lifecycle SET progress='writing-erased'`,
    );
    expect(await finish()).toEqual({ found: 1, finished: 1, failed: 0 });
    expect(calls).toEqual([
      { phase: "pre-erase", account: 0 },
      { phase: "post-erase", account: 0 },
    ]);
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
    expect(gcs.objects.size).toBe(0);
  } finally {
    await fixture.dispose();
  }
}, 30000);
