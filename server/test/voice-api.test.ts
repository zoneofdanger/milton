// The voice API and worker end to end on a local store: upload, finalize,
// transcribe, summarize, sync, rename, delete, and who may do what. Cloud
// Storage, Cloud Tasks and the models are stand-ins
// (voice-fixtures.ts); fictional people and words only.
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import {
  connectionKeysForAccount,
  lookupIdentityAccount,
  resolveIdentityAccount,
} from "../src/store";
import {
  createVoiceApi,
  createVoiceApp,
  type VoiceApiDeps,
} from "../src/voice/api";
import {
  createVoiceWorker,
  invalidTaskLine,
  ORPHAN_DELETE_CAP,
  ORPHAN_MAX_PAGES,
  PURGE_ROW_BATCH,
  STAGE_TIMEOUT_MS,
  stageFailedLine,
  stageOverdueLine,
  stageWaitingLine,
  WAITING_LINE_SECONDS,
} from "../src/voice/worker";
import {
  rebuildChunks,
  voiceWorkerStore,
  RECORDING_SETTLE_SECONDS,
  REAP_MARGIN_SECONDS,
  RETRY_SECONDS,
  SYNC_CONTENT_BATCH,
} from "../src/voice/store";
import {
  DeadlineError,
  SPLIT_FLOOR_MS,
  transcribeRecording,
  UNREADABLE_TRIES,
} from "../src/voice/transcribe";
import {
  parseSummaryResponse,
  SummarizeError,
} from "@milton/voice/summarize/gemini-summarize";
import { decodeFlac, encodeFlacVerbatim } from "@milton/voice/flac-codec";
import { voiceTranscripts } from "../src/store/voice-mcp";
import { createGeminiTranscriptionProvider } from "@milton/voice/stt/gemini-transcribe";
import { taskName, WORKER_SECRET_HEADER } from "../src/voice/tasks";
import { GoogleError } from "../src/voice/google";
import { PURGE_BUDGET_MS } from "../src/voice/purge-client";
import {
  ACCOUNT_SETTLE_SECONDS,
  type VoiceApiConfig,
} from "../src/voice/config";
import type { StoreSession } from "../src/store/database";
import { localStore } from "./local-store";
import { appSchema } from "./auth-fixtures";
import { issuer, origin, resource, tokenFixture } from "./mcp-fixtures";
import { voiceScopes } from "../src/token";
import {
  TranscriptionError,
  type TranscribedUtterance,
  type TranscriptionProvider,
} from "@milton/voice/stt/provider";
import {
  fakeGcs,
  fakeProvider,
  fakeSummarizer,
  fakeTasks,
  toneFlac,
  PURGE_SECRET,
  WORKER_SECRET,
} from "./voice-fixtures";

const words = {
  mic: [{ startMs: 100, endMs: 900, text: "Fictional mic words about lunch." }],
  system: [
    {
      startMs: 1000,
      endMs: 1800,
      text: "Remote fictional update about the Ridgeway budget.",
    },
  ],
};

async function voiceFixture({
  windowConcurrency,
  now,
  sleep,
  cleanupTimeoutMs,
}: {
  windowConcurrency?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  cleanupTimeoutMs?: number;
} = {}) {
  const local = await localStore();
  await appSchema(local.pg);
  // The voice API's own resource; its tokens carry only the voice scopes.
  const fixture = await tokenFixture(local.pg, voiceResource, voiceScopes);
  const voiceToken = (subject: string) =>
    fixture.token(subject, "voice-app", "offline_access milton:voice");
  const gcs = fakeGcs();
  const tasks = fakeTasks();
  const provider = fakeProvider(words);
  const summarizer = fakeSummarizer((input) => ({
    title: "Fictional budget sync",
    tldr: "The Ridgeway budget moved.",
    markdown: "## Notes\n\n- The Ridgeway budget moved.",
    speakerSuggestions: input.speakers
      .filter((s) => s.role === "remote")
      .map((s) => ({
        speakerId: s.id,
        name: "Dana Ortiz",
        evidence: "Introduced herself as Dana.",
      })),
  }));
  const config: VoiceApiConfig = {
    storeDatabase: local.db,
    issuer,
    resource: voiceResource,
    origin: voiceResource,
    bucket: "fixture-voice-bucket",
    queue: "projects/fixture-project/locations/us-central1/queues/voice",
    workerUrl: "http://127.0.0.1:9",
    workerSecret: WORKER_SECRET,
    invoker: "fixture-tasks@fixture-project.iam.gserviceaccount.com",
  };
  const deps: VoiceApiDeps = {
    gcs: gcs.client,
    tasks: tasks.queue,
    verify: fixture.verify,
    ...(cleanupTimeoutMs ? { cleanupTimeoutMs } : {}),
  };
  const api = createVoiceApi(config, deps);
  // A pre-erase's waits for writes in flight, taken at once.
  const waits: number[] = [];
  const worker = createVoiceWorker(
    {
      storeDatabase: local.db,
      workerSecret: WORKER_SECRET,
      purgeSecret: PURGE_SECRET,
    },
    {
      gcs: gcs.client,
      tasks: tasks.queue,
      provider: provider.provider,
      summarizer: summarizer.summarizer,
      ...(windowConcurrency ? { windowConcurrency } : {}),
      ...(now ? { now } : {}),
      sleep: sleep ?? (async (ms) => void waits.push(ms)),
    },
  );
  const account = async (subject: string) => {
    await resolveIdentityAccount(local.env, { provider: issuer, subject });
    const auth = await lookupIdentityAccount(local.env, {
      provider: issuer,
      subject,
    });
    return { userId: auth.userId, token: await voiceToken(subject) };
  };
  const call = async (
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const response = await api(
      new Request(`https://voice.example${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, any>,
    };
  };
  const runTask = async (index: number) => {
    const { stage, task } = tasks.queued[index]!;
    const response = await worker(
      new Request(`http://worker.example/internal/voice/tasks/${stage}`, {
        method: "POST",
        headers: {
          [WORKER_SECRET_HEADER]: WORKER_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(task),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  };
  /** Creates a recording, uploads its tracks and returns its id. */
  const upload = async (
    token: string,
    tracks: { mic: Uint8Array; system?: Uint8Array },
    extra: Record<string, unknown> = {},
  ) => {
    const id = crypto.randomUUID();
    const created = await call(token, "POST", "/v1/recordings", {
      recording_id: id,
      capture_mode: tracks.system ? "dual_track" : "mic_only",
      recorded_at: "2026-12-01T17:00:00Z",
      tracks: [
        { role: "mic", bytes: tracks.mic.length },
        ...(tracks.system
          ? [{ role: "system", bytes: tracks.system.length }]
          : []),
      ],
      ...extra,
    });
    expect(created.status).toBe(201);
    for (const session of created.body.upload_sessions)
      gcs.upload(
        session.upload_url,
        session.role === "mic" ? tracks.mic : tracks.system!,
      );
    return { id, created };
  };
  return {
    local,
    gcs,
    tasks,
    provider,
    summarizer,
    api,
    worker,
    account,
    call,
    runTask,
    upload,
    fixture,
    config,
    waits,
  };
}

const voiceResource = "https://voice.example";

const mic = toneFlac(2000, [[100, 900]]);
const system = toneFlac(2000, [[1000, 1800]]);

test("a recording goes from upload to a summarized transcript, syncs, renames, and deletes to a tombstone", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-lifecycle");
    const id = crypto.randomUUID();
    const created = await f.call(token, "POST", "/v1/recordings", {
      recording_id: id,
      capture_mode: "dual_track",
      recorded_at: "2026-12-01T17:00:00Z",
      space: "Ridgeway",
      tracks: [
        { role: "mic", bytes: mic.length },
        { role: "system", bytes: system.length },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.body.upload_sessions.map((s: any) => s.role)).toEqual([
      "mic",
      "system",
    ]);
    // Trials are off, so the account has paid seconds (early access).
    expect(created.body.remaining_seconds).toBe(18_000);

    // A retry of the same create reuses its sessions.
    const again = await f.call(token, "POST", "/v1/recordings", {
      recording_id: id,
      capture_mode: "dual_track",
      recorded_at: "2026-12-01T17:00:00Z",
      tracks: [
        { role: "mic", bytes: mic.length },
        { role: "system", bytes: system.length },
      ],
    });
    expect(again.body.upload_sessions).toEqual(created.body.upload_sessions);
    expect(f.gcs.sessions.size).toBe(2);

    // Not uploaded yet.
    const early = await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect(early).toMatchObject({
      status: 409,
      body: { error: "upload_incomplete", track: "mic" },
    });

    for (const s of created.body.upload_sessions)
      f.gcs.upload(s.upload_url, s.role === "mic" ? mic : system);
    const finalized = await f.call(
      token,
      "POST",
      `/v1/recordings/${id}/finalize`,
    );
    expect(finalized).toMatchObject({
      status: 200,
      body: { status: "transcribing", remaining_seconds: 18_000 - 2 },
    });
    expect(f.gcs.under(`staging/${userId}/`)).toEqual([]);
    expect(f.gcs.under(`audio/${userId}/${id}/`).sort()).toEqual([
      `audio/${userId}/${id}/mic.flac`,
      `audio/${userId}/${id}/system.flac`,
    ]);
    expect(f.tasks.queued).toEqual([
      {
        stage: "transcribe",
        task: { user_id: userId, recording_id: id, stage_version: 1 },
        name: `${id}-transcribe-1`,
      },
    ]);
    // A second finalize changes nothing.
    expect(
      (await f.call(token, "POST", `/v1/recordings/${id}/finalize`)).body
        .status,
    ).toBe("transcribing");
    expect(f.tasks.queued).toHaveLength(1);

    expect(await f.runTask(0)).toEqual({
      status: 200,
      body: { status: "transcript_ready" },
    });
    // The chunks publish built from the rows it wrote are those a rebuild
    // from the stored rows makes.
    const chunks = () =>
      f.local.db.query(
        sql`SELECT chunk_index,kind,start_ms,end_ms,speaker_names,content FROM voice_chunks WHERE user_id=${userId} AND recording_id=${id} ORDER BY chunk_index`,
      );
    const published = await chunks();
    expect(published.length).toBeGreaterThan(0);
    await f.local.db.transaction((tx) => rebuildChunks(tx, userId, id));
    expect(await chunks()).toEqual(published);
    // Short tracks go whole, as the uploaded object.
    expect(f.provider.calls.map((c) => [c.trackRole, c.audio])).toEqual([
      [
        "system",
        {
          uri: f.gcs.client.uri(`audio/${userId}/${id}/system.flac`),
        },
      ],
      [
        "mic",
        {
          uri: f.gcs.client.uri(`audio/${userId}/${id}/mic.flac`),
        },
      ],
    ]);
    // The same task again is a fenced no-op.
    expect(await f.runTask(0)).toEqual({
      status: 200,
      body: { status: "stale" },
    });
    expect(f.tasks.queued[1]).toMatchObject({ stage: "summarize" });
    expect(await f.runTask(1)).toEqual({
      status: 200,
      body: { status: "ready" },
    });

    // Usage settles on what the provider counted.
    const [usage] = await f.local.db.query<{ billed_seconds: number }>(
      sql`SELECT billed_seconds FROM voice_usage_periods WHERE user_id=${userId}`,
    );
    expect(usage!.billed_seconds).toBe(2);

    const synced = await f.call(token, "GET", "/v1/sync?after_seq=0");
    expect(synced.status).toBe(200);
    expect(synced.body.items).toHaveLength(1);
    const item = synced.body.items[0];
    expect(item).toMatchObject({
      id,
      deleted: false,
      status: "ready",
      title: "Fictional budget sync",
    });
    expect(item.markdown).toContain("Fictional mic words about lunch.");
    expect(item.markdown).toContain("Ridgeway budget");

    // A mic echo stored before publish stopped storing them is not sent in
    // detail.
    await f.local.db.query(
      sql`INSERT INTO voice_segments(user_id,recording_id,speaker_id,seq,start_ms,end_ms,text,bleed_suppressed)
        SELECT user_id,recording_id,speaker_id,1000,start_ms,end_ms,'Fictional echo',true
        FROM voice_segments WHERE user_id=${userId} AND recording_id=${id} ORDER BY seq LIMIT 1`,
    );
    const detail = await f.call(token, "GET", `/v1/recordings/${id}`);
    expect(detail.body.segments.length).toBeGreaterThan(0);
    expect(
      detail.body.segments.filter((s: any) => s.text === "Fictional echo"),
    ).toEqual([]);
    expect(detail.body.segments[0]).not.toHaveProperty("bleed_suppressed");
    const remote = detail.body.speakers.find((s: any) => s.role === "remote");
    expect(remote).toMatchObject({
      suggested_name: "Dana Ortiz",
      display_name: null,
    });
    const renamed = await f.call(
      token,
      "PATCH",
      `/v1/recordings/${id}/speakers/${remote.id}`,
      { display_name: "Dana Ortiz" },
    );
    expect(renamed.status).toBe(200);
    // Search reindexes under the new name.
    const names = await f.local.db.query<{ names: string[] }>(
      sql`SELECT speaker_names AS names FROM voice_chunks WHERE user_id=${userId} AND recording_id=${id} AND kind='transcript'`,
    );
    expect(names.flatMap((r) => r.names)).toContain("Dana Ortiz");
    const resynced = await f.call(
      token,
      "GET",
      `/v1/sync?after_seq=${synced.body.next_seq}`,
    );
    expect(resynced.body.items).toHaveLength(1);
    expect(resynced.body.items[0].markdown).toContain("Dana Ortiz");

    // A re-summary replaces the summary: the older version is deleted, and
    // so is a suggestion on a speaker the new summary does not name (the
    // fake names only remote speakers).
    await f.local.db.query(
      sql`UPDATE voice_speakers SET suggested_name='Sam Carter',suggestion_evidence='Fictional earlier summary.' WHERE user_id=${userId} AND recording_id=${id} AND role<>'remote'`,
    );
    expect(
      (await f.call(token, "POST", `/v1/recordings/${id}/resummarize`)).status,
    ).toBe(202);
    expect((await f.runTask(f.tasks.queued.length - 1)).body.status).toBe(
      "ready",
    );
    const suggested = (
      await f.call(token, "GET", `/v1/recordings/${id}`)
    ).body.speakers.map((s: any) => [s.role, s.suggested_name]);
    expect(suggested).toContainEqual(["remote", "Dana Ortiz"]);
    expect(suggested.filter(([role]: any) => role !== "remote")).toEqual([
      ["self", null],
    ]);
    expect(
      await f.local.db.query(
        sql`SELECT version FROM voice_summaries WHERE user_id=${userId} AND recording_id=${id}`,
      ),
    ).toEqual([{ version: 2 }]);

    const removed = await f.call(token, "DELETE", `/v1/recordings/${id}`);
    expect(removed).toEqual({
      status: 200,
      body: { recording_id: id, deleted: true },
    });
    expect(f.gcs.under(`audio/${userId}/`)).toEqual([]);
    const tombstone = await f.call(
      token,
      "GET",
      `/v1/sync?after_seq=${resynced.body.next_seq}`,
    );
    expect(tombstone.body.items).toEqual([
      { id, sync_seq: expect.any(Number), deleted: true },
    ]);
    expect((await f.call(token, "GET", `/v1/recordings/${id}`)).status).toBe(
      404,
    );
    const [left] = await f.local.db.query<{ n: number }>(
      sql`SELECT (SELECT count(*) FROM voice_segments WHERE user_id=${userId})+(SELECT count(*) FROM voice_chunks WHERE user_id=${userId})+(SELECT count(*) FROM voice_summaries WHERE user_id=${userId}) AS n`,
    );
    expect(Number(left!.n)).toBe(0);
  } finally {
    await f.local.dispose();
  }
});

test("finalize refuses audio that is not 16 kHz mono FLAC, or larger than its header allows, and keeps the upload", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-corrupt");
    const corrupt = new Uint8Array(mic.length).fill(7);
    const { id } = await f.upload(token, { mic: corrupt });
    const refused = await f.call(
      token,
      "POST",
      `/v1/recordings/${id}/finalize`,
    );
    expect(refused).toMatchObject({
      status: 422,
      body: { error: "invalid_flac", track: "mic" },
    });
    expect(f.gcs.under(`staging/${userId}/${id}/`)).toHaveLength(1);
    expect(f.tasks.queued).toEqual([]);
    // A real header whose duration the file is far too large for: refused
    // before anything is copied or reserved.
    const padded = new Uint8Array(mic.length + 200_000);
    padded.set(mic);
    const oversized = await f.upload(token, { mic: padded });
    expect(
      await f.call(token, "POST", `/v1/recordings/${oversized.id}/finalize`),
    ).toMatchObject({
      status: 422,
      body: { error: "invalid_upload", track: "mic" },
    });
    expect(f.gcs.under(`audio/${userId}/`)).toEqual([]);
    // Cancel ends it and clears its storage.
    const cancelled = await f.call(
      token,
      "POST",
      `/v1/recordings/${id}/cancel`,
    );
    expect(cancelled.status).toBe(200);
    expect(f.gcs.under(`staging/${userId}/${id}/`)).toEqual([]);
  } finally {
    await f.local.dispose();
  }
});

test("over its allowance a recording waits in quota_paused with its audio kept", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-quota");
    await f.local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await f.local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES(${userId},now(),'trialing') ON CONFLICT (user_id) DO UPDATE SET subscription_status='trialing'`,
    );
    await f.local.db.query(
      sql`INSERT INTO voice_usage_periods(user_id,period_key,billed_seconds) VALUES(${userId},'trial',3599)`,
    );
    const { id } = await f.upload(token, { mic });
    const paused = await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect(paused).toMatchObject({
      status: 200,
      body: { status: "quota_paused", remaining_seconds: 1 },
    });
    expect(f.tasks.queued).toEqual([]);
    expect(f.gcs.under(`audio/${userId}/${id}/`)).toHaveLength(1);
    const settings = await f.call(token, "GET", "/v1/settings");
    expect(settings.body.quota).toMatchObject({
      allowed_seconds: 3_600,
      used_seconds: 3_599,
      period_key: "trial",
    });
  } finally {
    await f.local.dispose();
  }
});

test("the fair-use cap allows twice the allowance with headroom, and stops any try at three times; the person's Retry waits the same way", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-fair-use");
    const period = (await f.call(token, "GET", "/v1/settings")).body.quota
      .period_key as string;
    const spent = (seconds: number) =>
      f.local.db.query(
        sql`INSERT INTO voice_usage_periods(user_id,period_key,gemini_seconds) VALUES(${userId},${period},${seconds})
          ON CONFLICT (user_id,period_key) DO UPDATE SET gemini_seconds=EXCLUDED.gemini_seconds`,
      );
    // A period of dual-track calls costs twice its recorded seconds: no cap.
    await spent(2 * 18_000);
    const { id } = await f.upload(token, { mic });
    expect(
      (await f.call(token, "POST", `/v1/recordings/${id}/finalize`)).body
        .status,
    ).toBe("transcribing");
    // At three times, the queued try starts nothing and the call waits. Its
    // finalize stays when it was (the 30d clock); its paused time starts now
    // and a Retry that keeps it paused leaves it.
    await spent(3 * 18_000);
    const clocks = async () =>
      (
        await f.local.db.query<{ finalized: number; changed: number }>(
          sql`SELECT round(extract(epoch FROM now()-finalized_at)/86400)::int AS finalized,round(extract(epoch FROM now()-status_changed_at)/86400)::int AS changed FROM voice_recordings WHERE id=${id}`,
        )
      )[0];
    await f.local.db.query(
      sql`UPDATE voice_recordings SET finalized_at=now()-interval '20 days',status_changed_at=now()-interval '20 days' WHERE id=${id}`,
    );
    expect((await f.runTask(0)).body).toEqual({ status: "quota_paused" });
    expect(await clocks()).toEqual({ finalized: 20, changed: 0 });
    expect(f.provider.calls).toEqual([]);
    expect(
      await f.local.db.query(
        sql`SELECT r.status,v.reserved_seconds,v.settled_at IS NOT NULL AS settled FROM voice_recordings r JOIN voice_usage_reservations v ON v.recording_id=r.id WHERE r.id=${id}`,
      ),
    ).toEqual([{ status: "quota_paused", reserved_seconds: 0, settled: true }]);
    const retry = () => f.call(token, "POST", `/v1/recordings/${id}/retry`);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET status_changed_at=now()-interval '10 days' WHERE id=${id}`,
    );
    expect((await retry()).body).toEqual({ status: "quota_paused" });
    expect(await clocks()).toEqual({ finalized: 20, changed: 10 });
    await spent(0);
    expect((await retry()).body).toEqual({ status: "transcribing" });
    expect((await f.runTask(1)).body).toEqual({ status: "transcript_ready" });
    // A try is checked against the period its seconds are charged to: one
    // reserved in an earlier period at the cap starts nothing, though the
    // current period has room.
    const earlier = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${earlier.id}/finalize`);
    await f.local.db.query(
      sql`UPDATE voice_usage_reservations SET period_key='fixture-earlier' WHERE recording_id=${earlier.id}`,
    );
    await f.local.db.query(
      sql`INSERT INTO voice_usage_periods(user_id,period_key,gemini_seconds) VALUES(${userId},'fixture-earlier',${3 * 18_000})`,
    );
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "quota_paused",
    });
    expect(f.provider.calls).toHaveLength(1);
  } finally {
    await f.local.dispose();
  }
});

test("the person's Retry starts a failed recording again or rechecks a paused one; re-summaries are counted apart from automatic tries", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-retry");
    const column = async (id: string, name: string) =>
      (
        await f.local.db.query<Record<string, unknown>>(
          sql`SELECT ${sql.raw(name)} AS v FROM voice_recordings WHERE id=${id}`,
        )
      )[0]!.v;
    const transcribe = f.provider.provider.transcribeTrack;
    f.provider.provider.transcribeTrack = async () => {
      throw new TranscriptionError("blocked");
    };
    const failed = async () => {
      const { id } = await f.upload(token, { mic });
      await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
      await f.runTask(f.tasks.queued.length - 1);
      expect(await column(id, "status")).toBe("failed");
      return id;
    };
    const retry = (id: string) =>
      f.call(token, "POST", `/v1/recordings/${id}/retry`);
    const id = await failed();
    const limited = await failed();
    const gone = await failed();
    f.provider.provider.transcribeTrack = transcribe;
    // Started again: a new version queued, the reservation taken again.
    const queued = f.tasks.queued.length;
    expect(await retry(id)).toEqual({
      status: 200,
      body: { status: "transcribing" },
    });
    expect(f.tasks.queued.length).toBe(queued + 1);
    expect(
      await f.local.db.query(
        sql`SELECT reserved_seconds,settled_at FROM voice_usage_reservations WHERE recording_id=${id}`,
      ),
    ).toEqual([{ reserved_seconds: 2, settled_at: null }]);
    expect((await f.runTask(queued)).body).toEqual({
      status: "transcript_ready",
    });
    expect((await f.runTask(queued + 1)).body).toEqual({ status: "ready" });
    expect(await column(id, "person_retries")).toBe(1);
    expect((await retry(id)).body.error).toBe("not_retryable");
    await f.local.db.query(
      sql`UPDATE voice_recordings SET person_retries=3 WHERE id=${limited}`,
    );
    expect(await retry(limited)).toMatchObject({
      status: 429,
      body: { error: "retry_limit" },
    });
    await f.local.db.query(
      sql`UPDATE voice_recordings SET audio_tracks=NULL,storage_cleared_at=now() WHERE id=${gone}`,
    );
    expect(await retry(gone)).toMatchObject({
      status: 409,
      body: { error: "audio_gone" },
    });
    // Over the allowance a retried one waits, and a paused one is rechecked.
    await f.local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await f.local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES(${userId},now(),'trialing') ON CONFLICT (user_id) DO UPDATE SET subscription_status='trialing'`,
    );
    await f.local.db.query(
      sql`INSERT INTO voice_usage_periods(user_id,period_key,billed_seconds) VALUES(${userId},'trial',3599)`,
    );
    await f.local.db.query(
      sql`UPDATE voice_recordings SET person_retries=0 WHERE id=${limited}`,
    );
    // Leaving failed counts, paused or not; a paused one rechecked does not.
    expect((await retry(limited)).body).toEqual({ status: "quota_paused" });
    expect(await column(limited, "person_retries")).toBe(1);
    await f.local.db.query(
      sql`UPDATE voice_usage_periods SET billed_seconds=0 WHERE user_id=${userId}`,
    );
    expect((await retry(limited)).body).toEqual({ status: "transcribing" });
    expect(await column(limited, "person_retries")).toBe(1);
    // An outage that used the summary's automatic tries leaves the person's
    // re-summaries; those are limited on their own.
    await f.local.db.query(
      sql`UPDATE voice_recordings SET status='summary_failed',attempts=${RETRY_SECONDS.length} WHERE id=${id}`,
    );
    const resummarize = () =>
      f.call(token, "POST", `/v1/recordings/${id}/resummarize`);
    expect((await resummarize()).status).toBe(202);
    expect(await column(id, "attempts")).toBe(0);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET status='ready',resummarize_requests=3 WHERE id=${id}`,
    );
    expect(await resummarize()).toMatchObject({
      status: 429,
      body: { error: "summarize_limit" },
    });
    // A summary is a paid call: an account whose plan ended gets none.
    await f.local.db.query(
      sql`UPDATE voice_recordings SET resummarize_requests=0 WHERE id=${id}`,
    );
    await f.local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled' WHERE user_id=${userId}`,
    );
    expect(await resummarize()).toMatchObject({
      status: 402,
      body: { error: "subscription_required" },
    });
    expect(await column(id, "resummarize_requests")).toBe(0);
  } finally {
    await f.local.dispose();
  }
});

