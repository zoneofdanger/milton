// Account deletion with voice: the worker's pre-erase runs before the
// account's rows are erased and its post-erase sweep after, each on record in
// milton_app.voice_purge, and a purge that fails stops the deletion before
// anything is erased. The worker runs in process over a stand-in Cloud
// Storage; fictional people and words only.
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { appFor, browser, deletionFixture, operationIn } from "./auth-fixtures";
import type { VoicePurgeConfig } from "../src/config";
import {
  APP_ADVANCE_MS,
  ERASE_MS,
  PURGE_CALLS_PER_PHASE,
} from "../src/auth-lifecycle";
import { createVoiceWorker } from "../src/voice/worker";
import { voiceStore } from "../src/voice/store";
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
    },
  );
  // Every purge call, with whether the account's row still existed then.
  const calls: { phase: string; account: number }[] = [];
  // outOfBudget and postOutOfBudget: pre-erase and post-erase calls
  // answered as a worker whose budget ran out after deleting something,
  // before the worker itself is called.
  // late: the pre-erase answers with less of the request's time left than
  // the erase needs.
  const state = {
    down: false,
    settling: false,
    late: false,
    outOfBudget: 0,
    postOutOfBudget: 0,
  };
  const voicePurge: VoicePurgeConfig = {
    url: "http://127.0.0.1:9",
    secret: PURGE_SECRET,
    async fetch(input, init) {
      if (state.down) throw new TypeError("fictional network failure");
      const { phase } = JSON.parse(String(init.body)) as { phase: string };
      if (phase === "pre-erase" && state.outOfBudget > 0) {
        state.outOfBudget--;
        calls.push({ phase, account: 1 });
        return Response.json({ finished: false, more: true });
      }
      if (phase === "post-erase" && state.postOutOfBudget > 0) {
        state.postOutOfBudget--;
        calls.push({ phase, account: 0 });
        return Response.json({ finished: false, more: true });
      }
      // The settle wait (ACCOUNT_SETTLE_SECONDS) taken as already passed,
      // unless the test is settling; voice-api.test.ts checks the wait.
      if (phase === "pre-erase" && !state.settling)
        await local.db.query(
          sql`UPDATE voice_accounts SET writes_settle_at=now()-interval '1 minute' WHERE user_id=${userId}`,
        );
      calls.push({
        phase,
        account: (
          await local.db.query(sql`SELECT 1 FROM users WHERE id=${userId}`)
        ).length,
      });
      const answer = await worker(new Request(input, init));
      if (phase === "pre-erase" && state.late)
        setSystemTime(new Date(Date.now() + APP_ADVANCE_MS - ERASE_MS));
      return answer;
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
  const send = browser(appFor({ ...local.config, voicePurge }), fixture.jar);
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
    purgeRow,
    open,
    worker,
    voicePurge,
    userId,
  };
}

