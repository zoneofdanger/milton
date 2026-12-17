// Milton Voice on real PostgreSQL 18 logins: the voice API and worker as
// milton_voice_runtime, the transcript tools as milton_mcp_runtime, native's
// real voice tokens from a Mac-shaped sign-in (and the AI credentials the
// voice API refuses), two accounts kept apart, and account deletion's storage
// purge around the erase. Cloud Storage, Cloud Tasks and
// the models are in-process stand-ins (server/test/voice-fixtures.ts); no
// request leaves the machine. Fictional people and words only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  AUTH_ORIGIN,
  ISSUER,
  VOICE_RESOURCE,
} from "../../../apps/auth/src/config";
import { advanceOperation, connections } from "../../src/auth-lifecycle";
import type { VoicePurgeConfig } from "../../src/config";
import { finishPurge, RUN_DEADLINE_MS } from "../finish";
import { lookupIdentityAccount } from "../../src/store";
import { createConnectionKey } from "../../src/store/connection-keys";
import {
  postgresDatabase,
  type StoreDatabase,
  type StoreSession,
} from "../../src/store/database";
import { createVoiceApi, voiceTokenVerifier } from "../../src/voice/api";
import { ACCOUNT_SETTLE_SECONDS } from "../../src/voice/config";
import { voiceStore, voiceWorkerStore } from "../../src/voice/store";
import { WORKER_SECRET_HEADER } from "../../src/voice/tasks";
import { createVoiceWorker } from "../../src/voice/worker";
import {
  fakeGcs,
  fakeProvider,
  fakeSummarizer,
  fakeTasks,
  toneFlac,
  PURGE_SECRET,
  WORKER_SECRET,
} from "../../test/voice-fixtures";
import type { IntegrationStage } from "../../../scripts/integration-runner.mts";
import { secret, type ServerIntegrationContext } from "./context";
import { freshAccount } from "./lifecycle-and-billing";

const mic = toneFlac(2000, [[100, 900]]);
const system = toneFlac(2000, [[1000, 1800]]);
const words = {
  mic: [{ startMs: 100, endMs: 900, text: "Fictional mic words about lunch." }],
  system: [
    {
      startMs: 1000,
      endMs: 1800,
      text: "Remote fictional update about the Juniper budget.",
    },
  ],
};