test("only a Milton Voice token gets in: no connection key, no AI's token, and the AI switch never stops the app; one account never sees another's recordings", async () => {
  const f = await voiceFixture();
  try {
    const a = await f.account("voice-tenant-a");
    const b = await f.account("voice-tenant-b");
    const { id } = await f.upload(a.token, { mic });
    await f.call(a.token, "POST", `/v1/recordings/${id}/finalize`);

    await f.local.pg.exec(`CREATE SCHEMA IF NOT EXISTS milton_guard;
      CREATE FUNCTION milton_guard.connection_key_status(text,text,text) RETURNS boolean
        LANGUAGE sql AS $$ SELECT ($1,$2,$3)=('voice-tenant-a','f:1','f:2') $$`);
    const keys = connectionKeysForAccount(
      f.local.env,
      await lookupIdentityAccount(f.local.env, {
        provider: issuer,
        subject: "voice-tenant-a",
      }),
      {
        issuer,
        subject: "voice-tenant-a",
        incarnation: "f:1",
        generation: "f:2",
      },
    );
    const refused = [
      (await keys.create({ name: "Reader", scope: "read", expiry: 90 })).key,
      (await keys.create({ name: "Writer", scope: "read_write", expiry: null }))
        .key,
      // An AI's token for MCP, whatever it holds.
      await f.fixture.token(
        "voice-tenant-a",
        "verified-client",
        "offline_access milton:voice",
        { aud: resource },
      ),
      // A voice token carrying an AI's scope.
      await f.fixture.token(
        "voice-tenant-a",
        "voice-app",
        "offline_access milton:voice milton:read",
      ),
      "mk_not-a-key",
      "not-a-token",
    ];
    for (const credential of refused) {
      expect(await f.call(credential, "GET", "/v1/sync")).toMatchObject({
        status: 401,
        body: { error: "invalid_token" },
      });
      expect(
        (await f.call(credential, "DELETE", `/v1/recordings/${id}`)).status,
      ).toBe(401);
    }
    // In the Mac app's words, not an AI's; with no credential sent, a bare
    // challenge and no token error (RFC 6750 section 3.1).
    for (const [authorization, challenge, error] of [
      [
        "Bearer not-a-token",
        `Bearer error="invalid_token", scope="milton:voice"`,
        "invalid_token",
      ],
      [undefined, `Bearer scope="milton:voice"`, "unauthorized"],
    ] as const) {
      const response = await f.api(
        new Request("https://voice.example/v1/sync", {
          headers: authorization ? { Authorization: authorization } : {},
        }),
      );
      expect({
        status: response.status,
        challenge: response.headers.get("WWW-Authenticate"),
        body: await response.json(),
      }).toEqual({
        status: 401,
        challenge,
        body: {
          error,
          message: "Sign in to Milton Voice again.",
        },
      });
    }
    expect(
      await f.call(
        await f.fixture.token("voice-tenant-a", "voice-app", "offline_access"),
        "GET",
        "/v1/sync",
      ),
    ).toMatchObject({ status: 403, body: { error: "insufficient_scope" } });

    // Settings say whose account it is, and nothing about writing.
    const settings = await f.call(a.token, "GET", "/v1/settings");
    expect(settings.body).toMatchObject({ account_id: a.userId });
    expect(settings.body).not.toHaveProperty("can_write");
    expect(
      (
        await f.call(a.token, "PATCH", "/v1/settings", {
          mcp_transcripts_enabled: false,
        })
      ).body.mcp_transcripts_enabled,
    ).toBe(false);
    // Own-provider keys are gone: their routes and settings fields.
    expect((await f.call(a.token, "GET", "/v1/byok-keys")).status).toBe(404);
    expect(
      (
        await f.call(a.token, "PATCH", "/v1/settings", {
          byok_stt_provider: "openai",
        })
      ).status,
    ).toBe(400);
    // The switch is for AIs, which reach transcripts only through MCP; the
    // person's own app keeps reading with it off.
    const sync = await f.call(a.token, "GET", "/v1/sync");
    expect(sync.status).toBe(200);
    expect(sync.body.items.map((i: any) => i.id)).toEqual([id]);
    expect((await f.call(a.token, "GET", `/v1/recordings/${id}`)).status).toBe(
      200,
    );

    // Tenant B: no sight of A's recording, and no way to touch it.
    expect((await f.call(b.token, "GET", "/v1/sync")).body.items).toEqual([]);
    expect((await f.call(b.token, "GET", `/v1/recordings/${id}`)).status).toBe(
      404,
    );
    expect(
      (await f.call(b.token, "DELETE", `/v1/recordings/${id}`)).status,
    ).toBe(404);
    // Its id is taken: B can't create under it either.
    expect(
      (
        await f.call(b.token, "POST", "/v1/recordings", {
          recording_id: id,
          capture_mode: "mic_only",
          recorded_at: "2026-12-01T17:00:00Z",
          tracks: [{ role: "mic", bytes: mic.length }],
        })
      ).status,
    ).toBe(409);
    expect((await f.call(a.token, "GET", `/v1/recordings/${id}`)).status).toBe(
      200,
    );

    // Each other write B might aim at A's recording answers exactly as for
    // an id that does not exist, and changes nothing of A's.
    await f.runTask(0);
    await f.runTask(1);
    const before = await f.call(a.token, "GET", `/v1/recordings/${id}`);
    expect(before.body.status).toBe("ready");
    const speaker = before.body.speakers[0].id;
    const writes: [string, (target: string) => string, unknown?][] = [
      ["POST", (r) => `/v1/recordings/${r}/finalize`],
      ["POST", (r) => `/v1/recordings/${r}/cancel`],
      ["POST", (r) => `/v1/recordings/${r}/retry`],
      ["POST", (r) => `/v1/recordings/${r}/resummarize`],
      [
        "PATCH",
        (r) => `/v1/recordings/${r}/speakers/${speaker}`,
        { display_name: "Fictional Intruder" },
      ],
    ];
    const queued = f.tasks.queued.length;
    for (const [method, path, body] of writes) {
      const absent = await f.call(
        b.token,
        method,
        path(crypto.randomUUID()),
        body,
      );
      expect(absent.status).toBe(404);
      expect(await f.call(b.token, method, path(id), body)).toEqual(absent);
    }
    expect(f.tasks.queued).toHaveLength(queued);
    expect(await f.call(a.token, "GET", `/v1/recordings/${id}`)).toEqual(
      before,
    );

    // The service itself answers only for the voice host.
    const app = createVoiceApp(f.config, {
      gcs: f.gcs.client,
      tasks: f.tasks.queue,
      verify: f.fixture.verify,
    });
    const at = (host: string) =>
      app(
        new Request("https://voice.example/v1/sync", {
          headers: { Host: host, Authorization: `Bearer ${a.token}` },
        }),
      );
    expect((await at("voice.example")).status).toBe(200);
    expect((await at("mcp.example")).status).toBe(403);
  } finally {
    await f.local.dispose();
  }
});

test("the worker admits only its secret and ends malformed tasks", async () => {
  const f = await voiceFixture();
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    const post = (headers: Record<string, string>, body = "{}") =>
      f.worker(
        new Request("http://worker.example/internal/voice/tasks/transcribe", {
          method: "POST",
          headers,
          body,
        }),
      );
    expect((await post({})).status).toBe(401);
    expect(
      (await post({ [WORKER_SECRET_HEADER]: "x".repeat(40) })).status,
    ).toBe(401);
    // The worker secret is taken only in its header, never as a bearer.
    expect(
      (await post({ Authorization: `Bearer ${WORKER_SECRET}` })).status,
    ).toBe(401);
    // The purge's secret opens no stage.
    expect((await post({ [WORKER_SECRET_HEADER]: PURGE_SECRET })).status).toBe(
      401,
    );
    expect(
      await (
        await post(
          { [WORKER_SECRET_HEADER]: WORKER_SECRET },
          '{"user_id":"fictional-payload"}',
        )
      ).json(),
    ).toEqual({ status: "invalid" });
    // Each malformed task prints one fixed line, never its payload.
    expect(printed.mock.calls.map(([line]) => String(line))).toEqual([
      invalidTaskLine("transcribe"),
    ]);
    const get = await f.worker(
      new Request("http://worker.example/internal/voice/reap"),
    );
    expect(get.status).toBe(405);
    // Mid-rotation a stage admits the new secret and the one before it; a
    // wrong one and the purge secret still open nothing.
    const rotated = createVoiceWorker(
      {
        storeDatabase: f.local.db,
        workerSecret: "fictional-rotated-worker-secret-abcdefghij",
        previousWorkerSecret: WORKER_SECRET,
        purgeSecret: "fictional-rotated-purge-secret-abcdefghijk",
        previousPurgeSecret: PURGE_SECRET,
      },
      {
        gcs: f.gcs.client,
        tasks: f.tasks.queue,
        provider: f.provider.provider,
        summarizer: f.summarizer.summarizer,
      },
    );
    const stage = async (secret: string) =>
      (
        await rotated(
          new Request("http://worker.example/internal/voice/tasks/summarize", {
            method: "POST",
            headers: { [WORKER_SECRET_HEADER]: secret },
            body: "{}",
          }),
        )
      ).status;
    expect(
      await Promise.all(
        [
          "fictional-rotated-worker-secret-abcdefghij",
          WORKER_SECRET,
          "fictional-wrong-worker-secret-abcdefghijk",
          PURGE_SECRET,
        ].map(stage),
      ),
    ).toEqual([200, 200, 401, 401]);
    // So does a purge, with its own two (400: admitted, then refused for
    // its empty body); a worker secret opens no purge.
    const purgeStatus = async (secret: string) =>
      (
        await rotated(
          new Request("http://worker.example/internal/voice/purge-user", {
            method: "POST",
            headers: { Authorization: `Bearer ${secret}` },
            body: "{}",
          }),
        )
      ).status;
    expect(
      await Promise.all(
        [
          "fictional-rotated-purge-secret-abcdefghijk",
          PURGE_SECRET,
          WORKER_SECRET,
        ].map(purgeStatus),
      ),
    ).toEqual([400, 400, 401]);
  } finally {
    printed.mockRestore();
    await f.local.dispose();
  }
});