test("account deletion purges voice storage around the erase and records both steps", async () => {
  const { fixture, gcs, calls, send, purgeRow, open } = await voiceDeletion();
  try {
    const operation = operationIn(await (await send("/account/delete")).text());
    const done = await send("/account/delete", {
      operation,
      confirm: "delete my account",
    });
    expect(done.status).toBe(200);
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

test("a purge phase that ran out of budget with work left is called again at once, up to its cap, and the next attempt goes on", async () => {
  const { fixture, calls, state, send, purgeRow } = await voiceDeletion();
  try {
    state.outOfBudget = PURGE_CALLS_PER_PHASE + 1;
    state.postOutOfBudget = 1;
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    const first = await send("/account/delete", confirm);
    expect(first.status).toBe(202);
    expect(calls.map((c) => c.phase)).toEqual(
      Array(PURGE_CALLS_PER_PHASE).fill("pre-erase"),
    );
    calls.length = 0;
    const done = await send("/account/delete", confirm);
    expect(done.status).toBe(200);
    expect(calls.map((c) => c.phase)).toEqual([
      "pre-erase",
      "pre-erase",
      "post-erase",
      "post-erase",
    ]);
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
  } finally {
    await fixture.dispose();
  }
}, 30000);

test("a voice purge that fails stops the deletion before anything is erased; a retry finishes it", async () => {
  const { fixture, gcs, calls, state, send, purgeRow } = await voiceDeletion();
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const before = await fixture.remains();
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    state.down = true;
    const stopped = await send("/account/delete", confirm);
    expect(stopped.status).toBe(503);
    expect(await fixture.remains()).toEqual({ ...before, customer: null });
    expect(await purgeRow()).toEqual({ pre: false, purged: false });
    expect(gcs.objects.size).toBe(3);
    state.down = false;
    const done = await send("/account/delete", confirm);
    expect(done.status).toBe(200);
    expect(calls.map((c) => c.phase)).toEqual(["pre-erase", "post-erase"]);
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
    expect((await fixture.remains()).account).toBe(0);
    expect(gcs.objects.size).toBe(0);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("a deletion whose voice writes are still settling is still finishing, not failed: 202 and no ERROR-level line", async () => {
  const { fixture, gcs, calls, state, send, purgeRow } = await voiceDeletion();
  const errors = spyOn(console, "error");
  const others = [spyOn(console, "warn"), spyOn(console, "log")];
  try {
    const before = await fixture.remains();
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    // An upload is open, so the pre-erase waits for writes in flight.
    state.settling = true;
    const waiting = await send("/account/delete", confirm);
    expect(waiting.status).toBe(202);
    expect(await waiting.text()).toContain("Account deletion is incomplete.");
    expect(errors).not.toHaveBeenCalled();
    for (const spy of others)
      for (const [line] of spy.mock.calls)
        expect(String(line)).not.toMatch(/ERROR|unexpected_error/);
    expect(await purgeRow()).toEqual({ pre: false, purged: false });
    expect((await fixture.remains()).account).toBe(before.account);
    state.settling = false;
    expect((await send("/account/delete", confirm)).status).toBe(200);
    expect(calls.map((c) => c.phase)).toEqual([
      "pre-erase",
      "pre-erase",
      "post-erase",
    ]);
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
    expect(gcs.objects.size).toBe(0);
  } finally {
    errors.mockRestore();
    for (const spy of others) spy.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("a pre-erase that ends with too little of the request's time left for the erase leaves it to the next attempt", async () => {
  const { fixture, calls, state, send, purgeRow } = await voiceDeletion();
  try {
    const before = await fixture.remains();
    const operation = operationIn(await (await send("/account/delete")).text());
    const confirm = { operation, confirm: "delete my account" };
    state.late = true;
    const late = await send("/account/delete", confirm);
    setSystemTime();
    expect(late.status).toBe(202);
    expect(await purgeRow()).toEqual({ pre: true, purged: false });
    expect((await fixture.remains()).account).toBe(before.account);
    state.late = false;
    expect((await send("/account/delete", confirm)).status).toBe(200);
    expect(calls.map((c) => c.phase)).toEqual(["pre-erase", "post-erase"]);
    expect((await fixture.remains()).account).toBe(0);
  } finally {
    setSystemTime();
    await fixture.dispose();
  }
}, 30000);

test("deletion fails closed: no purge configured, a failed abort or a forged purge erases nothing", async () => {
  const { fixture, gcs, send, purgeRow, worker, voicePurge, userId } =
    await voiceDeletion();
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const before = await fixture.remains();
    // The account touched voice: without the purge its deletion refuses.
    const unconfigured = browser(appFor(fixture.local.config), fixture.jar);
    const operation = operationIn(
      await (await unconfigured("/account/delete")).text(),
    );
    const confirm = { operation, confirm: "delete my account" };
    expect((await unconfigured("/account/delete", confirm)).status).toBe(503);
    expect((await fixture.remains()).account).toBe(before.account);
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
    expect((await send("/account/delete", confirm)).status).toBe(503);
    expect(await purgeRow()).toEqual({ pre: false, purged: false });
    const [kept] = await fixture.local.db.query<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM voice_recordings WHERE upload_sessions IS NOT NULL`,
    );
    expect(Number(kept!.n)).toBe(1);
    gcs.faults.abort = false;
    expect(voicePurge.secret).toBe(PURGE_SECRET);
    expect((await send("/account/delete", confirm)).status).toBe(200);
    expect((await fixture.remains()).account).toBe(0);
    expect(gcs.objects.size).toBe(0);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);

test("an account that never used voice is deleted without the worker; a voice row made before the erase stops it until the purge runs", async () => {
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  // No voice row: the purge is configured, but nothing calls it.
  const plain = await deletionFixture();
  try {
    const calls: string[] = [];
    const voicePurge: VoicePurgeConfig = {
      url: "http://127.0.0.1:9",
      secret: PURGE_SECRET,
      async fetch() {
        calls.push("purge");
        throw new TypeError("fictional network failure");
      },
    };
    const send = browser(
      appFor({ ...plain.local.config, voicePurge }),
      plain.jar,
    );
    const operation = operationIn(await (await send("/account/delete")).text());
    const done = await send("/account/delete", {
      operation,
      confirm: "delete my account",
    });
    expect(done.status).toBe(200);
    expect(calls).toEqual([]);
    expect((await plain.remains()).account).toBe(0);
  } finally {
    await plain.dispose();
  }
  // A voice row committed after the first check but before the erase (here
  // queued while Stripe's step holds the database): the erase's recheck,
  // under the account's lock, refuses; the next attempt purges, then erases.
  const { fixture, calls, send, purgeRow, userId } = await voiceDeletion();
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
    expect(calls).toEqual([]);
    fixture.stripe.onDelete = async () => {};
    expect((await send("/account/delete", confirm)).status).toBe(200);
    expect(calls.map((c) => c.phase)).toEqual(["pre-erase", "post-erase"]);
    expect(await purgeRow()).toEqual({ pre: true, purged: true });
    expect((await fixture.remains()).account).toBe(0);
  } finally {
    quiet.mockRestore();
    await fixture.dispose();
  }
}, 30000);