/** The voice API and worker on the voice login, over one stand-in bucket. */
function voiceServices(ctx: ServerIntegrationContext) {
  const waits: number[] = [];
  const gcs = fakeGcs();
  const tasks = fakeTasks();
  const config = {
    DATABASE_URL: ctx.url("voice"),
    issuer: ISSUER,
    resource: VOICE_RESOURCE,
    origin: VOICE_RESOURCE,
    bucket: "fixture-voice-bucket",
    queue: "projects/fixture-project/locations/us-central1/queues/voice",
    workerUrl: "http://127.0.0.1:9",
    workerSecret: WORKER_SECRET,
    invoker: "fixture-tasks@fixture-project.iam.gserviceaccount.com",
  };
  const api = createVoiceApi(config, {
    gcs: gcs.client,
    tasks: tasks.queue,
    verify: voiceTokenVerifier(config, async (input, init) =>
      ctx.native.handler(new Request(input, init)),
    ),
  });
  const worker = createVoiceWorker(
    {
      DATABASE_URL: ctx.url("voice"),
      statementTimeoutMs: 30_000,
      workerSecret: WORKER_SECRET,
      purgeSecret: PURGE_SECRET,
    },
    {
      gcs: gcs.client,
      tasks: tasks.queue,
      provider: fakeProvider(words).provider,
      summarizer: fakeSummarizer(() => ({
        title: "Fictional Juniper sync",
        tldr: "The Juniper budget moved.",
        markdown: "## Notes\n\n- The Juniper budget moved.",
        speakerSuggestions: [],
      })).summarizer,
      // A pre-erase's wait for writes in flight, recorded and taken at once.
      sleep: async (ms) => void waits.push(ms),
    },
  );
  const call = async (
    access: string,
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const response = await api(
      new Request(config.origin + path, {
        method,
        headers: {
          Authorization: "Bearer " + access,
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
  /** Runs every queued stage once, in order. */
  const drain = async () => {
    const statuses: string[] = [];
    while (tasks.queued.length) {
      const { stage, task } = tasks.queued.shift()!;
      const response = await worker(
        new Request(`http://worker.invalid/internal/voice/tasks/${stage}`, {
          method: "POST",
          headers: {
            [WORKER_SECRET_HEADER]: WORKER_SECRET,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(task),
        }),
      );
      statuses.push(((await response.json()) as { status: string }).status);
    }
    return statuses;
  };
  /** A recording uploaded and finalized through the API; its id. */
  const record = async (access: string) => {
    const id = randomUUID();
    const created = await call(access, "POST", "/v1/recordings", {
      recording_id: id,
      capture_mode: "dual_track",
      recorded_at: "2026-12-01T17:00:00Z",
      space: "Juniper",
      tracks: [
        { role: "mic", bytes: mic.length },
        { role: "system", bytes: system.length },
      ],
    });
    assert.equal(created.status, 201, "a voice upload begins");
    for (const s of created.body.upload_sessions)
      gcs.upload(s.upload_url, s.role === "mic" ? mic : system);
    const finalized = await call(
      access,
      "POST",
      `/v1/recordings/${id}/finalize`,
    );
    assert.equal(finalized.body.status, "transcribing");
    return id;
  };
  return { gcs, tasks, api, worker, call, drain, record, waits };
}

/** A Milton Voice sign-in by the person signed in to native in `jar`, sent
 * exactly as the Mac app sends it: a public loopback client registers for the
 * voice resource, asks for it alone, is allowed on the voice consent screen
 * and exchanges its code. */
async function voiceSignIn(
  ctx: ServerIntegrationContext,
  jar: Map<string, string>,
) {
  const { native, request } = ctx;
  const registered = await request(
    native.handler,
    ISSUER + "/oauth2/register",
    new Map(),
    {
      application_type: "native",
      client_name: "Milton Voice for Mac",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: ["http://127.0.0.1:53124/callback"],
      resources: [VOICE_RESOURCE],
      response_types: ["code"],
      scope: "offline_access milton:voice",
      token_endpoint_auth_method: "none",
    },
  );
  assert.equal(registered.status, 201, "the Mac app registers");
  const clientId = ((await registered.json()) as { client_id: string })
    .client_id;
  const verifier = secret();
  const redirect = "http://127.0.0.1:53125/callback";
  const asked = await request(
    native.handler,
    ISSUER +
      "/oauth2/authorize?" +
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirect,
        response_type: "code",
        scope: "offline_access milton:voice",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
        state: secret(),
        resource: VOICE_RESOURCE,
      }),
    jar,
  );
  const consent = new URL(asked.headers.get("Location")!, AUTH_ORIGIN);
  assert.equal(consent.pathname, "/consent", "a voice sign-in asks first");
  const allowed = await request(
    native.handler,
    ISSUER + "/oauth2/consent",
    jar,
    { accept: true, oauth_query: consent.searchParams.toString() },
  );
  assert.equal(allowed.status, 200);
  const back = new URL(((await allowed.json()) as { url: string }).url);
  const exchanged = await request(
    native.handler,
    ISSUER + "/oauth2/token",
    new Map(),
    {
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      redirect_uri: redirect,
      client_id: clientId,
      code_verifier: verifier,
      resource: VOICE_RESOURCE,
    },
    true,
  );
  assert.equal(exchanged.status, 200, "the Mac app gets its voice token");
  const { access_token } = (await exchanged.json()) as { access_token: string };
  return { clientId, token: access_token };
}

/** A connection key for an account with a native identity, made as the app
 * makes one. */
async function keyFor(
  ctx: ServerIntegrationContext,
  userId: string,
  subject: string,
  scope: "read" | "read_write",
) {
  const identity = (
    await ctx.authOwner.query<{ incarnation: string; generation: string }>(
      `SELECT "miltonIdentityIncarnation" incarnation,"miltonSecurityGeneration" generation FROM milton_auth."user" WHERE id=$1`,
      [subject],
    )
  ).rows[0]!;
  return (
    await createConnectionKey(
      postgresDatabase(ctx.url("app")),
      userId,
      { issuer: ISSUER, subject, ...identity },
      { name: `Fictional voice ${scope}`, scope, expiry: null },
    )
  ).key;
}

const toolResult = async (ctx: ServerIntegrationContext, response: Response) =>
  JSON.parse((await ctx.result(response)).result.content![0]!.text) as Record<
    string,
    any
  >;

export const voiceStages: readonly IntegrationStage<ServerIntegrationContext>[] =
  [
    {
      name: "voice-api-real-roles",
      description:
        "voice on its own login: a Mac-shaped voice sign-in's token uploads a recording, transcribed and summarized, and reads it back over sync, while every AI credential (MCP tokens and mk_ keys) gets 401 and MCP refuses the voice token; the MCP transcript tools read it on the MCP login; a second account sees none of it; disconnecting Milton Voice ends its token; composite keys refuse cross-account rows; each login reaches only its own columns",
      dependsOn: ["mcp-readonly-grant"],
      run: async (ctx) => {
        await ctx.ensureAppServices();
        const { owner, authOwner, rpc, config } = ctx;
        const grant = ctx.grant!;
        const readGrant = ctx.readGrant!;
        const subject = ctx.session!.user.id;
        const { userId } = await lookupIdentityAccount(config, {
          provider: ISSUER,
          subject,
        });
        const voice = voiceServices(ctx);
        const writeKey = await keyFor(ctx, userId, subject, "read_write");
        const readKey = await keyFor(ctx, userId, subject, "read");
        const mac = await voiceSignIn(ctx, ctx.authCookies);

        // The Mac app's token does everything; nothing an AI holds gets in.
        const id = await voice.record(mac.token);
        assert.deepEqual(await voice.drain(), ["transcript_ready", "ready"]);
        for (const access of [
          grant.access_token,
          readGrant.access_token,
          writeKey,
          readKey,
        ]) {
          for (const [method, path] of [
            ["GET", "/v1/sync"],
            ["GET", "/v1/settings"],
            ["DELETE", `/v1/recordings/${id}`],
          ] as const)
            assert.equal(
              (await voice.call(access, method, path)).status,
              401,
              `an AI's credential at ${method} ${path}`,
            );
        }
        const synced = await voice.call(mac.token, "GET", "/v1/sync");
        assert.equal(synced.status, 200);
        assert.deepEqual(
          synced.body.items.map((i: { id: string }) => i.id),
          [id],
        );
        assert.match(synced.body.items[0].markdown, /Juniper budget/);
        // A deletion that commits on another connection between a sync
        // page's row read and its content read: the page reads one snapshot,
        // so it serves the recording whole and the next page its tombstone,
        // never `ready` with the empty transcript the deletion leaves.
        const gone = await voice.record(mac.token);
        assert.deepEqual(await voice.drain(), ["transcript_ready", "ready"]);
        const dialect = new PgDialect();
        const base = postgresDatabase(ctx.url("voice"));
        let deleted = false;
        const hooked = (session: StoreSession): StoreSession => ({
          query: async (statement: SQL) => {
            if (
              !deleted &&
              dialect.sqlToQuery(statement).sql.includes("FROM voice_segments")
            ) {
              deleted = true;
              await voiceStore(
                postgresDatabase(ctx.url("voice")),
                userId,
              ).remove(gone);
            }
            return session.query(statement);
          },
        });
        const racing: StoreDatabase = {
          ...hooked(base),
          transaction: (work) => base.transaction((tx) => work(hooked(tx))),
          withConnection: (work) => work(racing),
        };
        const racingStore = voiceStore(racing, userId);
        const page = await racingStore.sync(synced.body.next_seq, 50);
        assert(deleted, "the deletion ran between the page's reads");
        assert.deepEqual(
          page.items.map((i) => [i.id, i.deleted]),
          [[gone, false]],
        );
        assert.match(
          (page.items[0] as { markdown: string }).markdown,
          /Juniper budget/,
          "a recording deleted mid-page is served whole",
        );
        const after = await racingStore.sync(page.next_seq, 50);
        assert.deepEqual(
          after.items.map((i) => [i.id, i.deleted]),
          [[gone, true]],
        );
        const settings = await voice.call(mac.token, "GET", "/v1/settings");
        assert.equal(settings.body.account_id, userId);
        assert(!("can_write" in settings.body));
        assert.equal(
          (
            await voice.call(mac.token, "PATCH", "/v1/settings", {
              default_audio_retention: "keep",
            })
          ).status,
          200,
        );
        // And the voice token works nowhere an AI's would.
        assert.equal((await rpc(mac.token, "tools/list")).status, 401);

        // The transcript tools on the MCP login, both connections.
        for (const access of [grant.access_token, readGrant.access_token]) {
          const listed = await toolResult(
            ctx,
            await rpc(access, "tools/call", {
              name: "list_transcripts",
              arguments: {},
            }),
          );
          assert.deepEqual(
            listed.recordings.map(
              (r: { recording_id: string }) => r.recording_id,
            ),
            [id],
          );
        }
        const found = await toolResult(
          ctx,
          await rpc(readKey, "tools/call", {
            name: "search_transcripts",
            arguments: { query: "Juniper" },
          }),
        );
        assert(found.results.length > 0, "search finds the words");
        const transcript = await toolResult(
          ctx,
          await rpc(grant.access_token, "tools/call", {
            name: "get_transcript",
            arguments: { recording_id: id },
          }),
        );
        assert.equal(transcript.recording.recording_id, id);
        assert.match(transcript.framing, /^Historical call transcript/);
        assert(transcript.segments.length >= 2);
        const tools = (
          await owner.query<{ tool: string }>(
            "SELECT tool FROM usage_calls WHERE user_id=$1 AND tool LIKE '%transcript%' ORDER BY at",
            [userId],
          )
        ).rows.map((r) => r.tool);
        assert.deepEqual(tools, [
          "list_transcripts",
          "list_transcripts",
          "search_transcripts",
          "get_transcript",
        ]);

        // A second account, signed in to native in its own browser, with its
        // own voice sign-in and key.
        await owner.query(
          'DELETE FROM milton_auth."rateLimit"; DELETE FROM milton_guard.rate_bucket',
        );
        const otherJar = new Map<string, string>();
        const otherEmail = "voice-b@example.com";
        const otherPassword = "Fictional voice tenant password";
        await ctx.request(
          ctx.native.handler,
          ISSUER + "/sign-up/email",
          otherJar,
          { email: otherEmail, password: otherPassword, name: "Fictional" },
        );
        await ctx.native.handler(
          new Request(ctx.mail.findLast((m) => m.kind === "verify")!.url),
        );
        assert.equal(
          (
            await ctx.request(
              ctx.native.handler,
              ISSUER + "/sign-in/email",
              otherJar,
              { email: otherEmail, password: otherPassword },
            )
          ).status,
          200,
        );
        const other = (
          await authOwner.query<{ id: string }>(
            `SELECT id FROM milton_auth."user" WHERE email=$1`,
            [otherEmail],
          )
        ).rows[0]!.id;
        // Its Milton account, if signing in did not already make one.
        let otherUser = (
          await owner.query<{ user_id: string }>(
            "SELECT user_id FROM identities WHERE provider=$1 AND subject=$2",
            [ISSUER, other],
          )
        ).rows[0]?.user_id;
        if (!otherUser) {
          otherUser = "m_00000000-0000-4000-8000-0000000000d2";
          await owner.query("INSERT INTO users(id) VALUES($1)", [otherUser]);
          await owner.query(
            "INSERT INTO identities(provider,subject,user_id) VALUES($1,$2,$3)",
            [ISSUER, other, otherUser],
          );
        }
        const otherKey = await keyFor(ctx, otherUser, other, "read_write");
        const otherMac = await voiceSignIn(ctx, otherJar);
        assert.deepEqual(
          (await voice.call(otherMac.token, "GET", "/v1/sync")).body.items,
          [],
        );
        for (const [method, path] of [
          ["GET", `/v1/recordings/${id}`],
          ["DELETE", `/v1/recordings/${id}`],
          ["POST", `/v1/recordings/${id}/resummarize`],
          ["POST", `/v1/recordings/${id}/retry`],
        ] as const)
          assert.equal(
            (await voice.call(otherMac.token, method, path)).status,
            404,
            `the other account's ${method} ${path}`,
          );
        assert.deepEqual(
          (
            await toolResult(
              ctx,
              await rpc(otherKey, "tools/call", {
                name: "list_transcripts",
                arguments: {},
              }),
            )
          ).recordings,
          [],
        );
        assert.equal(
          (
            await toolResult(
              ctx,
              await rpc(otherKey, "tools/call", {
                name: "get_transcript",
                arguments: { recording_id: id },
              }),
            )
          ).error,
          "transcript_not_found",
        );
        assert.equal(
          (
            await toolResult(
              ctx,
              await rpc(otherKey, "tools/call", {
                name: "search_transcripts",
                arguments: { query: "Juniper" },
              }),
            )
          ).results.length,
          0,
        );

        // Rows can't cross accounts, even as the owner.
        const speaker = (
          await owner.query<{ id: string }>(
            "SELECT id FROM voice_speakers WHERE user_id=$1 AND recording_id=$2 LIMIT 1",
            [userId, id],
          )
        ).rows[0]!.id;
        await owner.query(
          "INSERT INTO voice_accounts(user_id) VALUES($1) ON CONFLICT DO NOTHING",
          [otherUser],
        );
        for (const [what, statement, params] of [
          [
            "a segment under another account's recording",
            "INSERT INTO voice_segments(user_id,recording_id,speaker_id,seq,start_ms,end_ms,text) VALUES($1,$2,$3,99,0,1,'x')",
            [otherUser, id, speaker],
          ],
          [
            "a speaker under another account's recording",
            "INSERT INTO voice_speakers(user_id,recording_id,raw_label,role) VALUES($1,$2,'speaker_9','remote')",
            [otherUser, id],
          ],
          [
            "a chunk under another account's recording",
            "INSERT INTO voice_chunks(user_id,recording_id,chunk_index,kind,content) VALUES($1,$2,99,'transcript','x')",
            [otherUser, id],
          ],
        ] as const)
          await assert.rejects(
            owner.query(statement, [...params]),
            (error: { code?: string }) => error.code === "23503",
            what,
          );

        // Each login reaches only its own columns, in fact as on paper.
        const denied = async (
          pool: typeof owner,
          statement: string,
          what: string,
        ) =>
          assert.rejects(
            pool.query(statement),
            (error: { code?: string }) => error.code === "42501",
            what,
          );
        const { mcpPool, appPool } = ctx;
        await denied(
          mcpPool,
          "SELECT upload_sessions FROM voice_recordings",
          "MCP reads no upload session",
        );
        await denied(
          mcpPool,
          "SELECT ciphertext FROM voice_byok_keys",
          "MCP reads no stored key",
        );
        await denied(
          mcpPool,
          "SELECT suggested_name FROM voice_speakers",
          "MCP reads no unconfirmed name",
        );
        await denied(
          mcpPool,
          "UPDATE voice_recordings SET title='x'",
          "MCP writes nothing",
        );
        await denied(
          mcpPool,
          "SELECT * FROM voice_usage_periods",
          "MCP reads no usage",
        );
        await denied(
          appPool,
          "SELECT id FROM voice_recordings",
          "the app reads no recording",
        );
        // Voice's own refusals, as the voice login.
        const voiceLogin = new pg.Pool({
          host: "127.0.0.1",
          port: ctx.port,
          user: "milton_voice_runtime",
          password: ctx.credentials.voice,
          database: "milton",
          ssl: { ca: readFileSync(ctx.cert, "utf8"), rejectUnauthorized: true },
          max: 1,
        });
        try {
          await denied(
            voiceLogin,
            "SELECT final FROM memos",
            "voice reads no memo",
          );
          await denied(
            voiceLogin,
            "SELECT * FROM milton_app.voice_purge",
            "voice reads only the purge columns it checks, never created_at",
          );
          await denied(
            voiceLogin,
            "UPDATE voice_accounts SET voice_test_enabled=true",
            "voice can't grant itself test seconds",
          );
          await denied(
            voiceLogin,
            "UPDATE connection_keys SET revoked_at=now()",
            "voice can't revoke a key",
          );
        } finally {
          await voiceLogin.end();
        }
        // Disconnecting Milton Voice on Connected AIs, as the app does, ends
        // the Mac app's token at once; the other account's stays.
        const row = (
          await ctx.appPool.query(
            "SELECT subject,sid,binding,incarnation,generation FROM milton_app.session WHERE subject=$1 ORDER BY created_at DESC LIMIT 1",
            [subject],
          )
        ).rows[0];
        assert(row, "the person's app session");
        const user = { ...row, id: row.subject };
        const listed = (await connections(config, user)).items.find(
          (c) => c.client_id === mac.clientId,
        );
        assert(listed, "Connected AIs lists the voice sign-in");
        assert.equal(
          (
            await ctx
              .lifecycleFor(user, ctx.appCookies.get("__Host-milton-session")!)
              .run("disconnect", randomUUID(), listed.reference)
          ).operation.progress,
          "complete",
        );
        assert.equal(
          (await voice.call(mac.token, "GET", "/v1/sync")).status,
          401,
          "a disconnected voice token",
        );
        assert.equal(
          (await voice.call(otherMac.token, "GET", "/v1/sync")).status,
          200,
        );
        await owner.query("DELETE FROM users WHERE id=$1", [otherUser]);
        await owner.query("DELETE FROM voice_recordings WHERE user_id=$1", [
          userId,
        ]);
        await owner.query(
          "UPDATE connection_keys SET revoked_at=now() WHERE user_id=$1 AND name LIKE 'Fictional voice %'",
          [userId],
        );
        // The other person's native sign-in stays: removing a native user
        // with a password takes an account deletion, which isn't this stage's.
      },
    },
    {
      name: "voice-deletion-purge",
      description:
        "account deletion with voice: the person's request ends Stripe and stops; milton-finish's step runs pre-erase on the voice login, which marks the account deleting before its rows go, so a stage leased before it cannot publish and no upload lands, and waits out writes in flight; the erase waits for it; post-erase sweeps until nothing is left; a purge outage erases nothing; another account's voice rows and audio stay",
      run: async (ctx) => {
        await ctx.ensureAppServices();
        const { owner, config } = ctx;
        const billing = config.billing!;
        const shared = billing.fetch;
        let customers = 0;
        billing.fetch = async (input, init) => {
          const path = new URL(input).pathname;
          if (path === "/v1/customers" && init.method === "POST")
            return Response.json({ id: `cus_voice${++customers}` });
          if (path === "/v1/subscriptions" && init.method === "GET")
            return Response.json({ data: [] });
          if (path === "/v1/subscriptions" && init.method === "POST") {
            const now = Math.floor(Date.now() / 1000);
            return Response.json({
              id: `sub_voice${customers}`,
              status: "trialing",
              created: now,
              trial_end: now + 30 * 86400,
              items: {
                data: [
                  {
                    current_period_start: now,
                    current_period_end: now + 30 * 86400,
                  },
                ],
              },
            });
          }
          if (/^\/v1\/customers\/cus_voice\d+$/.test(path))
            return Response.json({ deleted: true });
          throw new Error("unexpected_fictional_stripe_request");
        };
        const voice = voiceServices(ctx);
        const calls: { phase: string; account: number }[] = [];
        const state = { down: false };
        try {
          // Two accounts with voice: B stays, A is deleted.
          const b = await freshAccount(ctx, "voice-stays@example.com");
          const a = await freshAccount(ctx, "voice-leaves@example.com");
          const seed = async (userId: string) => {
            const store = voiceStore(
              postgresDatabase(ctx.url("voice")),
              userId,
            );
            const id = randomUUID();
            const object = `staging/${userId}/${id}/mic.flac`;
            await store.createRecording({
              id,
              capture_mode: "mic_only",
              recorded_at: new Date("2026-12-01T17:00:00Z"),
              tracks: [{ role: "mic", object, bytes: mic.length }],
            });
            await voice.gcs.client.write(`audio/${userId}/${id}/mic.flac`, mic);
            await store.finalize(id, [
              {
                role: "mic",
                object: `audio/${userId}/${id}/mic.flac`,
                bytes: mic.length,
                duration_ms: 2000,
              },
            ]);
            // An upload still open when the deletion begins.
            const open = randomUUID();
            const staged = `staging/${userId}/${open}/mic.flac`;
            await store.createRecording({
              id: open,
              capture_mode: "mic_only",
              recorded_at: new Date("2026-12-01T18:00:00Z"),
              tracks: [{ role: "mic", object: staged, bytes: mic.length }],
            });
            const uri = await voice.gcs.client.createUploadSession(staged, {
              size: mic.length,
            });
            await store.saveUploadSessions(open, [
              {
                role: "mic",
                object: staged,
                bytes: mic.length,
                session_uri: uri,
              },
            ]);
            await voice.gcs.client.write(staged, mic.slice(0, 100));
            return { id, uri };
          };
          const kept = await seed(b.userId);
          const leaving = await seed(a.userId);
          const workerStore = voiceWorkerStore(
            postgresDatabase(ctx.url("voice")),
          );
          // A transcription leased before the deletion begins.
          const version = (
            await owner.query<{ v: number }>(
              "SELECT stage_version v FROM voice_recordings WHERE id=$1",
              [leaving.id],
            )
          ).rows[0]!.v;
          const leased = await workerStore.acquire("transcribe", {
            user_id: a.userId,
            recording_id: leaving.id,
            stage_version: version,
          });
          assert("lease" in leased, "the stage leases the recording");
          let stalePublish: unknown = "not tried";
          const voicePurge: VoicePurgeConfig = {
            url: "http://127.0.0.1:9",
            secret: PURGE_SECRET,
            fetch: async (input, init) => {
              if (state.down) throw new TypeError("fictional network failure");
              const { user_id, phase } = JSON.parse(String(init.body)) as {
                user_id: string;
                phase: string;
              };
              assert.equal(user_id, a.userId, "only the deleted account");
              calls.push({
                phase,
                account: (
                  await owner.query("SELECT 1 FROM users WHERE id=$1", [
                    user_id,
                  ])
                ).rowCount!,
              });
              const response = await voice.worker(new Request(input, init));
              if (phase === "pre-erase")
                stalePublish = await workerStore.publishTranscript(
                  leased.lease,
                  {
                    speakers: [],
                    segments: [],
                    billed_seconds: 2,
                  },
                );
              return response;
            },
          };

          // A voice write queued behind the request confirming a deletion,
          // which holds the users row while it records the operation, is
          // refused once that commits: its fence is read after the lock, not
          // from the snapshot its locking statement took before it.
          const confirmed = randomUUID();
          const confirming = await owner.connect();
          try {
            await confirming.query("BEGIN");
            await confirming.query(
              "SELECT 1 FROM users WHERE id=$1 FOR UPDATE",
              [a.userId],
            );
            const queued = voiceStore(
              postgresDatabase(ctx.url("voice")),
              a.userId,
            )
              .createRecording({
                id: randomUUID(),
                capture_mode: "mic_only",
                recorded_at: new Date("2026-12-01T19:00:00Z"),
                tracks: [
                  {
                    role: "mic",
                    object: `staging/${a.userId}/queued/mic.flac`,
                    bytes: mic.length,
                  },
                ],
              })
              .then(
                () => "written",
                (error: { code?: string }) => error.code ?? "failed",
              );
            for (let waited = 0; ; waited += 20) {
              const waiting = (
                await owner.query<{ n: number }>(
                  "SELECT count(*)::int n FROM pg_stat_activity WHERE usename='milton_voice_runtime' AND wait_event_type='Lock'",
                )
              ).rows[0]!.n;
              if (waiting) break;
              assert(waited < 5000, "the voice write waits for the users row");
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await confirming.query(
              "INSERT INTO milton_app.lifecycle(operation_id,issuer,subject,incarnation,user_id,kind,requester_hash,progress) VALUES($1,'https://fictional-issuer.invalid','fictional-confirming','1',$2,'delete',repeat('0',64),'refused')",
              [confirmed, a.userId],
            );
            await confirming.query("COMMIT");
            assert.equal(
              await queued,
              "account_unavailable",
              "a write queued behind the confirmation",
            );
          } finally {
            // Nothing to end once committed; ends a failed step's transaction.
            await confirming.query("ROLLBACK");
            confirming.release();
          }
          await owner.query(
            "DELETE FROM milton_app.lifecycle WHERE operation_id=$1",
            [confirmed],
          );

          // The person's request ends Stripe and stops, calling no worker.
          const operation = randomUUID();
          const started = await a.deletions.run("delete", operation);
          assert.equal(started.failed, false);
          assert.equal(started.operation.progress, "stripe-ended");
          assert.deepEqual(calls, []);
          assert.equal(await a.erased(), false, "nothing erased yet");
          // milton-finish's step for it.
          const finish = () =>
            advanceOperation(
              config,
              started.operation,
              undefined,
              finishPurge(voicePurge, Date.now() + RUN_DEADLINE_MS),
            );
          // The purge is down: the deletion stops before erasing anything.
          state.down = true;
          await assert.rejects(finish(), { code: "voice_purge_unavailable" });
          assert.equal(await a.erased(), false, "nothing erased");
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int n FROM voice_recordings WHERE user_id=$1",
                [a.userId],
              )
            ).rows[0].n,
            2,
          );
          state.down = false;
          // A lease and an open upload were in flight at the marking, so the
          // pre-erase waits ACCOUNT_SETTLE_SECONDS before it sweeps.
          const done = await finish();
          assert.equal(done.progress, "complete");
          assert.deepEqual(
            voice.waits.map((ms) => Math.round(ms / 1000)),
            [ACCOUNT_SETTLE_SECONDS],
          );
          assert.deepEqual(calls, [
            { phase: "pre-erase", account: 1 },
            { phase: "post-erase", account: 0 },
          ]);
          assert.equal(stalePublish, null, "a stale stage cannot publish");
          assert.deepEqual(
            (
              await owner.query(
                "SELECT pre_erased_at IS NOT NULL pre, storage_purged_at IS NOT NULL purged FROM milton_app.voice_purge WHERE operation_id=$1",
                [operation],
              )
            ).rows,
            [{ pre: true, purged: true }],
          );
          assert.equal(await a.erased(), true);
          assert.deepEqual(
            voice.gcs
              .under(`audio/${a.userId}/`)
              .concat(voice.gcs.under(`staging/${a.userId}/`)),
            [],
            "the account's audio is gone",
          );
          assert.equal(
            voice.gcs.sessions.get(leaving.uri)!.aborted,
            true,
            "its open upload was ended",
          );
          // The account that stays keeps its rows, audio and open upload.
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int n FROM voice_recordings WHERE user_id=$1 AND deleted_at IS NULL",
                [b.userId],
              )
            ).rows[0].n,
            2,
          );
          assert.equal(
            voice.gcs.under(`audio/${b.userId}/${kept.id}/`).length,
            1,
          );
          assert.equal(voice.gcs.sessions.get(kept.uri)!.aborted, false);
          assert.equal(
            (
              await owner.query(
                "SELECT deleting FROM voice_accounts WHERE user_id=$1",
                [b.userId],
              )
            ).rows[0].deleting,
            false,
          );
        } finally {
          billing.fetch = shared;
        }
      },
    },
  ];