test("pre-erase stops publishing, ends uploads, waits out writes in flight and empties storage; post-erase sweeps until nothing remains or its budget is spent", async () => {
  // What a wait for writes in flight found when it began.
  let onWait: (ms: number) => Promise<void> = async () => {};
  const f = await voiceFixture({ sleep: (ms) => onWait(ms) });
  try {
    const { userId, token } = await f.account("voice-purge");
    const { id } = await f.upload(token, { mic, system });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    const before = new Set(f.gcs.sessions.keys());
    const pending = await f.upload(token, { mic });
    const open = [...f.gcs.sessions.keys()].filter((uri) => !before.has(uri));
    // A purge names the deletion it belongs to, at its phase's step.
    await f.local.pg.exec(
      `CREATE ROLE milton_voice_runtime; ${await Bun.file(new URL("../migrations/019-voice-purge.up.sql", import.meta.url)).text()}`,
    );
    const operationId = crypto.randomUUID();
    await f.local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,requester_hash,kind,progress)
        VALUES(${operationId}::uuid,'fixture','voice-purge','1',${userId},${"0".repeat(64)},'delete','stripe-ended')`,
    );
    const request = (phase: string) =>
      f.worker(
        new Request("http://worker.example/internal/voice/purge-user", {
          method: "POST",
          headers: { Authorization: `Bearer ${PURGE_SECRET}` },
          body: JSON.stringify({
            operation_id: operationId,
            user_id: userId,
            phase,
          }),
        }),
      );
    const purge = async (phase: string) =>
      (await (await request(phase)).json()) as {
        finished?: boolean;
        error?: string;
      };
    // A large account: more recordings than one batch deletes, each with
    // a speaker and a transcript.
    await f.local.db.query(
      sql`INSERT INTO voice_recordings(id,user_id,sync_seq,capture_mode,audio_retention,status,recorded_at)
        SELECT gen_random_uuid(),${userId},1000+g,'mic_only','keep','ready',now() FROM generate_series(1,${2 * PURGE_ROW_BATCH + 5}) g`,
    );
    await f.local.db.query(
      sql`INSERT INTO voice_speakers(id,user_id,recording_id,raw_label,role)
        SELECT gen_random_uuid(),user_id,id,'A','remote' FROM voice_recordings WHERE user_id=${userId} AND sync_seq>1000`,
    );
    await f.local.db.query(
      sql`INSERT INTO voice_segments(user_id,recording_id,speaker_id,seq,start_ms,end_ms,text)
        SELECT user_id,recording_id,id,0,0,1000,'Fictional words.' FROM voice_speakers WHERE user_id=${userId}`,
    );
    const rows = async () =>
      Number(
        (
          await f.local.db.query<{ n: number }>(
            sql`SELECT (SELECT count(*) FROM voice_recordings WHERE user_id=${userId})+(SELECT count(*) FROM voice_segments WHERE user_id=${userId}) AS n`,
          )
        )[0]!.n,
      );
    expect(await rows()).toBeGreaterThan(2 * PURGE_ROW_BATCH);
    // Not yet at its step: nothing is touched.
    expect(await purge("post-erase")).toEqual({ error: "forbidden" });
    const versions = async () =>
      (
        await f.local.db.query<{ v: number }>(
          sql`SELECT sum(stage_version)::int AS v FROM voice_recordings WHERE user_id=${userId} AND status='ready'`,
        )
      )[0]!.v;
    const readyVersions = await versions();
    // An upload was open, so the call waits ACCOUNT_SETTLE_SECONDS for
    // writes in flight before it sweeps or deletes anything; by then the
    // upload is ended and forgotten, and only recordings with a try to
    // fence moved on.
    const objects = f.gcs.objects.size;
    const rowsBefore = await rows();
    const seen: unknown[] = [];
    onWait = async (ms) => {
      seen.push(
        Math.round(ms / 1000),
        f.gcs.objects.size,
        await rows(),
        open.map((uri) => f.gcs.sessions.get(uri)!.aborted),
        (
          await f.local.db.query(
            sql`SELECT 1 FROM voice_recordings WHERE user_id=${userId} AND upload_sessions IS NOT NULL`,
          )
        ).length,
        await versions(),
      );
    };
    expect(await purge("pre-erase")).toEqual({ finished: true });
    expect(seen).toEqual([
      ACCOUNT_SETTLE_SECONDS,
      objects,
      rowsBefore,
      [true],
      0,
      readyVersions,
    ]);
    // Its voice rows go in batches, so the erase's cascade has nothing left.
    expect(await rows()).toBe(0);
    expect(f.gcs.objects.size).toBe(0);
    // A stage queued before the purge does nothing after it: its task finds
    // the account closing, and no transcript is published.
    expect(await f.runTask(0)).toEqual({
      status: 200,
      body: { status: "account_unavailable" },
    });
    expect(
      await f.local.db.query(
        sql`SELECT 1 FROM voice_segments WHERE user_id=${userId}`,
      ),
    ).toEqual([]);
    // And the account takes no new writes, and answers no reads.
    expect((await f.call(token, "GET", "/v1/settings")).status).toBe(403);
    expect(
      await f.call(token, "POST", "/v1/recordings", {
        recording_id: crypto.randomUUID(),
        capture_mode: "mic_only",
        recorded_at: "2026-12-01T17:00:00Z",
        tracks: [{ role: "mic", bytes: mic.length }],
      }),
    ).toMatchObject({ status: 403, body: { error: "account_unavailable" } });
    expect(
      (await f.call(token, "DELETE", `/v1/recordings/${pending.id}`)).status,
    ).toBe(403);
    // Writes that may still land past what is left of the budget: not
    // finished, nothing swept or deleted, and a later marking fences nothing.
    const late = crypto.randomUUID();
    f.gcs.put(`audio/${userId}/${late}/mic.flac`, mic);
    await f.local.db.query(
      sql`INSERT INTO voice_recordings(id,user_id,sync_seq,capture_mode,audio_retention,status,recorded_at)
        VALUES(${late},${userId},2000,'mic_only','keep','transcribing',now())`,
    );
    await f.local.db.query(
      sql`UPDATE voice_accounts SET writes_settle_at=now()+make_interval(secs=>${PURGE_BUDGET_MS / 1000 + 60}) WHERE user_id=${userId}`,
    );
    expect(await purge("pre-erase")).toEqual({ finished: false });
    expect([f.gcs.objects.size, await rows()]).toEqual([1, 1]);
    expect(
      (
        await f.local.db.query<{ v: number }>(
          sql`SELECT stage_version AS v FROM voice_recordings WHERE id=${late}`,
        )
      )[0]!.v,
    ).toBe(0);
    await f.local.db.query(
      sql`UPDATE milton_app.lifecycle SET progress='writing-erased' WHERE operation_id=${operationId}::uuid`,
    );
    await f.local.db.query(
      sql`INSERT INTO milton_app.voice_purge(operation_id,user_id,pre_erased_at)
        VALUES(${operationId}::uuid,${userId},now())`,
    );
    // Post-erase: nothing can still land, so it sweeps at once, pass after
    // pass while each deletes something (each prefix call stops at its
    // limit), until nothing is left.
    f.gcs.limits.deletePrefix = 2;
    for (let n = 0; n < 3; n++)
      f.gcs.put(`audio/${userId}/${late}/part-${n}.flac`, mic);
    expect(await purge("post-erase")).toEqual({ finished: true });
    expect(f.gcs.under(`audio/${userId}/`)).toEqual([]);
    // Objects left that a pass could not delete: not finished, at once.
    f.gcs.limits.deletePrefix = 0;
    f.gcs.put(`audio/${userId}/${late}/stuck.flac`, mic);
    expect(await purge("post-erase")).toEqual({ finished: false });
    // The budget spent during a prefix's deletes: not finished before the
    // next prefix (audio/ untouched), keeping what it did, and no ERROR
    // line; a storage fault is a 5xx.
    f.gcs.limits.deletePrefix = 1;
    f.gcs.put(`audio/${userId}/${late}/part-again.flac`, mic);
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const deletePrefix = f.gcs.client.deletePrefix;
    const sweep = spyOn(f.gcs.client, "deletePrefix");
    try {
      sweep.mockImplementationOnce(async (prefix, options) => {
        const done = await deletePrefix.call(f.gcs.client, prefix, options);
        setSystemTime(new Date(Date.now() + PURGE_BUDGET_MS));
        return done;
      });
      expect(await purge("post-erase")).toEqual({ finished: false });
      setSystemTime();
      expect(sweep).toHaveBeenCalledTimes(1);
      expect(f.gcs.under(`audio/${userId}/`)).toHaveLength(2);
      expect(logged).not.toHaveBeenCalled();
      // A prefix's deletes timed out with the budget spent: not finished, no
      // ERROR line.
      sweep.mockImplementationOnce(async () => {
        setSystemTime(new Date(Date.now() + PURGE_BUDGET_MS));
        throw new DOMException("timed out", "TimeoutError");
      });
      expect(await purge("post-erase")).toEqual({ finished: false });
      setSystemTime();
      expect(logged).not.toHaveBeenCalled();
      sweep.mockRejectedValueOnce(new GoogleError("storage_error", 403));
      expect((await request("post-erase")).status).toBeGreaterThanOrEqual(500);
    } finally {
      setSystemTime();
      sweep.mockRestore();
      logged.mockRestore();
    }
  } finally {
    await f.local.dispose();
  }
});

test("a deletion waits for writes to settle while a removed recording still holds an upload session, however long ago it was removed", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-purge-tombstone");
    // Removed mid-upload: its tombstone keeps the session until the reaper
    // ends it, so the Mac app's bytes may still be landing.
    const { id } = await f.upload(token, { mic });
    expect((await f.call(token, "DELETE", `/v1/recordings/${id}`)).status).toBe(
      200,
    );
    await f.local.db.query(
      sql`UPDATE voice_recordings SET updated_at=now()-make_interval(secs=>${ACCOUNT_SETTLE_SECONDS + 60}) WHERE user_id=${userId}`,
    );
    expect(
      (
        await f.local.db.query<{ open: boolean }>(
          sql`SELECT deleted_at IS NOT NULL AND upload_sessions IS NOT NULL AND lease_id IS NULL AS open FROM voice_recordings WHERE id=${id}`,
        )
      )[0]!.open,
    ).toBe(true);
    await f.local.pg.exec(
      `CREATE ROLE milton_voice_runtime; ${await Bun.file(new URL("../migrations/019-voice-purge.up.sql", import.meta.url)).text()}`,
    );
    const operationId = crypto.randomUUID();
    await f.local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,requester_hash,kind,progress)
        VALUES(${operationId}::uuid,'fixture','voice-purge-tombstone','1',${userId},${"0".repeat(64)},'delete','stripe-ended')`,
    );
    const response = await f.worker(
      new Request("http://worker.example/internal/voice/purge-user", {
        method: "POST",
        headers: { Authorization: `Bearer ${PURGE_SECRET}` },
        body: JSON.stringify({
          operation_id: operationId,
          user_id: userId,
          phase: "pre-erase",
        }),
      }),
    );
    expect(await response.json()).toEqual({ finished: true });
    expect(f.waits.map((ms) => Math.round(ms / 1000))).toEqual([
      ACCOUNT_SETTLE_SECONDS,
    ]);
  } finally {
    await f.local.dispose();
  }
});

test("once a deletion is confirmed the account lock makes no voice_accounts row, even for a writer whose transaction commits after it refuses", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-confirmed-no-row");
    const accounts = async () =>
      (
        await f.local.db.query(
          sql`SELECT 1 FROM voice_accounts WHERE user_id=${userId}`,
        )
      ).length;
    expect(await accounts()).toBe(0);
    await f.local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,requester_hash,kind,progress)
        VALUES(${crypto.randomUUID()}::uuid,'fixture','voice-confirmed-no-row','1',${userId},${"0".repeat(64)},'delete','stripe-ended')`,
    );
    expect(await f.call(token, "GET", "/v1/settings")).toMatchObject({
      status: 403,
      body: { error: "account_unavailable" },
    });
    // A stage's lock answers instead of refusing, and its transaction
    // commits: still no row, so nothing makes the deletion need a purge.
    const task = await f.worker(
      new Request("http://worker.example/internal/voice/tasks/transcribe", {
        method: "POST",
        headers: {
          [WORKER_SECRET_HEADER]: WORKER_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: userId,
          recording_id: crypto.randomUUID(),
          stage_version: 1,
        }),
      }),
    );
    expect(await task.json()).toEqual({ status: "account_unavailable" });
    expect(await accounts()).toBe(0);
  } finally {
    await f.local.dispose();
  }
});

test("a pre-erase whose abort fails answers a fault and still forgets the uploads it ended, keeping the failed one for its retry", async () => {
  const f = await voiceFixture();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const abort = spyOn(f.gcs.client, "abortUploadSession");
  try {
    const { userId, token } = await f.account("voice-purge-clear");
    await f.upload(token, { mic });
    const before = new Set(f.gcs.sessions.keys());
    const second = await f.upload(token, { mic });
    const lateUri = [...f.gcs.sessions.keys()].find((uri) => !before.has(uri))!;
    await f.local.pg.exec(
      `CREATE ROLE milton_voice_runtime; ${await Bun.file(new URL("../migrations/019-voice-purge.up.sql", import.meta.url)).text()}`,
    );
    const operationId = crypto.randomUUID();
    await f.local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,requester_hash,kind,progress)
        VALUES(${operationId}::uuid,'fixture','voice-purge-clear','1',${userId},${"0".repeat(64)},'delete','stripe-ended')`,
    );
    abort.mockImplementation(async (uri) => {
      if (uri === lateUri) throw new GoogleError("storage_error", 503);
    });
    const response = await f.worker(
      new Request("http://worker.example/internal/voice/purge-user", {
        method: "POST",
        headers: { Authorization: `Bearer ${PURGE_SECRET}` },
        body: JSON.stringify({
          operation_id: operationId,
          user_id: userId,
          phase: "pre-erase",
        }),
      }),
    );
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(
      (
        await f.local.db.query<{ id: string }>(
          sql`SELECT id FROM voice_recordings WHERE user_id=${userId} AND upload_sessions IS NOT NULL`,
        )
      ).map((r) => r.id),
    ).toEqual([second.id]);
  } finally {
    abort.mockRestore();
    logged.mockRestore();
    await f.local.dispose();
  }
});

test("a pre-erase whose upload ending is stopped by the budget answers not finished, logs nothing and keeps the sessions for the next call; an abort that fails with budget left is a fault, however long its siblings run", async () => {
  const f = await voiceFixture();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const abort = spyOn(f.gcs.client, "abortUploadSession");
  try {
    const { userId, token } = await f.account("voice-purge-budget");
    const ids = [
      (await f.upload(token, { mic })).id,
      (await f.upload(token, { mic })).id,
    ].sort();
    await f.local.pg.exec(
      `CREATE ROLE milton_voice_runtime; ${await Bun.file(new URL("../migrations/019-voice-purge.up.sql", import.meta.url)).text()}`,
    );
    const operationId = crypto.randomUUID();
    await f.local.db.query(
      sql`INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,requester_hash,kind,progress)
        VALUES(${operationId}::uuid,'fixture','voice-purge-budget','1',${userId},${"0".repeat(64)},'delete','stripe-ended')`,
    );
    const purge = () =>
      f.worker(
        new Request("http://worker.example/internal/voice/purge-user", {
          method: "POST",
          headers: { Authorization: `Bearer ${PURGE_SECRET}` },
          body: JSON.stringify({
            operation_id: operationId,
            user_id: userId,
            phase: "pre-erase",
          }),
        }),
      );
    const objects = f.gcs.objects.size;
    // The aborts time out as the budget runs out.
    abort.mockImplementation(async () => {
      setSystemTime(new Date(Date.now() + PURGE_BUDGET_MS));
      throw new DOMException("timed out", "TimeoutError");
    });
    const response = await purge();
    setSystemTime();
    expect([response.status, await response.json()]).toEqual([
      200,
      { finished: false },
    ]);
    expect(logged).not.toHaveBeenCalled();
    expect(f.gcs.objects.size).toBe(objects);
    const tracked = async () =>
      (
        await f.local.db.query<{ id: string }>(
          sql`SELECT id FROM voice_recordings WHERE user_id=${userId} AND upload_sessions IS NOT NULL ORDER BY id`,
        )
      ).map((r) => r.id);
    expect(await tracked()).toEqual(ids);
    // One abort times out on its own with budget left, while the other is
    // still running when the budget runs out: a fault, not the budget.
    let calls = 0;
    abort.mockImplementation(async () => {
      if (calls++ === 0) throw new DOMException("timed out", "TimeoutError");
      await Bun.sleep(20);
      setSystemTime(new Date(Date.now() + PURGE_BUDGET_MS));
    });
    expect((await purge()).status).toBeGreaterThanOrEqual(500);
    setSystemTime();
    expect(calls).toBe(2);
  } finally {
    setSystemTime();
    abort.mockRestore();
    logged.mockRestore();
    await f.local.dispose();
  }
});

test("a publish refused for its data fails the stage at once, with the store's code where it has one; it would fail on every try", async () => {
  const f = await voiceFixture();
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { token } = await f.account("voice-publish-refused");
    await f.local.pg
      .exec(`CREATE FUNCTION fictional_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fictional refusal' USING ERRCODE = '23514'; END $$;
      CREATE TRIGGER fictional_refuse BEFORE INSERT ON voice_segments FOR EACH ROW EXECUTE FUNCTION fictional_refuse();`);
    const { id } = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect(await f.runTask(0)).toEqual({
      status: 200,
      body: { status: "failed" },
    });
    expect(
      await f.local.db.query(
        sql`SELECT status,attempts,error_code FROM voice_recordings WHERE id=${id}`,
      ),
    ).toEqual([
      { status: "failed", attempts: 0, error_code: "check_violation" },
    ]);
    expect(printed.mock.calls.map(([line]) => String(line))).toContain(
      stageFailedLine("transcribe", "check_violation"),
    );
    // Any other integrity or data error (here a not-null, 23502) would be
    // refused on every try too: it fails at once, not as unavailable.
    await f.local.pg.exec(
      `CREATE OR REPLACE FUNCTION fictional_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fictional refusal' USING ERRCODE = '23502'; END $$;`,
    );
    const again = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${again.id}/finalize`);
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "failed",
    });
    expect(
      await f.local.db.query(
        sql`SELECT attempts,error_code FROM voice_recordings WHERE id=${again.id}`,
      ),
    ).toEqual([{ attempts: 0, error_code: "publish_failed" }]);
  } finally {
    logged.mockRestore();
    printed.mockRestore();
    await f.local.dispose();
  }
});

test("an utterance timed before the track's start is kept at its start, not refused by the segment check", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-early-times");
    f.provider.provider.transcribeTrack = async (input) => ({
      provider: "gemini",
      model: "fixture-transcribe",
      audioSeconds: input.durationMs / 1000,
      utterances: [
        {
          speakerLabel: "A",
          startMs: -500,
          endMs: -100,
          text: "Fictional early words.",
          words: [],
        },
      ],
    });
    const { id } = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect((await f.runTask(0)).body).toEqual({ status: "transcript_ready" });
    expect(
      await f.local.db.query(
        sql`SELECT start_ms,end_ms FROM voice_segments WHERE user_id=${userId} AND recording_id=${id}`,
      ),
    ).toEqual([{ start_ms: 0, end_ms: 0 }]);
  } finally {
    await f.local.dispose();
  }
});

test("a summary is stored as written, so search finds an email in it; the app's detail and the synced file serve it inert", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-summary-email");
    // The model's reply, through the real parse.
    f.summarizer.summarizer.summarize = async (input) =>
      parseSummaryResponse(
        {
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: "Fictional deck review",
                      tldr: "Send the deck.",
                      markdown:
                        "## Next\n- Send the deck to dana@ridgeway.example",
                    }),
                  },
                ],
              },
            },
          ],
        },
        input.speakers,
      );
    const { id } = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    await f.runTask(0);
    expect((await f.runTask(1)).body).toEqual({ status: "ready" });
    const found = await voiceTranscripts(f.local.db, userId).search({
      query: "dana@ridgeway.example",
    });
    expect(found.results.map((r) => r.kind)).toEqual(["summary"]);
    const detail = await f.call(token, "GET", `/v1/recordings/${id}`);
    expect(detail.body.summary.markdown).toContain(
      "dana\u2060@ridgeway.example",
    );
    const synced = await f.call(token, "GET", "/v1/sync?after_seq=0");
    expect(synced.body.items[0].markdown).toContain(
      "dana\u2060@ridgeway.example",
    );
  } finally {
    await f.local.dispose();
  }
});

test("bodies are bounded before sign-in; create refuses no allowance, too many waiting and a changed retry", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-guards");
    const big = await f.call("not-a-token", "POST", "/v1/recordings", {
      padding: "x".repeat(70_000),
    });
    expect(big).toMatchObject({
      status: 413,
      body: { error: "request_too_large" },
    });
    const create = (id: string, bytes = mic.length) =>
      f.call(token, "POST", "/v1/recordings", {
        recording_id: id,
        capture_mode: "mic_only",
        recorded_at: "2026-12-01T17:00:00Z",
        tracks: [{ role: "mic", bytes }],
      });
    const id = crypto.randomUUID();
    const made = await create(id);
    expect((await create(id)).body.upload_sessions).toEqual(
      made.body.upload_sessions,
    );
    expect(await create(id, mic.length + 1)).toMatchObject({
      status: 409,
      body: { error: "recording_exists" },
    });
    await f.local.db.query(
      sql`INSERT INTO voice_recordings(id,user_id,sync_seq,capture_mode,audio_retention,status,recorded_at)
        SELECT gen_random_uuid(),${userId},1000+g,'mic_only','keep','uploading',now() FROM generate_series(1,19) g`,
    );
    expect(await create(crypto.randomUUID())).toMatchObject({
      status: 429,
      body: { error: "too_many_pending" },
    });
    // A trial holds at most 2 paused: a third is refused at create, and a
    // finalize that would pause past them changes nothing.
    await f.local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await f.local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES(${userId},now(),'trialing')`,
    );
    await f.local.db.query(
      sql`INSERT INTO voice_usage_periods(user_id,period_key,billed_seconds) VALUES(${userId},'trial',3600)`,
    );
    await f.local.db.query(
      sql`DELETE FROM voice_recordings WHERE user_id=${userId} AND id<>${id} AND sync_seq>1002`,
    );
    await f.local.db.query(
      sql`UPDATE voice_recordings SET status='quota_paused' WHERE user_id=${userId} AND id<>${id}`,
    );
    expect(await create(crypto.randomUUID())).toMatchObject({
      status: 429,
      body: { error: "too_many_pending" },
    });
    f.gcs.upload(made.body.upload_sessions[0].upload_url, mic);
    expect(
      await f.call(token, "POST", `/v1/recordings/${id}/finalize`),
    ).toMatchObject({ status: 429, body: { error: "too_many_pending" } });
    expect(
      (await f.call(token, "GET", `/v1/recordings/${id}`)).body.status,
    ).toBe("uploading");
    await f.local.db.query(
      sql`UPDATE trial_accounts SET subscription_status='canceled' WHERE user_id=${userId}`,
    );
    expect(await create(crypto.randomUUID())).toMatchObject({
      status: 402,
      body: { error: "subscription_required" },
    });
    // With the trial ended (no paid period) the trial's cap still holds: an
    // upload opened during it cannot pause past 2.
    expect(
      await f.call(token, "POST", `/v1/recordings/${id}/finalize`),
    ).toMatchObject({ status: 429, body: { error: "too_many_pending" } });
  } finally {
    await f.local.dispose();
  }
});

test("each Gemini call counts as it returns, a reply that arrives counts even unread, a deletion stops the next one, and a refused file fails at once", async () => {
  // One window at a time, so "the next call" is one not yet started: with
  // more, both tracks' windows start together.
  const f = await voiceFixture({ windowConcurrency: 1 });
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const failedLines = () =>
    printed.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("voice_stage_failed"));
  try {
    const { userId, token } = await f.account("voice-usage");
    const gemini = async () =>
      Number(
        (
          await f.local.db.query<{ s: number }>(
            sql`SELECT coalesce(sum(gemini_seconds),0)::int AS s FROM voice_usage_periods WHERE user_id=${userId}`,
          )
        )[0]!.s,
      );
    // Deleted after the system track's call: the mic is never sent.
    const { id } = await f.upload(token, { mic, system });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    const transcribe = f.provider.provider.transcribeTrack;
    f.provider.provider.transcribeTrack = async (input) => {
      const result = await transcribe(input);
      await f.call(token, "DELETE", `/v1/recordings/${id}`);
      return result;
    };
    expect((await f.runTask(0)).body).toEqual({ status: "discarded" });
    expect(f.provider.calls.map((c) => c.trackRole)).toEqual(["system"]);
    expect(await gemini()).toBe(2);
    f.provider.provider.transcribeTrack = transcribe;
    // Counted once each, never again when the transcript is stored.
    const kept = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${kept.id}/finalize`);
    expect((await f.runTask(1)).body).toEqual({ status: "transcript_ready" });
    expect(await gemini()).toBe(4);
    // A track that is not the file finalize checked is never retried.
    const bad = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${bad.id}/finalize`);
    f.gcs.put(`audio/${userId}/${bad.id}/mic.flac`, mic.slice(0, -2));
    // A discard and a transcript print no stage-failed line.
    expect(failedLines()).toEqual([]);
    expect(await f.runTask(3)).toEqual({
      status: 200,
      body: { status: "failed" },
    });
    // The failure prints one line with the code the store recorded, and
    // nothing that names the account or recording.
    const [stored] = await f.local.db.query<{ error_code: string }>(
      sql`SELECT error_code FROM voice_recordings WHERE user_id=${userId} AND id=${bad.id}`,
    );
    expect(failedLines()).toEqual([
      stageFailedLine("transcribe", stored!.error_code),
    ]);
    expect(JSON.parse(failedLines()[0]!)).toEqual({
      severity: "ERROR",
      message: "voice_stage_failed",
      stage: "transcribe",
      reason: stored!.error_code,
    });
    // A reply that arrived but could not be read was paid for: it counts as
    // the audio sent, though the stage retries; an error status does not.
    const replies = [
      new Response("{}", { status: 200 }),
      new Response("", { status: 503 }),
    ];
    f.provider.provider.transcribeTrack = createGeminiTranscriptionProvider({
      project: "fictional-project",
      accessToken: async () => "fictional-token",
      fetch: (async () => replies.shift()!) as unknown as typeof fetch,
    }).transcribeTrack;
    const unread = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${unread.id}/finalize`);
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "retry",
    });
    expect(await gemini()).toBe(6);
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "retry",
    });
    expect(await gemini()).toBe(6);
    // A reply refused as blocked was paid for and fails at once; the
    // person's Retry fails it again from its kept marker, paying nothing.
    let refused = 0;
    f.provider.provider.transcribeTrack = async () => {
      refused++;
      throw new TranscriptionError("blocked", false, undefined, true);
    };
    const blocked = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${blocked.id}/finalize`);
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "failed",
    });
    expect(await gemini()).toBe(8);
    expect(
      (await f.call(token, "POST", `/v1/recordings/${blocked.id}/retry`)).body,
    ).toEqual({ status: "transcribing" });
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "failed",
    });
    expect([refused, await gemini()]).toEqual([1, 8]);
  } finally {
    printed.mockRestore();
    await f.local.dispose();
  }
});

test("a window transcribed once is kept until published: a retry re-uses it without paying or counting again, and a deletion removes it", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-kept-windows");
    const gemini = async () =>
      Number(
        (
          await f.local.db.query<{ s: number }>(
            sql`SELECT coalesce(sum(gemini_seconds),0)::int AS s FROM voice_usage_periods WHERE user_id=${userId}`,
          )
        )[0]!.s,
      );
    const transcribe = f.provider.provider.transcribeTrack;
    // The system track comes back; the mic's call meets an outage.
    f.provider.provider.transcribeTrack = async (input) => {
      if (input.trackRole === "mic")
        throw new TranscriptionError("http_error", true, 503);
      return transcribe(input);
    };
    const { id } = await f.upload(token, { mic, system });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect((await f.runTask(0)).body).toEqual({ status: "retry" });
    const kept = f.gcs.under(`stt-raw/${userId}/${id}/`);
    expect(kept).toEqual([
      expect.stringMatching(/\/system-0-[0-9a-f]{32}\.json$/),
    ]);
    expect(await gemini()).toBe(2);
    // An outage reading the kept window ends the try for later: the window
    // is never paid for again because its copy could not be read.
    const read = f.gcs.client.read;
    f.gcs.client.read = async (object, options) => {
      if (object.startsWith("stt-raw/"))
        throw new GoogleError("storage_error", 503);
      return read(object, options);
    };
    expect((await f.runTask(1)).body).toEqual({ status: "retry" });
    f.gcs.client.read = read;
    expect(f.provider.calls.map((c) => c.trackRole)).toEqual(["system"]);
    // The retry pays for the mic only, and counts only it; each kept
    // window is looked for with one read, no separate metadata call.
    f.provider.provider.transcribeTrack = transcribe;
    const head = spyOn(f.gcs.client, "head");
    expect((await f.runTask(2)).body).toEqual({ status: "transcript_ready" });
    expect(head).not.toHaveBeenCalled();
    head.mockRestore();
    expect(f.provider.calls.map((c) => c.trackRole)).toEqual(["system", "mic"]);
    expect(await gemini()).toBe(4);
    const [segments] = await f.local.db.query<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM voice_segments WHERE recording_id=${id}`,
    );
    expect(segments!.n).toBe(2);
    // Published: the kept windows are gone.
    expect(f.gcs.under(`stt-raw/${userId}/${id}/`)).toEqual([]);
    // Deleting a recording removes its kept windows with its audio.
    f.provider.provider.transcribeTrack = async (input) => {
      if (input.trackRole === "mic")
        throw new TranscriptionError("http_error", true, 503);
      return transcribe(input);
    };
    const removed = await f.upload(token, { mic, system });
    await f.call(token, "POST", `/v1/recordings/${removed.id}/finalize`);
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "retry",
    });
    expect(f.gcs.under(`stt-raw/${userId}/${removed.id}/`)).toHaveLength(1);
    await f.call(token, "DELETE", `/v1/recordings/${removed.id}`);
    expect(f.gcs.under(`stt-raw/${userId}/${removed.id}/`)).toEqual([]);
  } finally {
    await f.local.dispose();
  }
});

test("a call that returns after its recording was deleted writes nothing, and the deletion is confirmed only once no such write can land", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-late-window");
    const written: string[] = [];
    const write = f.gcs.client.write;
    f.gcs.client.write = async (object, bytes, options) => {
      written.push(object);
      return write(object, bytes, options);
    };
    const { id } = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    // The person deletes the recording while its call is running.
    const transcribe = f.provider.provider.transcribeTrack;
    f.provider.provider.transcribeTrack = async (input) => {
      const result = await transcribe(input);
      await f.call(token, "DELETE", `/v1/recordings/${id}`);
      return result;
    };
    expect((await f.runTask(0)).body).toEqual({ status: "discarded" });
    expect(written.filter((o) => o.startsWith("stt-raw/"))).toEqual([]);
    expect(f.gcs.under(`stt-raw/${userId}/${id}/`)).toEqual([]);
    const cleared = async () =>
      (
        await f.local.db.query<{ at: Date | null }>(
          sql`SELECT storage_cleared_at AS at FROM voice_recordings WHERE id=${id}`,
        )
      )[0]!.at;
    const reap = async () =>
      (await (
        await f.worker(
          new Request("http://worker.example/internal/voice/reap", {
            method: "POST",
            headers: { [WORKER_SECRET_HEADER]: WORKER_SECRET },
          }),
        )
      ).json()) as { cleared: number };
    // Confirmed gone only by a clear begun once no write that passed its
    // check could still land.
    expect(await cleared()).toBeNull();
    expect((await reap()).cleared).toBe(0);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET deleted_at=now()-make_interval(secs=>${RECORDING_SETTLE_SECONDS + 1}) WHERE id=${id}`,
    );
    expect((await reap()).cleared).toBe(1);
    expect(await cleared()).not.toBeNull();
  } finally {
    await f.local.dispose();
  }
});

test("a window that fails stops no sibling already in flight: its paid call finishes and is kept for the retry", async () => {
  const f = await voiceFixture();
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { userId, token } = await f.account("voice-pool-siblings");
    const transcribe = f.provider.provider.transcribeTrack;
    let micFailed!: () => void;
    const failedFirst = new Promise<void>((done) => (micFailed = done));
    // The system window is still running when the mic's fails.
    f.provider.provider.transcribeTrack = async (input) => {
      if (input.trackRole === "mic") {
        micFailed();
        throw new TranscriptionError("http_error", true, 503);
      }
      await failedFirst;
      input.signal?.throwIfAborted();
      return transcribe(input);
    };
    const { id } = await f.upload(token, { mic, system });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect((await f.runTask(0)).body).toEqual({ status: "retry" });
    expect(f.gcs.under(`stt-raw/${userId}/${id}/`)).toEqual([
      expect.stringMatching(/\/system-0-[0-9a-f]{32}\.json$/),
    ]);
  } finally {
    quiet.mockRestore();
    await f.local.dispose();
  }
});

test("a try that runs out of time keeps what finished and goes on at once, using no slot and printing nothing; one that kept nothing uses a slot", async () => {
  let clock = Date.now();
  const f = await voiceFixture({ windowConcurrency: 1, now: () => clock });
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { userId, token } = await f.account("voice-deadline");
    const state = async (id: string) =>
      (
        await f.local.db.query<{ attempts: number; error_code: string | null }>(
          sql`SELECT attempts,error_code FROM voice_recordings WHERE user_id=${userId} AND id=${id}`,
        )
      )[0]!;
    const transcribe = f.provider.provider.transcribeTrack;
    // The system window's call takes all but 20 s of the stage's time,
    // too little for the mic's to start.
    f.provider.provider.transcribeTrack = async (input) => {
      const result = await transcribe(input);
      clock += STAGE_TIMEOUT_MS - 20_000;
      return result;
    };
    const { id } = await f.upload(token, { mic, system });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect((await f.runTask(0)).body).toEqual({ status: "continued" });
    expect(f.provider.calls.map((c) => c.trackRole)).toEqual(["system"]);
    expect(f.tasks.queued.at(-1)!.at).toBeUndefined();
    expect(await state(id)).toEqual({ attempts: 0, error_code: null });
    expect(printed.mock.calls).toEqual([]);
    // The next try goes on from there, re-using the system window.
    f.provider.provider.transcribeTrack = transcribe;
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "transcript_ready",
    });
    expect(f.provider.calls.map((c) => c.trackRole)).toEqual(["system", "mic"]);
    // Reading the tracks took the whole stage: nothing kept, a slot used.
    const read = f.gcs.client.read;
    f.gcs.client.read = async (object, options) => {
      clock += STAGE_TIMEOUT_MS;
      return read(object, options);
    };
    const slow = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${slow.id}/finalize`);
    const index = f.tasks.queued.length - 1;
    expect((await f.runTask(index)).body).toEqual({ status: "retry" });
    expect(f.provider.calls).toHaveLength(2);
    expect(await state(slow.id)).toEqual({
      attempts: 1,
      error_code: "deadline",
    });
    expect(f.tasks.queued.at(-1)!.at).toBeDefined();
  } finally {
    printed.mockRestore();
    await f.local.dispose();
  }
});

test("a window whose reply is cut off is split into three pieces at its pauses, stitched and kept, and not paid for whole again; a piece cut off is split again down to the floor, below which it fails", async () => {
  const f = await voiceFixture();
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { userId, token } = await f.account("voice-truncated");
    const transcribe = f.provider.provider.transcribeTrack;
    // Three minutes, one window; pauses at 40, 80, 120 and 170 s, so with
    // pieces of at most 120 s the planner cuts at 80 and 170 s: [0, 80.5 s),
    // [50.5 s, 170.5 s) and [140.5 s, 180 s).
    const long = toneFlac(180_000, [
      [100, 40_000],
      [41_000, 80_000],
      [81_000, 120_000],
      [121_000, 170_000],
      [171_000, 178_000],
    ]);
    let outage = true;
    f.provider.provider.transcribeTrack = async (input) => {
      if (input.durationMs > 120_000) {
        f.provider.calls.push(input);
        throw new TranscriptionError("cut_off", false, undefined, true);
      }
      if (input.durationMs === 120_000 && outage) {
        outage = false;
        f.provider.calls.push(input);
        throw new TranscriptionError("http_error", true, 503);
      }
      return transcribe(input);
    };
    const read = spyOn(f.gcs.client, "read");
    const { id } = await f.upload(token, { mic: long });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    // The first piece is kept, so the outage on the second uses no slot.
    expect((await f.runTask(0)).body).toEqual({ status: "retry" });
    // Its pieces are cut from the samples still at hand: the track is read
    // and decoded once.
    const audio = `audio/${userId}/${id}/mic.flac`;
    expect(read.mock.calls.filter(([o]) => o === audio).length).toBe(1);
    const [row] = await f.local.db.query<{ attempts: number }>(
      sql`SELECT attempts FROM voice_recordings WHERE id=${id}`,
    );
    expect(row!.attempts).toBe(0);
    // The retry pays for the second and third pieces only.
    expect((await f.runTask(1)).body).toEqual({ status: "transcript_ready" });
    expect(f.provider.calls.map((c) => [c.offsetMs, c.durationMs])).toEqual([
      [0, 180_000],
      [0, 80_505],
      [50_505, 120_000],
      [50_505, 120_000],
      [140_505, 39_495],
    ]);
    const segments = await f.local.db.query<{ text: string }>(
      sql`SELECT text FROM voice_segments WHERE user_id=${userId} AND recording_id=${id}`,
    );
    expect(segments.map((s) => s.text)).toEqual([
      "Fictional mic words about lunch.",
    ]);
    // A piece cut off again is split again while it sends at least
    // SPLIT_FLOOR_MS. Each cut-off reply keeps a marker, and keeping one is
    // progress: a try whose only gain was the window's marker uses no slot,
    // and no try pays for a cut-off call twice.
    const failOnce = new Set([80_505, 69_990]);
    f.provider.provider.transcribeTrack = async (input) => {
      if (input.durationMs >= SPLIT_FLOOR_MS) {
        f.provider.calls.push(input);
        throw new TranscriptionError("cut_off", false, undefined, true);
      }
      if (failOnce.delete(input.durationMs)) {
        f.provider.calls.push(input);
        throw new TranscriptionError("http_error", true, 503);
      }
      return transcribe(input);
    };
    const again = await f.upload(token, { mic: long });
    await f.call(token, "POST", `/v1/recordings/${again.id}/finalize`);
    const from = f.provider.calls.length;
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "retry",
    });
    const [kept] = await f.local.db.query<{ attempts: number }>(
      sql`SELECT attempts FROM voice_recordings WHERE id=${again.id}`,
    );
    expect(kept!.attempts).toBe(0);
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "retry",
    });
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "transcript_ready",
    });
    // The window, then its second piece (120 s, at the floor), each cut off
    // once and never sent again; that piece's own pieces stitched in.
    expect(
      f.provider.calls.slice(from).map((c) => [c.offsetMs, c.durationMs]),
    ).toEqual([
      [0, 180_000],
      [0, 80_505],
      [0, 80_505],
      [50_505, 120_000],
      [50_505, 69_990],
      [50_505, 69_990],
      [90_495, 80_010],
      [140_505, 39_495],
    ]);
    // Each split numbers its pieces from 1 again, yet no piece's copy has
    // another's name, so a late delete of one cannot remove the other.
    const sent = new Map(
      f.provider.calls
        .slice(from)
        .map((c) => [`${c.offsetMs}/${c.durationMs}`, c.audio.uri]),
    );
    expect(new Set(sent.values()).size).toBe(sent.size);
    // A piece cut off below SPLIT_FLOOR_MS is a real failure.
    f.provider.provider.transcribeTrack = async (input) => {
      f.provider.calls.push(input);
      throw new TranscriptionError("cut_off", false, undefined, true);
    };
    const cut = await f.upload(token, { mic: long });
    await f.call(token, "POST", `/v1/recordings/${cut.id}/finalize`);
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "failed",
    });
    expect(f.provider.calls.slice(-2).map((c) => c.durationMs)).toEqual([
      180_000, 80_505,
    ]);
    // Recorded as cut off, apart from a short file's `truncated`.
    expect(
      await f.local.db.query(
        sql`SELECT error_code FROM voice_recordings WHERE id=${cut.id}`,
      ),
    ).toEqual([{ error_code: "cut_off" }]);
  } finally {
    quiet.mockRestore();
    await f.local.dispose();
  }
});

test("a window whose paid reply cannot be read fails after UNREADABLE_TRIES calls, and costs a try that kept other windows no slot", async () => {
  const f = await voiceFixture();
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { token } = await f.account("voice-unreadable");
    const transcribe = f.provider.provider.transcribeTrack;
    // One window cut off and split into pieces (as above): the first piece
    // is kept, the second's reply arrives and cannot be read, every time.
    let unreadable = 0;
    f.provider.provider.transcribeTrack = async (input) => {
      if (input.durationMs > 120_000)
        throw new TranscriptionError("cut_off", false, undefined, true);
      if (input.durationMs === 120_000) {
        unreadable++;
        throw new TranscriptionError(
          "malformed_response",
          true,
          undefined,
          true,
        );
      }
      return transcribe(input);
    };
    const long = toneFlac(180_000, [
      [100, 40_000],
      [41_000, 80_000],
      [81_000, 120_000],
      [121_000, 170_000],
      [171_000, 178_000],
    ]);
    const { id } = await f.upload(token, { mic: long });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    const state = () =>
      f.local.db.query(
        sql`SELECT status,attempts,error_code FROM voice_recordings WHERE id=${id}`,
      );
    // Kept the cut-off marker and the first piece: no slot used.
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "retry",
    });
    expect(await state()).toEqual([
      { status: "transcribing", attempts: 0, error_code: "malformed_response" },
    ]);
    // Nothing new kept: a slot each, as for any error that may pass, until
    // the UNREADABLE_TRIES-th unreadable reply fails it.
    for (let n = 2; n < UNREADABLE_TRIES; n++)
      expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
        status: "retry",
      });
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "failed",
    });
    expect(unreadable).toBe(UNREADABLE_TRIES);
    expect(await state()).toEqual([
      {
        status: "failed",
        attempts: UNREADABLE_TRIES - 2,
        error_code: "malformed_response",
      },
    ]);
    // The person's Retry, while the count is still stored, starts it again:
    // the window is called once more, and that reply is its first.
    expect(
      (await f.call(token, "POST", `/v1/recordings/${id}/retry`)).status,
    ).toBe(200);
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "retry",
    });
    expect(unreadable).toBe(UNREADABLE_TRIES + 1);
    expect(await state()).toEqual([
      { status: "transcribing", attempts: 1, error_code: "malformed_response" },
    ]);
  } finally {
    quiet.mockRestore();
    await f.local.dispose();
  }
});

test("in a long call a window unreadable every try waits by its own count, as in a short one, while the windows beside it are kept", async () => {
  const f = await voiceFixture();
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { token } = await f.account("voice-unreadable-long");
    const transcribe = f.provider.provider.transcribeTrack;
    // Twenty minutes of speech: three windows, sent together. The first is
    // unreadable every time; the second meets an outage on its first call.
    let outage = true;
    f.provider.provider.transcribeTrack = async (input) => {
      if (input.offsetMs === 0)
        throw new TranscriptionError(
          "malformed_response",
          true,
          undefined,
          true,
        );
      if (input.offsetMs > 0 && input.offsetMs < 600_000 && outage) {
        outage = false;
        throw new TranscriptionError("http_error", true, 503);
      }
      return transcribe(input);
    };
    const long = toneFlac(1_200_000, [[100, 1_199_900]]);
    const { id } = await f.upload(token, { mic: long });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    const tries = [];
    for (let n = 0; n < UNREADABLE_TRIES; n++) {
      const sent = f.provider.calls.length;
      const { body } = await f.runTask(f.tasks.queued.length - 1);
      const [row] = await f.local.db.query<{ attempts: number; wait: number }>(
        sql`SELECT attempts,round(extract(epoch FROM next_attempt_at-now()))::int AS wait FROM voice_recordings WHERE id=${id}`,
      );
      tries.push({
        status: body.status,
        // Windows newly kept: the try's progress.
        kept: f.provider.calls.length - sent,
        attempts: row!.attempts,
        ...(body.status === "retry" ? { wait: row!.wait } : {}),
      });
    }
    // The fake records only calls that returned. The first two tries keep a
    // window each and use no slot, yet wait 30 s and then 2 min; the rest
    // keep nothing and use a slot each; the fifth unreadable reply fails it.
    expect(f.provider.calls).toHaveLength(2);
    expect(tries).toEqual([
      { status: "retry", kept: 1, attempts: 0, wait: RETRY_SECONDS[0] },
      { status: "retry", kept: 1, attempts: 0, wait: RETRY_SECONDS[1] },
      { status: "retry", kept: 0, attempts: 1, wait: RETRY_SECONDS[2] },
      { status: "retry", kept: 0, attempts: 2, wait: RETRY_SECONDS[3] },
      { status: "failed", kept: 0, attempts: 2 },
    ]);
  } finally {
    quiet.mockRestore();
    await f.local.dispose();
  }
});

test("a usage write that keeps failing loses no transcript, only its count, and logs one line naming nothing", async () => {
  const f = await voiceFixture();
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { userId, token } = await f.account("voice-usage-write");
    const { id } = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    // Every try of the call's usage write meets a dropped connection.
    const transaction = f.local.db.transaction;
    let refuse = 0;
    f.local.db.transaction = (async (work: never) => {
      if (refuse > 0) {
        refuse--;
        throw new Error("fictional connection reset");
      }
      return transaction.call(f.local.db, work);
    }) as typeof transaction;
    const transcribe = f.provider.provider.transcribeTrack;
    f.provider.provider.transcribeTrack = async (input) => {
      const heard = await transcribe(input);
      refuse = 3;
      return heard;
    };
    expect((await f.runTask(0)).body).toEqual({ status: "transcript_ready" });
    expect(refuse).toBe(0);
    // The provider's seconds go uncounted; the transcript's still settle.
    const [usage] = await f.local.db.query<{ g: number; b: number }>(
      sql`SELECT gemini_seconds::int AS g,billed_seconds::int AS b FROM voice_usage_periods WHERE user_id=${userId}`,
    );
    expect(usage).toEqual({ g: 0, b: 2 });
    const lines = quiet.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("voice_usage"));
    expect(lines).toEqual([
      JSON.stringify({
        event: "unexpected_error",
        where: "voice_usage",
        class: "StoreError",
        code: "store_unavailable",
      }),
    ]);
  } finally {
    quiet.mockRestore();
    await f.local.dispose();
  }
});

test("a summary that fails for good prints one stage-failed line; a silent call prints none; a failed re-summarize keeps the stored summary", async () => {
  const f = await voiceFixture();
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const failedLines = () =>
    printed.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("voice_stage_failed"));
  try {
    const { token } = await f.account("voice-summary-failed");
    // Nobody spoke: the summary fails as no_speech, a normal outcome.
    const transcribe = f.provider.provider.transcribeTrack;
    f.provider.provider.transcribeTrack = async (input) => ({
      ...(await transcribe(input)),
      utterances: [],
    });
    const silent = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${silent.id}/finalize`);
    expect((await f.runTask(0)).body).toEqual({ status: "transcript_ready" });
    expect((await f.runTask(1)).body).toEqual({ status: "summary_failed" });
    expect(failedLines()).toEqual([]);
    f.provider.provider.transcribeTrack = transcribe;
    // A blocked reply is never retried: one line, its fixed code.
    const spoken = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${spoken.id}/finalize`);
    expect((await f.runTask(2)).body).toEqual({ status: "transcript_ready" });
    // The transcript cannot be read (a database outage after the lease, its
    // own transaction): the stage ends as a retry, answered 200, and lets its
    // lease go.
    const transaction = f.local.db.transaction;
    let transactions = 0;
    f.local.db.transaction = (async (work: never) => {
      if (++transactions < 2) return transaction.call(f.local.db, work);
      f.local.db.transaction = transaction;
      throw new Error("fictional connection reset");
    }) as typeof transaction;
    expect(await f.runTask(3)).toEqual({
      status: 200,
      body: { status: "retry" },
    });
    const [held] = await f.local.db.query<{ lease_id: string | null }>(
      sql`SELECT lease_id FROM voice_recordings WHERE id=${spoken.id}`,
    );
    expect(held!.lease_id).toBeNull();
    const summarize = f.summarizer.summarizer.summarize;
    f.summarizer.summarizer.summarize = async () => {
      throw new SummarizeError("blocked");
    };
    expect(await f.runTask(4)).toEqual({
      status: 200,
      body: { status: "summary_failed" },
    });
    expect(failedLines()).toEqual([stageFailedLine("summarize", "blocked")]);
    // A re-summarize that fails where a summary is stored keeps serving it:
    // the recording ends ready, the failure's code recorded.
    f.summarizer.summarizer.summarize = summarize;
    const summarized = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${summarized.id}/finalize`);
    expect((await f.runTask(5)).body).toEqual({ status: "transcript_ready" });
    expect((await f.runTask(6)).body).toEqual({ status: "ready" });
    expect(
      (
        await f.call(
          token,
          "POST",
          `/v1/recordings/${summarized.id}/resummarize`,
        )
      ).status,
    ).toBe(202);
    f.summarizer.summarizer.summarize = async () => {
      throw new SummarizeError("blocked");
    };
    expect((await f.runTask(f.tasks.queued.length - 1)).body).toEqual({
      status: "ready",
    });
    const [kept] = await f.local.db.query<{
      status: string;
      error_code: string | null;
      summaries: number;
    }>(
      sql`SELECT status,error_code,(SELECT count(*)::int FROM voice_summaries WHERE recording_id=${summarized.id}) AS summaries FROM voice_recordings WHERE id=${summarized.id}`,
    );
    expect(kept).toEqual({
      status: "ready",
      error_code: "blocked",
      summaries: 1,
    });
  } finally {
    printed.mockRestore();
    quiet.mockRestore();
    await f.local.dispose();
  }
});

test("a removal stands when storage can't be cleared, and the reaper finishes it; it also ends stale uploads, 30d audio, failed delete_after_stt audio after 7 days, paused audio after 60 days, and orphans", async () => {
  const f = await voiceFixture();
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { userId, token } = await f.account("voice-reaper");
    const column = async (id: string, name: string) =>
      (
        await f.local.db.query<Record<string, unknown>>(
          sql`SELECT ${sql.raw(name)} AS v FROM voice_recordings WHERE id=${id}`,
        )
      )[0]!.v;
    // Removed while Cloud Storage refuses: the tombstone keeps what it owes.
    const removed = await f.upload(token, { mic });
    f.gcs.faults.abort = true;
    expect(
      (await f.call(token, "DELETE", `/v1/recordings/${removed.id}`)).status,
    ).toBe(200);
    f.gcs.faults.abort = false;
    expect(await column(removed.id, "storage_cleared_at")).toBeNull();
    expect(await column(removed.id, "upload_sessions")).not.toBeNull();
    // Cleared by the reaper once no stage write can still land.
    await f.local.db.query(
      sql`UPDATE voice_recordings SET deleted_at=now()-make_interval(secs=>${RECORDING_SETTLE_SECONDS + 1}) WHERE id=${removed.id}`,
    );
    // Transcribed under 30d retention, finalized 31 days ago; plus two
    // failed 30d recordings finalized as long ago, one failed 8 days ago and
    // one just now (it waited paused): that one keeps its days to Retry.
    const old = await f.upload(token, { mic }, { audio_retention: "30d" });
    await f.call(token, "POST", `/v1/recordings/${old.id}/finalize`);
    await f.runTask(0);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET finalized_at=now()-interval '31 days' WHERE id=${old.id}`,
    );
    const oldFailed = await f.upload(
      token,
      { mic },
      { audio_retention: "30d" },
    );
    await f.call(token, "POST", `/v1/recordings/${oldFailed.id}/finalize`);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET status='failed',finalized_at=now()-interval '31 days',status_changed_at=now()-interval '8 days' WHERE id=${oldFailed.id}`,
    );
    const lateFailed = await f.upload(
      token,
      { mic },
      { audio_retention: "30d" },
    );
    await f.call(token, "POST", `/v1/recordings/${lateFailed.id}/finalize`);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET status='failed',finalized_at=now()-interval '31 days',status_changed_at=now() WHERE id=${lateFailed.id}`,
    );
    // Failed under delete_after_stt: kept 7 days for the person's Retry.
    const failedAt = async (days: number) => {
      const { id } = await f.upload(
        token,
        { mic },
        { audio_retention: "delete_after_stt" },
      );
      await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
      await f.local.db.query(
        sql`UPDATE voice_recordings SET status='failed',status_changed_at=now()-make_interval(days=>${days}) WHERE id=${id}`,
      );
      return id;
    };
    const failedLong = await failedAt(8);
    const failedLately = await failedAt(6);
    // Past its retention time a Retry is refused, as the reaper may be
    // deleting its audio.
    expect(
      await f.call(token, "POST", `/v1/recordings/${failedLong}/retry`),
    ).toMatchObject({ status: 409, body: { error: "audio_gone" } });
    // An upload left for over a day (made before the trial below, which
    // holds 2 paused recordings at most).
    const stale = await f.upload(token, { mic });
    await f.local.db.query(
      sql`UPDATE voice_recordings SET updated_at=now()-interval '25 hours' WHERE id=${stale.id}`,
    );
    // Paused over quota for a month: kept for the next period.
    await f.local.db.query(sql`UPDATE store_config SET trials_enabled=true`);
    await f.local.db.query(
      sql`INSERT INTO trial_accounts(user_id,started_at,subscription_status) VALUES(${userId},now(),'trialing') ON CONFLICT (user_id) DO UPDATE SET subscription_status='trialing'`,
    );
    await f.local.db.query(
      sql`INSERT INTO voice_usage_periods(user_id,period_key,billed_seconds) VALUES(${userId},'trial',3599)`,
    );
    const paused = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${paused.id}/finalize`);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET status_changed_at=now()-interval '30 days' WHERE id=${paused.id}`,
    );
    // Paused for 61 days: its audio goes and it ends failed.
    const expired = await f.upload(token, { mic });
    await f.call(token, "POST", `/v1/recordings/${expired.id}/finalize`);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET status_changed_at=now()-interval '61 days' WHERE id=${expired.id}`,
    );
    // Audio no recording owns.
    const orphan = `audio/${userId}/${crypto.randomUUID()}/mic.flac`;
    const fresh = `audio/${userId}/${crypto.randomUUID()}/mic.flac`;
    // The same shape under a prefix the voice services never write: not
    // theirs to judge, however old.
    const foreign = `exports/${userId}/${crypto.randomUUID()}/mic.flac`;
    f.gcs.put(orphan, mic);
    f.gcs.put(fresh, mic);
    f.gcs.put(foreign, mic);
    f.gcs.age(orphan, 11 * 60 * 1000);
    f.gcs.age(foreign, 11 * 60 * 1000);
    const reap = () =>
      f.worker(
        new Request("http://worker.example/internal/voice/reap", {
          method: "POST",
          headers: { [WORKER_SECRET_HEADER]: WORKER_SECRET },
        }),
      );
    // The reaper claims audio in the database before deleting any: a Retry
    // that lands while its objects go (its clock reset here, as if it were
    // listed a moment before the Retry was allowed) finds it gone and is not
    // admitted with its audio deleted.
    const deletePrefix = f.gcs.client.deletePrefix;
    let raced: unknown;
    const racing = spyOn(f.gcs.client, "deletePrefix").mockImplementation(
      async (prefix, options) => {
        if (raced === undefined && prefix.includes(failedLong)) {
          await f.local.db.query(
            sql`UPDATE voice_recordings SET status_changed_at=now() WHERE id=${failedLong}`,
          );
          raced = await f.call(
            token,
            "POST",
            `/v1/recordings/${failedLong}/retry`,
          );
        }
        return deletePrefix.call(f.gcs.client, prefix, options);
      },
    );
    const reaped = await reap();
    racing.mockRestore();
    expect(raced).toMatchObject({ status: 409, body: { error: "audio_gone" } });
    expect(await column(failedLong, "status")).toBe("failed");
    expect(reaped.status).toBe(200);
    expect(await reaped.json()).toEqual({
      requeued: 0,
      abandoned: 1,
      cleared: 1,
      retained: 4,
      orphans: 1,
    });
    expect(await column(removed.id, "storage_cleared_at")).not.toBeNull();
    expect(f.gcs.under(`staging/${userId}/${removed.id}/`)).toEqual([]);
    // The stale upload is tombstoned now and cleared on a pass once its
    // settle time has passed.
    expect(await column(stale.id, "deleted_at")).not.toBeNull();
    expect(f.gcs.under(`staging/${userId}/${stale.id}/`)).toHaveLength(1);
    await f.local.db.query(
      sql`UPDATE voice_recordings SET deleted_at=now()-make_interval(secs=>${RECORDING_SETTLE_SECONDS + 1}) WHERE id=${stale.id}`,
    );
    expect(await (await reap()).json()).toMatchObject({ cleared: 1 });
    expect(f.gcs.under(`staging/${userId}/${stale.id}/`)).toEqual([]);
    expect(await column(old.id, "audio_tracks")).toBeNull();
    expect(f.gcs.under(`audio/${userId}/${old.id}/`)).toEqual([]);
    expect(await column(oldFailed.id, "audio_tracks")).toBeNull();
    expect(f.gcs.under(`audio/${userId}/${oldFailed.id}/`)).toEqual([]);
    expect(f.gcs.under(`audio/${userId}/${lateFailed.id}/`)).toHaveLength(1);
    expect(
      (await f.call(token, "POST", `/v1/recordings/${lateFailed.id}/retry`))
        .status,
    ).toBe(200);
    expect(await column(paused.id, "status")).toBe("quota_paused");
    expect(f.gcs.under(`audio/${userId}/${paused.id}/`)).toHaveLength(1);
    expect(await column(failedLong, "audio_tracks")).toBeNull();
    expect(f.gcs.under(`audio/${userId}/${failedLong}/`)).toEqual([]);
    expect(f.gcs.under(`audio/${userId}/${failedLately}/`)).toHaveLength(1);
    expect(await column(expired.id, "status")).toBe("failed");
    expect(await column(expired.id, "error_code")).toBe("quota_expired");
    expect(f.gcs.under(`audio/${userId}/${expired.id}/`)).toEqual([]);
    expect(
      await f.call(token, "POST", `/v1/recordings/${expired.id}/retry`),
    ).toMatchObject({ status: 409, body: { error: "audio_gone" } });
    expect(f.gcs.objects.has(orphan)).toBe(false);
    expect(f.gcs.objects.has(fresh)).toBe(true);
    expect(f.gcs.objects.has(foreign)).toBe(true);
  } finally {
    quiet.mockRestore();
    await f.local.dispose();
  }
});

test("storage that never answers after a commit holds no answer past the clean-up deadline: finalize and a removal answer 200, the removal still owes its clear, and a failed create ends its sessions within it", async () => {
  const f = await voiceFixture({ cleanupTimeoutMs: 50 });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { userId, token } = await f.account("voice-stalled-cleanup");
    const { id } = await f.upload(token, { mic });
    f.gcs.faults.stall = true;
    const finalized = await f.call(
      token,
      "POST",
      `/v1/recordings/${id}/finalize`,
    );
    expect(finalized.status).toBe(200);
    expect(finalized.body.status).toBe("transcribing");
    // The staged copy outlived the deadline; staging/'s rule takes it.
    expect(f.gcs.under(`staging/${userId}/${id}/`)).toHaveLength(1);
    expect((await f.call(token, "DELETE", `/v1/recordings/${id}`)).status).toBe(
      200,
    );
    expect(
      (
        await f.local.db.query<{ cleared: unknown }>(
          sql`SELECT storage_cleared_at AS cleared FROM voice_recordings WHERE id=${id}`,
        )
      )[0]!.cleared,
    ).toBeNull();
    // Stopped by its deadline by design (the reaper finishes it): no
    // ERROR line.
    expect(errors).not.toHaveBeenCalled();
    // A create whose second session fails ends the first within the same
    // deadline: it answers, and only the create's own failure is logged.
    const create = f.gcs.client.createUploadSession;
    const made = spyOn(f.gcs.client, "createUploadSession");
    made
      .mockImplementationOnce((object, options) =>
        create.call(f.gcs.client, object, options),
      )
      .mockRejectedValueOnce(new GoogleError("storage_error", 503));
    try {
      const failed = await f.call(token, "POST", "/v1/recordings", {
        recording_id: crypto.randomUUID(),
        capture_mode: "dual_track",
        recorded_at: "2026-12-01T17:00:00Z",
        tracks: [
          { role: "mic", bytes: mic.length },
          { role: "system", bytes: system.length },
        ],
      });
      expect(failed.status).toBe(503);
    } finally {
      made.mockRestore();
    }
    expect(errors.mock.calls.map(([line]) => JSON.parse(line).where)).toEqual([
      "voice_api",
    ]);
  } finally {
    f.gcs.faults.stall = false;
    errors.mockRestore();
    await f.local.dispose();
  }
});

test("a sync reads its recordings' content a batch at a time, each recording's own", async () => {
  const f = await voiceFixture();
  try {
    const { token } = await f.account("voice-sync-batch");
    // Eleven, one more than a batch, so the page needs two.
    expect(SYNC_CONTENT_BATCH).toBe(10);
    const ids: string[] = [];
    for (let n = 0; n < 11; n++) {
      const { id } = await f.upload(
        token,
        { mic },
        { title: `Fictional standup ${n}` },
      );
      await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
      expect((await f.runTask(f.tasks.queued.length - 1)).body.status).toBe(
        "transcript_ready",
      );
      ids.push(id);
    }
    const queries = spyOn(f.local.db, "query");
    // The page's own reads, in its one transaction.
    let inside = 0;
    const transaction = f.local.db.transaction;
    f.local.db.transaction = (<T>(work: (tx: StoreSession) => Promise<T>) =>
      transaction.call(f.local.db, (tx) =>
        work({
          ...tx,
          query: (statement) => {
            inside++;
            return tx.query(statement);
          },
        }),
      )) as typeof transaction;
    const synced = await f.call(token, "GET", "/v1/sync?after_seq=0&limit=50");
    f.local.db.transaction = transaction;
    // One to reach the page (the token); then, in one snapshot, its
    // isolation, the access check, the page and three per batch of content:
    // not three per recording.
    expect([queries.mock.calls.length, inside]).toEqual([1, 1 + 1 + 1 + 2 * 3]);
    queries.mockRestore();
    expect(synced.body.items.map((i: any) => i.id)).toEqual(ids);
    for (const item of synced.body.items) {
      expect(item.markdown).toContain(item.id);
      expect(item.markdown).toContain("Fictional mic words about lunch.");
    }
  } finally {
    await f.local.dispose();
  }
});

test("the orphan sweep resumes where the last pass stopped, even one out of time before moving on, and starts again at the top only after the end", async () => {
  const f = await voiceFixture();
  try {
    const { userId } = await f.account("voice-orphan-walk");
    const reap = async () => {
      const res = await f.worker(
        new Request("http://worker.example/internal/voice/reap", {
          method: "POST",
          headers: { [WORKER_SECRET_HEADER]: WORKER_SECRET },
        }),
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { orphans: number }).orphans;
    };
    const cursor = async () =>
      (
        await f.local.db.query<{ c: string | null }>(
          sql`SELECT orphan_cursor AS c FROM voice_reaper`,
        )
      )[0]!.c;
    const orphan = (n: number) => {
      const name = `audio/${userId}/${`1${String(n).padStart(7, "0")}`}-0000-4000-8000-000000000000/mic.flac`;
      f.gcs.put(name, mic);
      f.gcs.age(name, 11 * 60 * 1000);
      return name;
    };
    // One more than a pass may delete: the pass stops at the cap.
    const names = Array.from({ length: ORPHAN_DELETE_CAP + 1 }, (_, n) =>
      orphan(n),
    );
    expect(await reap()).toBe(ORPHAN_DELETE_CAP);
    expect(await cursor()).toBe(names[ORPHAN_DELETE_CAP - 1]!);
    // An orphan sorting before where it stopped waits for the next walk.
    const early = `audio/${userId}/00000000-0000-4000-8000-000000000000/mic.flac`;
    f.gcs.put(early, mic);
    f.gcs.age(early, 11 * 60 * 1000);
    expect(await reap()).toBe(1);
    expect(f.gcs.objects.has(names[ORPHAN_DELETE_CAP]!)).toBe(false);
    expect(f.gcs.objects.has(early)).toBe(true);
    expect(await cursor()).toBeNull();
    expect(await reap()).toBe(1);
    expect(f.gcs.objects.has(early)).toBe(false);
    // Pages that come back empty, more than a pass's page cap of them in a
    // row, never hold the walk in place.
    const late = orphan(ORPHAN_DELETE_CAP + 1);
    const list = f.gcs.client.listObjects;
    let empty = ORPHAN_MAX_PAGES + 2;
    f.gcs.client.listObjects = async (prefix, options = {}) =>
      empty-- > 0
        ? { items: [], next: `empty-${empty}` }
        : list(prefix, {
            ...options,
            ...(options.pageToken?.startsWith("empty-")
              ? { pageToken: undefined }
              : {}),
          });
    expect(await reap()).toBe(1);
    expect(f.gcs.objects.has(late)).toBe(false);
    f.gcs.client.listObjects = list;
    // A pass whose time runs out before its first delete keeps its place:
    // the next resumes there, not at the top.
    const held = orphan(ORPHAN_DELETE_CAP + 2);
    await f.local.db.query(sql`UPDATE voice_reaper SET orphan_cursor=${late}`);
    // The clock passes the sweep's budget once its first page is listed.
    const now = Date.now;
    let spent = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now() + spent);
    f.gcs.client.listObjects = async (prefix, options = {}) => {
      const page = await list(prefix, options);
      spent = 61_000;
      return page;
    };
    try {
      expect(await reap()).toBe(0);
    } finally {
      clock.mockRestore();
      f.gcs.client.listObjects = list;
    }
    expect(await cursor()).toBe(late);
    expect(await reap()).toBe(1);
    expect(f.gcs.objects.has(held)).toBe(false);
  } finally {
    await f.local.dispose();
  }
});

test("one retry schedule: each retryable failure answers 200 and waits its slot under a new version, the waiting line from 15 minutes, the last slot failing with one line; a worker that died uses a slot; the person's Retry leaves a waiting stage alone", async () => {
  const f = await voiceFixture();
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const lines = (message: string) =>
    printed.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(message));
  const reap = () =>
    f.worker(
      new Request("http://worker.example/internal/voice/reap", {
        method: "POST",
        headers: { [WORKER_SECRET_HEADER]: WORKER_SECRET },
      }),
    );
  const row = async (id: string) =>
    (
      await f.local.db.query<{
        status: string;
        attempts: number;
        wait: number;
        version: number;
        person_retries: number;
      }>(
        sql`SELECT status,attempts,ceil(extract(epoch FROM next_attempt_at-now()))::int AS wait,stage_version AS version,person_retries FROM voice_recordings WHERE id=${id}`,
      )
    )[0]!;
  const last = () => f.tasks.queued.length - 1;
  try {
    const { token } = await f.account("voice-schedule");
    const finalized = async () => {
      const { id } = await f.upload(token, { mic });
      await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
      return id;
    };
    const transcribe = f.provider.provider.transcribeTrack;
    // A dropped connection (undici's shape) may pass: each try waits its
    // slot, still transcribing, under a version of its own.
    f.provider.provider.transcribeTrack = async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket hang up"), {
          code: "ECONNRESET",
        }),
      });
    };
    const outage = await finalized();
    for (const [n, wait] of RETRY_SECONDS.entries()) {
      const before = (await row(outage)).version;
      expect(await f.runTask(last())).toEqual({
        status: 200,
        body: { status: "retry" },
      });
      const now = await row(outage);
      expect(now).toMatchObject({
        status: "transcribing",
        attempts: n + 1,
        version: before + 1,
      });
      expect(Math.abs(now.wait - wait)).toBeLessThanOrEqual(2);
      expect(f.tasks.queued[last()]).toMatchObject({
        task: { recording_id: outage, stage_version: before + 1 },
        at: expect.any(Date),
      });
      // The waiting line once the wait is 15 minutes or more.
      expect(lines("voice_stage_waiting")).toHaveLength(
        RETRY_SECONDS.slice(0, n + 1).filter((w) => w >= WAITING_LINE_SECONDS)
          .length,
      );
    }
    expect(lines("voice_stage_waiting")[0]).toBe(
      stageWaitingLine("transcribe", "network_error"),
    );
    // An older task is stale; the reaper leaves a try scheduled for later.
    expect((await f.runTask(last() - 1)).body).toEqual({ status: "stale" });
    const queued = f.tasks.queued.length;
    expect((await reap()).status).toBe(200);
    expect(f.tasks.queued).toHaveLength(queued);
    expect(lines("voice_stage_failed")).toEqual([]);
    // The schedule used up, the last try fails it with one line.
    expect(await f.runTask(last())).toEqual({
      status: 200,
      body: { status: "failed" },
    });
    expect(lines("voice_stage_failed")).toEqual([
      stageFailedLine("transcribe", "network_error"),
    ]);
    // A worker that died mid-try (its lease expired) uses a slot.
    f.provider.provider.transcribeTrack = transcribe;
    const died = await finalized();
    const crash = (attempts: number) =>
      f.local.db.query(
        sql`UPDATE voice_recordings SET attempts=${attempts},lease_id=gen_random_uuid(),lease_expires_at=now()-interval '1 second',next_attempt_at=now()-interval '20 minutes' WHERE id=${died}`,
      );
    await crash(2);
    expect((await reap()).status).toBe(200);
    expect(await row(died)).toMatchObject({ attempts: 3 });
    expect(f.tasks.queued[last()]).toMatchObject({
      task: { recording_id: died },
      at: expect.any(Date),
    });
    expect(lines("voice_stage_waiting").at(-1)).toBe(
      stageWaitingLine("transcribe", "stalled"),
    );
    // One that keeps dying fails as stalled once the schedule is used.
    await crash(RETRY_SECONDS.length);
    expect((await reap()).status).toBe(200);
    expect(await row(died)).toMatchObject({ status: "failed" });
    expect(lines("voice_stage_failed").at(-1)).toBe(
      stageFailedLine("transcribe", "stalled"),
    );
    // The person's Retry on a stage waiting for its next try answers its
    // status and changes nothing: the schedule runs on its own.
    f.provider.provider.transcribeTrack = async () => {
      throw new TranscriptionError("http_error", true, 503);
    };
    const waiting = await finalized();
    expect((await f.runTask(last())).body).toEqual({ status: "retry" });
    const retry = (id: string) =>
      f.call(token, "POST", `/v1/recordings/${id}/retry`);
    const before = f.tasks.queued.length;
    const scheduled = await row(waiting);
    expect(scheduled.wait).toBeGreaterThan(0);
    expect(await retry(waiting)).toEqual({
      status: 200,
      body: { status: "transcribing" },
    });
    expect(f.tasks.queued).toHaveLength(before);
    expect(await row(waiting)).toMatchObject({
      version: scheduled.version,
      person_retries: 0,
    });
    f.provider.provider.transcribeTrack = transcribe;
    // Deleted mid-try: the lease is lost, nothing is recorded, no line.
    const gone = await finalized();
    f.provider.provider.transcribeTrack = async () => {
      await f.call(token, "DELETE", `/v1/recordings/${gone}`);
      throw new TranscriptionError("blocked");
    };
    expect((await f.runTask(last())).body).toEqual({ status: "discarded" });
    expect(lines("voice_stage_failed")).toHaveLength(2);
  } finally {
    printed.mockRestore();
    await f.local.dispose();
  }
});

test("stages waiting behind a busy worker keep their versions and task names across reaper passes; one overdue past its first round gets a name of its own and, after an hour, says so; a pass whose enqueue fails finishes the others and answers 503", async () => {
  const f = await voiceFixture();
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { token } = await f.account("voice-reap-enqueue");
    const stage = async (set: ReturnType<typeof sql>) => {
      const { id } = await f.upload(token, { mic });
      await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
      await f.local.db.query(
        sql`UPDATE voice_recordings SET ${set} WHERE id=${id}`,
      );
      return id;
    };
    // Three queued 10 minutes ago behind a busy worker, their tasks still
    // waiting; one whose task Cloud Tasks gave up on, due over an hour ago.
    const waiting: string[] = [];
    for (let i = 0; i < 3; i++)
      waiting.push(
        await stage(
          sql`next_attempt_at=now()-make_interval(secs=>${600 + i * 10})`,
        ),
      );
    const abandoned = await stage(
      sql`next_attempt_at=now()-interval '61 minutes'`,
    );
    // Due within the margin, scheduled for later, and running.
    const fresh = await stage(
      sql`next_attempt_at=now()-make_interval(secs=>${REAP_MARGIN_SECONDS - 30})`,
    );
    const later = await stage(sql`next_attempt_at=now()+interval '1 hour'`);
    const running = await stage(
      sql`next_attempt_at=now()-interval '1 hour',lease_id=gen_random_uuid(),lease_expires_at=now()+interval '5 minutes'`,
    );
    // A worker that died mid-try, due more recently than every waiting
    // stage: taken first all the same, so no backlog of waiting stages
    // longer than a batch can hide it.
    const crashed = await stage(
      sql`next_attempt_at=now()-interval '5 minutes',lease_id=gen_random_uuid(),lease_expires_at=now()-interval '1 minute'`,
    );
    expect(
      (await voiceWorkerStore(f.local.db).due(1)).map((row) => row.id),
    ).toEqual([crashed]);
    const versions = async () =>
      Object.fromEntries(
        (
          await f.local.db.query<{ id: string; v: number }>(
            sql`SELECT id,stage_version AS v FROM voice_recordings WHERE id IN (${sql.join(
              [...waiting, abandoned].map((id) => sql`${id}::uuid`),
              sql`,`,
            )})`,
          )
        ).map((r) => [r.id, Number(r.v)]),
      );
    const before = await versions();
    const first = (id: string) =>
      f.tasks.queued.find((q) => q.task.recording_id === id)!;
    const queued = f.tasks.queued.length;
    const enqueue = f.tasks.queue.enqueue;
    // Every enqueue the reaper asks for, created or refused.
    const asked: { id: string; name: string }[] = [];
    let refused = 0;
    f.tasks.queue.enqueue = async (stage, task, options) => {
      asked.push({
        id: task.recording_id,
        name: taskName(stage, task, options?.round),
      });
      if (refused++ === 0) throw new Error("fictional queue outage");
      return enqueue(stage, task, options);
    };
    const reap = () =>
      f.worker(
        new Request("http://worker.example/internal/voice/reap", {
          method: "POST",
          headers: { [WORKER_SECRET_HEADER]: WORKER_SECRET },
        }),
      );
    // The crashed worker's stage first, its next try scheduled: its enqueue
    // is the refused one. Then the waiting ones, oldest due first.
    const failed = await reap();
    expect(failed.status).toBe(503);
    // Only the abandoned stage's task is created: each waiting one's name
    // is still held by its own task.
    expect(await failed.json()).toEqual({
      requeued: 1,
      abandoned: 0,
      cleared: 0,
      retained: 0,
      orphans: 0,
    });
    const clean = await reap();
    expect(clean.status).toBe(200);
    expect((await clean.json()).requeued).toBe(0);
    // Nothing changed: each waiting stage was asked for under its own
    // task's name, which Cloud Tasks refuses while that task waits, its
    // version kept, so it keeps its place in the queue.
    expect(await versions()).toEqual(before);
    const again = f.tasks.queued.slice(queued);
    const names = (id: string) =>
      asked.filter((a) => a.id === id).map((a) => a.name);
    for (const id of waiting) {
      expect(names(id)).toEqual(Array(2).fill(first(id).name));
      expect(again.map((q) => q.task.recording_id)).not.toContain(id);
    }
    // Past its first round, a name of its own, its version kept: created by
    // the first pass and refused by the second.
    expect(names(abandoned)).toEqual(
      Array(2).fill(`${first(abandoned).name}-r4`),
    );
    expect(
      again.filter((q) => q.task.recording_id === abandoned).map((q) => q.name),
    ).toEqual([`${first(abandoned).name}-r4`]);
    for (const id of [fresh, later, running])
      expect(asked.map((a) => a.id)).not.toContain(id);
    f.tasks.queue.enqueue = enqueue;
    // Due an hour: each look says so.
    expect(
      printed.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes("voice_stage_overdue")),
    ).toEqual(Array(2).fill(stageOverdueLine("transcribe")));
    // The waiting task runs the try; a second delivery of it does nothing.
    const index = f.tasks.queued.indexOf(first(waiting[0]!));
    expect((await f.runTask(index)).body).toEqual({
      status: "transcript_ready",
    });
    expect((await f.runTask(index)).body).toEqual({ status: "stale" });
  } finally {
    quiet.mockRestore();
    printed.mockRestore();
    await f.local.dispose();
  }
});

test("a transient finalize failure never deletes a concurrent retry's audio, while a deleted recording cleans up", async () => {
  const f = await voiceFixture();
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { userId, token } = await f.account("voice-finalize-race");
    const { id } = await f.upload(token, { mic });
    const realTx = f.local.db.transaction.bind(f.local.db);
    let injected = false;
    f.local.db.transaction = async (work) => {
      if (!injected) {
        injected = true;
        throw new Error("transient lock timeout");
      }
      return realTx(work);
    };
    const first = await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect(first.status).toBe(503);
    // Transient failure on a live recording leaves copied audio/ intact so a
    // concurrent retry can never lose its finalized object.
    expect(f.gcs.under(`audio/${userId}/${id}/`)).toHaveLength(1);
    const retry = await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect(retry).toMatchObject({
      status: 200,
      body: { status: "transcribing" },
    });
    expect(f.gcs.under(`audio/${userId}/${id}/`)).toHaveLength(1);
    expect((await f.runTask(0)).body).toEqual({ status: "transcript_ready" });

    // Contrast: if the recording is deleted during copy, finalize deletes its copy.
    const racing = await f.upload(token, { mic });
    const realCopy = f.gcs.client.copy;
    f.gcs.client.copy = async (from, to, opts) => {
      await realCopy(from, to, opts);
      f.gcs.client.copy = realCopy;
      await f.call(token, "DELETE", `/v1/recordings/${racing.id}`);
    };
    expect(
      (await f.call(token, "POST", `/v1/recordings/${racing.id}/finalize`))
        .status,
    ).toBe(404);
    expect(f.gcs.under(`audio/${userId}/${racing.id}/`)).toEqual([]);
  } finally {
    quiet.mockRestore();
    await f.local.dispose();
  }
});

/** Runs the real transcribeRecording on a dual-track call of tones, the
 * provider returning these words for each track. */
async function transcribedCall(
  durationMs: number,
  spans: Record<"mic" | "system", [number, number][]>,
  heard: Record<"mic" | "system", TranscribedUtterance>,
) {
  const gcs = fakeGcs();
  const tracks = (["mic", "system"] as const).map((role) => {
    const bytes = toneFlac(durationMs, spans[role]);
    gcs.put(`audio/${role}.flac`, bytes);
    return {
      role,
      object: `audio/${role}.flac`,
      bytes: bytes.byteLength,
      duration_ms: durationMs,
    };
  });
  const provider: TranscriptionProvider = {
    id: "gemini",
    async transcribeTrack(input) {
      return {
        provider: "gemini",
        model: "fixture-transcribe",
        audioSeconds: input.durationMs / 1000,
        utterances: [heard[input.trackRole]],
      };
    },
  };
  return transcribeRecording(
    { gcs: gcs.client, provider },
    {
      userId: "fixture-user",
      recordingId: "3f2b8c1e-7a4d-4e2f-9b6a-0c1d2e3f4a5b",
      personRetries: 0,
      tracks,
    },
  );
}

test("a call returned as one part per track is stored as alternating turns, bleed tagged per turn", async () => {
  // One part per track, as gemini-3.5-transcribe returned on 2026-12-16;
  // the mic also heard the remote's "Great news Sam" and "Can you send it
  // Friday" (echoes), the second with the person's reply right after it.
  const part = (lines: [number, string][]): TranscribedUtterance => {
    const words = lines.flatMap(([at, line]) =>
      line.split(" ").map((text, i) => ({
        text,
        startMs: at + i * 400,
        endMs: at + i * 400 + 300,
      })),
    );
    return {
      speakerLabel: "spk:0",
      startMs: words[0]!.startMs,
      endMs: words.at(-1)!.endMs,
      text: lines.map(([, line]) => line).join(" "),
      words,
    };
  };
  const heard = {
    mic: part([
      [0, "Morning Sam quick update"],
      [3_400, "The Ridgeway order shipped Monday"],
      [5_850, "Great news Sam"],
      [9_000, "Next is the review"],
      [14_050, "Can you send it Friday"],
      [16_500, "Yes Friday works"],
    ]),
    system: part([
      [1_800, "Morning go ahead"],
      [5_800, "Great news Sam"],
      [11_000, "Thanks Sam"],
      [14_000, "Can you send it Friday"],
    ]),
  };
  const result = await transcribedCall(
    19_000,
    {
      mic: [
        [0, 1_500],
        [3_400, 5_300],
        [5_850, 6_950],
        [9_000, 10_500],
        [14_050, 15_950],
        [16_500, 17_600],
      ],
      system: [
        [1_800, 2_900],
        [5_800, 6_900],
        [11_000, 11_700],
        [14_000, 15_900],
      ],
    },
    heard,
  );
  expect(
    result.segments.map((s) => [
      s.speaker,
      s.start_ms,
      s.text,
      s.bleed_suppressed,
    ]),
  ).toEqual([
    ["mic", 0, "Morning Sam quick update", false],
    ["system:speaker_1", 1_800, "Morning go ahead", false],
    ["mic", 3_400, "The Ridgeway order shipped Monday", false],
    ["system:speaker_1", 5_800, "Great news Sam", false],
    ["mic", 5_850, "Great news Sam", true],
    ["mic", 9_000, "Next is the review", false],
    ["system:speaker_1", 11_000, "Thanks Sam", false],
    ["system:speaker_1", 14_000, "Can you send it Friday", false],
    // Cut from the reply in the same turn.
    ["mic", 14_050, "Can you send it Friday", true],
    ["mic", 16_500, "Yes Friday works", false],
  ]);
  expect(result.speakers.map((s) => s.key)).toEqual([
    "system:speaker_1",
    "mic",
  ]);
  // Splitting changes no billing: one 19 s track billed.
  expect(result.billed_seconds).toBe(19);
});

test("on headphones, everything said over a remote who never pauses is stored as the person's", async () => {
  // Two real gemini-3.5-transcribe replies to synthetic speech (fictional),
  // cut to 14 s: word|start|end, in tenths of a second.
  const reply = (line: string): TranscribedUtterance => {
    const words = line.split(" ").map((word) => {
      const [text, start, end] = word.split("|") as [string, string, string];
      return { text, startMs: +start * 100, endMs: +end * 100 };
    });
    return {
      speakerLabel: "spk:0",
      startMs: words[0]!.startMs,
      endMs: words.at(-1)!.endMs,
      text: words.map((word) => word.text).join(" "),
      words,
    };
  };
  const system = reply(
    "Welcome|0|4 back|4|6 to|6|7 the|7|8 Garden|8|12 Show.|12|18 Today|19|22 we|22|24 are|24|25 looking|25|28 at|28|30 raised|30|33 beds|33|38 and|39|41 why|41|43 so|43|45 many|45|48 of|48|49 them|49|51 fail|51|54 in|54|54 the|54|56 first|56|59 summer.|59|64 The|65|66 most|66|69 common|69|73 mistake|73|77 is|77|78 filling|78|82 the|82|83 bed|83|85 with|85|87 cheap|87|89 topsoil.|89|98 It|99|100 packs|100|104 down|104|106 hard,|106|112 water|112|115 runs|115|118 off|118|120 the|120|121 surface,|121|128 and|129|130 the|130|131 roots|131|134 never|134|137 spread.|137|143",
  );
  const mic = reply(
    "I|30|31 need|31|34 to|34|36 call|36|40 the|40|41 plumber|41|45 about|45|48 the|48|50 kitchen|50|55 sink.|55|58 Remind|110|115 me|115|117 to|117|118 book|118|121 the|121|122 flight|122|126 to|126|127 Denver|127|131 on|131|133 Thursday.|133|140",
  );
  const { segments } = await transcribedCall(
    15_000,
    {
      mic: [
        [3_000, 5_800],
        [11_000, 14_000],
      ],
      system: [[0, 14_300]],
    },
    { mic, system },
  );
  expect(
    segments
      .filter((s) => s.speaker === "mic")
      .map((s) => [s.text, s.bleed_suppressed]),
  ).toEqual([
    ["I need to call the plumber about the kitchen sink.", false],
    ["Remind me to book the flight to Denver on Thursday.", false],
  ]);
});

test("publish stores no mic echo of the system track", async () => {
  const f = await voiceFixture();
  try {
    const { userId, token } = await f.account("voice-echo");
    const line = "Fictional quarterly numbers look fine.";
    // The mic hears the remote line while the system track plays it.
    f.provider.provider.transcribeTrack = async (input) => ({
      provider: "gemini",
      model: "fixture-transcribe",
      audioSeconds: input.durationMs / 1000,
      utterances: [
        {
          speakerLabel: "A",
          startMs: 200,
          endMs: 1600,
          text: line,
          words: line.split(" ").map((text, i) => ({
            text,
            startMs: 200 + i * 230,
            endMs: 400 + i * 230,
          })),
        },
      ],
    });
    const both = toneFlac(2000, [[100, 1800]]);
    const { id } = await f.upload(token, { mic: both, system: both });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect((await f.runTask(0)).body).toEqual({ status: "transcript_ready" });
    expect(
      await f.local.db.query(
        sql`SELECT s.role,g.text FROM voice_segments g JOIN voice_speakers s ON s.id=g.speaker_id WHERE g.user_id=${userId} AND g.recording_id=${id}`,
      ),
    ).toEqual([{ role: "remote", text: line }]);
  } finally {
    await f.local.dispose();
  }
});

test("after a long pause a window sends the 30 s before the cut spliced to the next speech, and its times map back to the track, those ending on the splice before the pause", async () => {
  const MIN = 60_000;
  // Remote speech for 8 minutes, 18 minutes of silence, then 4 minutes.
  const gcs = fakeGcs();
  const bytes = toneFlac(30 * MIN, [
    [0, 8 * MIN],
    [26 * MIN, 30 * MIN],
  ]);
  gcs.put("audio/system.flac", bytes);
  const word = (text: string, startMs: number) => ({
    text,
    startMs,
    endMs: startMs + 400,
  });
  const say = (label: string, words: ReturnType<typeof word>[]) => ({
    speakerLabel: label,
    startMs: words[0]!.startMs,
    endMs: words.at(-1)!.endMs,
    text: words.map((w) => w.text).join(" "),
    words,
  });
  const calls: { offsetMs: number; durationMs: number }[] = [];
  // Hears in the audio it is sent, in that audio's own time plus the offset,
  // as Gemini does.
  const provider: TranscriptionProvider = {
    id: "gemini",
    async transcribeTrack(input) {
      calls.push({ offsetMs: input.offsetMs, durationMs: input.durationMs });
      const at = (localMs: number) => input.offsetMs + localMs;
      const end = input.durationMs;
      // Heard up to the cut (the end of the shared audio): three words, one
      // ending on the cut with no start offset (so of no length there), and
      // an untimed utterance in the last second.
      const upTo = (label: string, cut: number) => [
        say(label, [
          word("alpha", at(cut - 4_000)),
          word("bravo", at(cut - 3_400)),
          word("charlie", at(cut - 2_800)),
          { text: "over", startMs: at(cut), endMs: at(cut) },
        ]),
        {
          speakerLabel: label,
          startMs: at(cut - 1_000),
          endMs: at(cut),
          text: "Right.",
          words: [],
        },
      ];
      const utterances =
        calls.length === 1
          ? // The first window ends a second after the speech before the pause.
            upTo("A", end)
          : // The second: the same in its spliced shared audio (which ends a
            // second after the speech too), then speech 4 minutes on. What
            // ends on the splice is mapped before the pause, so it stays the
            // first window's, never stretched over the pause nor heard twice.
            [
              ...upTo("B", 30_000),
              say("B", [
                word("delta", at(end - 3_000)),
                word("echo", at(end - 2_400)),
              ]),
            ];
      return {
        provider: "gemini",
        model: "fixture-transcribe",
        audioSeconds: input.durationMs / 1000,
        utterances,
      };
    },
  };
  // What was kept when each paid window was counted: its own reply, so a
  // slow usage write cannot push the keep past the stage's deadline.
  const keptWhenCounted: boolean[] = [];
  const keptSeconds = () =>
    gcs
      .under("stt-raw/")
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(new TextDecoder().decode(gcs.objects.get(name)!))
            .audioSeconds,
      );
  const result = await transcribeRecording(
    {
      gcs: gcs.client,
      provider,
      onProviderUsage: async (seconds) => {
        keptWhenCounted.push(keptSeconds().includes(seconds));
      },
    },
    {
      userId: "fixture-user",
      recordingId: "3f2b8c1e-7a4d-4e2f-9b6a-0c1d2e3f4a5b",
      personRetries: 0,
      tracks: [
        {
          role: "system",
          object: "audio/system.flac",
          bytes: bytes.byteLength,
          duration_ms: 30 * MIN,
        },
      ],
    },
  );
  // 8 minutes and a second, then the 30 s before the cut and the 4 minutes
  // from a second before the speech at 26: the pause is never sent.
  expect(calls).toEqual([
    { offsetMs: 0, durationMs: 8 * MIN + 1_000 },
    { offsetMs: 0, durationMs: 30_000 + 4 * MIN + 1_000 },
  ]);
  // Times on the far side of the pause are the track's, and the speaker
  // keeps the label matched on the shared words.
  expect(
    result.segments.map((s) => [s.speaker, s.start_ms, s.end_ms, s.text]),
  ).toEqual([
    [
      "system:speaker_1",
      8 * MIN - 3_000,
      8 * MIN - 1_400,
      "alpha bravo charlie",
    ],
    ["system:speaker_1", 8 * MIN, 8 * MIN + 1_000, "Right."],
    ["system:speaker_1", 8 * MIN + 1_000, 8 * MIN + 1_000, "over"],
    ["system:speaker_1", 30 * MIN - 3_000, 30 * MIN - 2_000, "delta echo"],
  ]);
  expect(keptWhenCounted).toEqual([true, true]);
  // The person's recorded seconds count the audio each window owns once:
  // 8:01 and 4:01, not the 30 s sent again for stitching.
  expect(result.billed_seconds).toBeCloseTo(8 * 60 + 1 + 4 * 60 + 1, 6);
});

test("a spliced window cut off is split, and split again, over the speech it sends: no piece sends the pause, and every second it owns is heard once, at its track time", async () => {
  const MIN = 60_000;
  // Each second of speech is its own level, so a stand-in provider can tell
  // from the audio it is sent which track second it hears: speech from
  // 1.02 s to 8 minutes, 18 minutes of silence, then 4 minutes to the end.
  const second = (n: number) => 1_000 + 10 * n;
  const pcm = new Int16Array(30 * MIN * 16);
  const spoken: number[] = [];
  for (const [from, to] of [
    [1, 480],
    [1_560, 1_800],
  ] as const)
    for (let n = from; n < to; n++) {
      spoken.push(n);
      pcm.fill(second(n), Math.max(n * 1_000, 1_020) * 16, (n + 1) * 16_000);
    }
  const gcs = fakeGcs();
  const bytes = encodeFlacVerbatim(pcm);
  gcs.put("audio/system.flac", bytes);
  const calls: { offsetMs: number; durationMs: number }[] = [];
  const provider: TranscriptionProvider = {
    id: "gemini",
    async transcribeTrack(input) {
      calls.push({ offsetMs: input.offsetMs, durationMs: input.durationMs });
      // Only the spliced window's calls (4.5 minutes, then a 3-minute piece)
      // are cut off; the first window (8 minutes) and shorter pieces are not.
      if (input.durationMs > 150_000 && input.durationMs < 8 * MIN)
        throw new TranscriptionError("cut_off", false, undefined, true);
      const sent = decodeFlac(
        gcs.objects.get(
          input.audio.uri.replace("gs://fixture-voice-bucket/", ""),
        )!,
      );
      // A word where each second begins in the audio sent, in that audio's
      // own time plus the offset, as Gemini returns it.
      const heard = [];
      for (let i = 1; i < sent.length; i++)
        if (sent[i] !== sent[i - 1] && sent[i] !== 0) {
          const startMs = input.offsetMs + Math.round(i / 16);
          heard.push({
            text: `s${(sent[i]! - 1_000) / 10}`,
            startMs,
            endMs: startMs + 400,
          });
        }
      return {
        provider: "gemini",
        model: "fixture-transcribe",
        audioSeconds: input.durationMs / 1000,
        utterances: [
          {
            speakerLabel: "A",
            startMs: heard[0]!.startMs,
            endMs: heard.at(-1)!.endMs,
            text: heard.map((w) => w.text).join(" "),
            words: heard,
          },
        ],
      };
    },
  };
  const result = await transcribeRecording(
    { gcs: gcs.client, provider, concurrency: 1 },
    {
      userId: "fixture-user",
      recordingId: "8d1c2b3a-4e5f-4a6b-9c7d-0e1f2a3b4c5d",
      personRetries: 0,
      tracks: [
        {
          role: "system",
          object: "audio/system.flac",
          bytes: bytes.byteLength,
          duration_ms: 30 * MIN,
        },
      ],
    },
  );
  // The first window: 8 minutes and a second. The second sends the 30 s
  // before the cut at 8:01 and the 4:01 from 25:59 (271 s), and is cut off;
  // its pieces are planned over those 4:01 alone (at most 150.5 s each):
  // the first carries the 30 s and the skip, 180.5 s, and is cut off again,
  // into 135.25 s (the 30 s and 105.25 s after the skip) and 75.25 s from
  // 27:14.25; the second piece sends the 120.5 s from 27:59.5. No call sends
  // the 17:58 skipped, and no piece is sent that owns none of the window.
  expect(calls).toEqual([
    { offsetMs: 0, durationMs: 8 * MIN + 1_000 },
    { offsetMs: 0, durationMs: 271_000 },
    { offsetMs: 0, durationMs: 180_500 },
    { offsetMs: 0, durationMs: 135_250 },
    { offsetMs: 1_634_250, durationMs: 75_250 },
    { offsetMs: 1_679_500, durationMs: 120_500 },
  ]);
  // Every second spoken is heard exactly once, in order, at its track
  // time, one speaker throughout; the pieces' utterances end at their cuts
  // (27:44.25 and 28:29.5), as windows' do.
  expect(result.segments.flatMap((s) => s.text.split(" "))).toEqual(
    spoken.map((n) => `s${n}`),
  );
  expect(result.segments.map((s) => [s.speaker, s.start_ms, s.end_ms])).toEqual(
    [
      ["system:speaker_1", 1_020, 479_400],
      ["system:speaker_1", 1_560_000, 1_664_400],
      ["system:speaker_1", 1_665_000, 1_709_400],
      ["system:speaker_1", 1_710_000, 1_799_400],
    ],
  );
  // The seconds owned are counted once: 8:01 and 4:01.
  expect(result.billed_seconds).toBeCloseTo(481 + 241, 6);
});

test("a kept window is read past fields it does not know; one of another version is paid for again, and that is not progress", async () => {
  const gcs = fakeGcs();
  const bytes = toneFlac(4_000, [[500, 3_500]]);
  gcs.put("audio/mic.flac", bytes);
  let calls = 0;
  const provider: TranscriptionProvider = {
    id: "gemini",
    async transcribeTrack(input) {
      calls++;
      return {
        provider: "gemini",
        model: "fixture-transcribe",
        audioSeconds: input.durationMs / 1000,
        utterances: [
          {
            speakerLabel: "A",
            startMs: 500,
            endMs: 1_000,
            text: "Fictional words",
            words: [{ text: "Fictional", startMs: 500, endMs: 1_000 }],
          },
        ],
      };
    },
  };
  let kept = 0;
  const run = () =>
    transcribeRecording(
      { gcs: gcs.client, provider, onWindowKept: () => kept++ },
      {
        userId: "fixture-user",
        recordingId: "3f2b8c1e-7a4d-4e2f-9b6a-0c1d2e3f4a5b",
        personRetries: 0,
        tracks: [
          {
            role: "mic",
            object: "audio/mic.flac",
            bytes: bytes.byteLength,
            duration_ms: 4_000,
          },
        ],
      },
    );
  const texts = async () => (await run()).segments.map((s) => s.text);
  expect(await texts()).toEqual(["Fictional words"]);
  expect([calls, kept]).toEqual([1, 1]);
  const [object] = gcs.under("stt-raw/").filter((n) => n.endsWith(".json"));
  const rewrite = (change: (window: any) => void) => {
    const window = JSON.parse(
      new TextDecoder().decode(gcs.objects.get(object!)!),
    );
    change(window);
    gcs.put(object!, new TextEncoder().encode(JSON.stringify(window)));
  };
  // A field a later revision added, to the window and to an utterance: read
  // as before, nothing paid.
  rewrite((window) => {
    window.model = "fixture-transcribe";
    window.utterances[0].confidence = 0.9;
  });
  expect(await texts()).toEqual(["Fictional words"]);
  expect([calls, kept]).toEqual([1, 1]);
  // Another version: paid again and kept again, but not progress, so a
  // window this revision cannot use never keeps a retry from using a slot.
  rewrite((window) => {
    window.v = 2;
  });
  expect(await texts()).toEqual(["Fictional words"]);
  expect([calls, kept]).toEqual([2, 1]);
  // What it kept is this version's, used from then on.
  expect(await texts()).toEqual(["Fictional words"]);
  expect([calls, kept]).toEqual([2, 1]);
});

test("a reply that arrives as the stage's deadline passes is still kept, so the next try does not pay for it again", async () => {
  const gcs = fakeGcs();
  const bytes = toneFlac(4_000, [[500, 3_500]]);
  gcs.put("audio/mic.flac", bytes);
  // A write stopped by its signal, as the real client's fetch is.
  const write = gcs.client.write;
  gcs.client.write = async (object, data, options) => {
    options?.signal?.throwIfAborted();
    return write(object, data, options);
  };
  const deadline = new AbortController();
  const provider: TranscriptionProvider = {
    id: "gemini",
    async transcribeTrack(input) {
      // The reply arrives; the stage's deadline passes before it is kept.
      deadline.abort(new DOMException("deadline", "TimeoutError"));
      return {
        provider: "gemini",
        model: "fixture-transcribe",
        audioSeconds: input.durationMs / 1000,
        utterances: [
          {
            speakerLabel: "A",
            startMs: 500,
            endMs: 1_000,
            text: "Fictional words",
            words: [],
          },
        ],
      };
    },
  };
  let kept = 0;
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await transcribeRecording(
      {
        gcs: gcs.client,
        provider,
        signal: deadline.signal,
        onWindowKept: () => kept++,
      },
      {
        userId: "fixture-user",
        recordingId: "3f2b8c1e-7a4d-4e2f-9b6a-0c1d2e3f4a5b",
        captureMode: "mic_only",
        personRetries: 0,
        tracks: [
          {
            role: "mic",
            object: "audio/mic.flac",
            bytes: bytes.byteLength,
            duration_ms: 4_000,
          },
        ],
      },
    );
    expect(kept).toBe(1);
    expect(gcs.under("stt-raw/").filter((n) => n.endsWith(".json"))).toEqual([
      expect.stringMatching(/\/mic-0-[0-9a-f]{32}\.json$/),
    ]);
    expect(quiet.mock.calls).toEqual([]);
  } finally {
    quiet.mockRestore();
  }
});

test("a call is not started when the time left has run short since the pool admitted its window", async () => {
  const gcs = fakeGcs();
  const bytes = toneFlac(4_000, [[500, 3_500]]);
  gcs.put("audio/mic.flac", bytes);
  const { provider, calls } = fakeProvider(words);
  // Each lease check takes 5 s: the pool admits the window with 4 s to
  // spare over its call's 31 s, but the check right before the call
  // leaves 1 s too little.
  let clock = 0;
  const run = transcribeRecording(
    {
      gcs: gcs.client,
      provider,
      now: () => clock,
      deadlineAt: 40_000,
      verifyActive: async () => {
        clock += 5_000;
        return true;
      },
    },
    {
      userId: "fixture-user",
      recordingId: "3f2b8c1e-7a4d-4e2f-9b6a-0c1d2e3f4a5b",
      captureMode: "mic_only",
      personRetries: 0,
      tracks: [
        {
          role: "mic",
          object: "audio/mic.flac",
          bytes: bytes.byteLength,
          duration_ms: 4_000,
        },
      ],
    },
  );
  await expect(run).rejects.toBeInstanceOf(DeadlineError);
  expect(calls).toEqual([]);
});

test("a summary reads only the recording's speakers and segments, in one snapshot", async () => {
  const f = await voiceFixture();
  try {
    const { token } = await f.account("voice-summary-read");
    const { id } = await f.upload(token, { mic, system });
    await f.call(token, "POST", `/v1/recordings/${id}/finalize`);
    expect((await f.runTask(0)).body.status).toBe("transcript_ready");
    const dialect = new PgDialect();
    const text = (statement: SQL) => dialect.sqlToQuery(statement).sql;
    // Each transaction's statements, until the summarizer is called.
    const transactions: string[][] = [];
    let summarizing = false;
    const transaction = f.local.db.transaction;
    f.local.db.transaction = (<T>(work: (tx: StoreSession) => Promise<T>) =>
      transaction.call(f.local.db, (tx) => {
        const statements: string[] = [];
        if (!summarizing) transactions.push(statements);
        return work({
          ...tx,
          query: (statement) => {
            statements.push(text(statement));
            return tx.query(statement);
          },
        });
      })) as typeof transaction;
    const summarize = f.summarizer.summarizer.summarize;
    f.summarizer.summarizer.summarize = (input) => {
      summarizing = true;
      return summarize(input);
    };
    expect((await f.runTask(1)).body.status).toBe("ready");
    f.local.db.transaction = transaction;
    // The lease, then the read.
    expect(transactions).toHaveLength(2);
    const [isolation, ...reads] = transactions[1]!;
    expect(isolation).toBe(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    );
    expect(reads.map((s) => /FROM (voice_\w+)/.exec(s)?.[1])).toEqual([
      "voice_speakers",
      "voice_segments",
    ]);
  } finally {
    await f.local.dispose();
  }
});
