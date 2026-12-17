import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  bigint,
  boolean,
  jsonb,
  timestamp,
  primaryKey,
  uniqueIndex,
  foreignKey,
  index,
  check,
  customType,
  doublePrecision,
  smallint,
  uuid,
  bigserial,
  unique,
} from "drizzle-orm/pg-core";

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
export const storeConfig = pgTable(
  "store_config",
  {
    singleton: integer("singleton").primaryKey(),
    trialsEnabled: boolean("trials_enabled").notNull().default(false),
    // Voice's activation switch (0019, docs/voice.md): set by the owner when
    // the voice services first serve, and never cleared while any account
    // may hold voice storage, so account deletion keeps requiring the voice
    // purge even if its configuration is lost (the rollback floor).
    voiceEnabled: boolean("voice_enabled").notNull().default(false),
  },
  (t) => [check("config_singleton", sql`${t.singleton} = 1`)],
);
export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    status: text("status").notNull().default("active"),
    createdAt: createdAt(),
    // Set only by the owner (migrations/011-test-account-roles.sql): marks the
    // fictional end-to-end check account, which usage and metric counts exclude.
    testAccount: boolean("test_account").notNull().default(false),
  },
  (t) => [
    check("users_status", sql`${t.status} IN ('active','deleting')`),
    check(
      "users_id_format",
      sql`${t.id} <> '' AND position(':' in ${t.id}) = 0`,
    ),
  ],
);
// No row, or a row with no status, reads as early access. Rows are created by
// first sign-in, with no status while trials_enabled is on, or canceled for an
// account whose trial-eligibility fingerprint an earlier account claimed
// (milton_app.trial_fingerprint) whether trials are on or off; and by
// the subscription backfill script (enrollForBackfill), with no status, for an
// active account that has none. Stripe owns the trial and the subscription: the
// stripe_* columns and subscription_status mirror what Stripe last answered, and
// the gate reads only those. startedAt and paidThrough stay in place, unread by
// the gate. subscriptionStatus holds any value Stripe sends; NULL means no
// subscription yet, and the gate allows it.
export const trialAccounts = pgTable(
  "trial_accounts",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    paidThrough: timestamp("paid_through", { withTimezone: true }),
    noticeStage: integer("notice_stage").notNull().default(0),
    stripeCustomerId: text("stripe_customer_id").unique(),
    stripeSubscriptionId: text("stripe_subscription_id").unique(),
    subscriptionStatus: text("subscription_status"),
    trialEnd: timestamp("trial_end", { withTimezone: true }),
    currentPeriodStart: timestamp("current_period_start", {
      withTimezone: true,
    }),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    // Advances on every write of the Stripe state above, values unchanged
    // included (0011).
    stripeRevision: bigint("stripe_revision", { mode: "number" })
      .notNull()
      .default(0),
  },
  (t) => [
    check("trial_notice_stage", sql`${t.noticeStage} BETWEEN 0 AND 2`),
    check(
      "trial_stripe_customer",
      sql`${t.stripeCustomerId} IS NULL OR ${t.stripeCustomerId} ~ '^cus_[A-Za-z0-9]{1,251}$'`,
    ),
    check(
      "trial_stripe_subscription",
      sql`${t.stripeSubscriptionId} IS NULL OR ${t.stripeSubscriptionId} ~ '^sub_[A-Za-z0-9]{1,251}$'`,
    ),
    check(
      "trial_subscription_status",
      sql`${t.subscriptionStatus} IS NULL OR char_length(${t.subscriptionStatus}) BETWEEN 1 AND 64`,
    ),
    check(
      "trial_stripe_dates",
      sql`(${t.trialEnd} IS NULL OR isfinite(${t.trialEnd})) AND (${t.currentPeriodStart} IS NULL OR isfinite(${t.currentPeriodStart})) AND (${t.currentPeriodEnd} IS NULL OR isfinite(${t.currentPeriodEnd}))`,
    ),
    check(
      "trial_finite_dates",
      sql`(${t.startedAt} IS NULL OR isfinite(${t.startedAt})) AND (${t.paidThrough} IS NULL OR isfinite(${t.paidThrough}))`,
    ),
  ],
);

export const identities = pgTable(
  "identities",
  {
    provider: text("provider").notNull(),
    subject: text("subject").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.subject] }),
    index("identities_by_user").on(t.userId),
    check("identities_subject", sql`${t.subject} <> ''`),
  ],
);
// Bearer keys a person creates for headless agents. Only the SHA-256 of the
// key's secret is stored; the full key is shown once, at creation. A key is
// refused once revoked_at is set or expires_at has passed; NULL expires_at
// never expires. Account deletion removes the account's keys.
// Each key is bound to the native identity (issuer, subject) and the identity
// incarnation and security generation of the fresh session that created it.
// No runtime may change the binding: a native recovery, security change or
// deletion stops the key for good, and it is never moved to a newer generation.
export const connectionKeys = pgTable(
  "connection_keys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    incarnation: text("incarnation").notNull(),
    generation: text("generation").notNull(),
    secretHash: text("secret_hash").notNull(),
    name: text("name").notNull(),
    scope: text("scope").notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("connection_keys_by_user").on(t.userId),
    index("connection_keys_by_identity").on(t.issuer, t.subject),
    foreignKey({
      name: "connection_keys_identity_fk",
      columns: [t.issuer, t.subject],
      foreignColumns: [identities.provider, identities.subject],
    }).onDelete("cascade"),
    check(
      "connection_key_binding",
      sql`char_length(${t.issuer}) BETWEEN 1 AND 512 AND char_length(${t.subject}) BETWEEN 1 AND 512 AND char_length(${t.incarnation}) BETWEEN 1 AND 128 AND char_length(${t.generation}) BETWEEN 1 AND 128`,
    ),
    check("connection_key_id", sql`${t.id} ~ '^[A-Za-z0-9_-]{22}$'`),
    check("connection_key_hash", sql`${t.secretHash} ~ '^[a-f0-9]{64}$'`),
    check(
      "connection_key_name",
      sql`char_length(${t.name}) BETWEEN 1 AND 60 AND ${t.name} = btrim(${t.name}) AND ${t.name} !~ '[[:cntrl:]]'`,
    ),
    check("connection_key_scope", sql`${t.scope} IN ('read','read_write')`),
    check(
      "connection_key_dates",
      sql`isfinite(${t.createdAt}) AND (${t.expiresAt} IS NULL OR (isfinite(${t.expiresAt}) AND ${t.expiresAt} > ${t.createdAt}))`,
    ),
  ],
);
// One row per admitted tool call, appended alongside its work. The append
// skips an account under a sign-in's, lifecycle's or deletion's FOR UPDATE
// rather than wait (writers and their guard triggers lock FOR NO KEY UPDATE,
// since 0007), and erasure cascades here, so a row can
// never outlive its account. Outcomes stay in the identity-free logs. Rows
// are kept 90 days: only the auth maintenance job deletes older ones, through
// 0008's prune function, oldest first by usage_calls_by_at.
export const usageCalls = pgTable(
  "usage_calls",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull(),
    tool: text("tool").notNull(),
  },
  (t) => [
    index("usage_calls_by_user").on(t.userId, t.at),
    index("usage_calls_by_at").on(t.at),
    check(
      "usage_calls_tool",
      sql`${t.tool} IN ('get_cover_sheet','get_report','list_reports','create_memo','list_transcripts','search_transcripts','get_transcript')`,
    ),
  ],
);

export const saveRequests = pgTable(
  "save_requests",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    requestId: text("request_id").notNull(),
    inputHash: text("input_hash").notNull(),
    // Written once, with the save's outcome, in the save's transaction.
    result: jsonb("result_json").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.requestId] }),
    check("save_request_hashes", sql`${t.inputHash} ~ '^[a-f0-9]{64}$'`),
    check("save_request_id", sql`${t.requestId} ~ '^[A-Za-z0-9._:-]{1,64}$'`),
    check(
      "save_request_result",
      sql`jsonb_typeof(${t.result}) = 'object' AND octet_length(${t.result}::text) <= 65536`,
    ),
    check("save_request_outcome", sql`(${t.result}->>'status') IS NOT NULL`),
  ],
);

// Stripe webhook events already applied, by event id: a redelivery changes
// nothing. Holds the id, type and a sha256 of the raw body, never the payload.
export const stripeEvents = pgTable(
  "stripe_events",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    payloadSha256: text("payload_sha256").notNull(),
  },
  (t) => [
    check(
      "stripe_event_shape",
      sql`${t.id} ~ '^evt_[A-Za-z0-9]{1,251}$' AND char_length(${t.type}) BETWEEN 1 AND 128 AND ${t.payloadSha256} ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);

const oneLineCheck = (column: unknown, max: number) =>
  sql`char_length(${column}) BETWEEN 1 AND ${sql.raw(String(max))} AND ${column} = btrim(${column}) AND ${column} !~ '[[:cntrl:]]'`;
const MEDIA = sql.raw(`('email','chat','post','document','speech')`);

// The request's line and paste rules (#38), so a write path that skips
// checkMemo keeps none: save.ts refuses a request over MAX_REQUEST_LINES (12)
// lines, counting "\n" as split does, or matching one of PASTED. These
// patterns read the stored, trimmed request as PASTED's JavaScript does (no u
// flag, multiline), spelled out so that no PostgreSQL flag, locale or
// collation changes them:
// - a line starts at the start or after one of JavaScript's line terminators
//   (LT: \n, \r, U+2028, U+2029), and . is any other character;
// - \s within a line is WS: JavaScript's WhiteSpace, the spec's tab, VT, FF
//   and U+FEFF plus Unicode's Zs (space, U+00A0, U+1680, U+2000 to U+200A,
//   U+202F, U+205F, U+3000);
// - /i is each ASCII letter in either case: without the u flag JavaScript
//   folds no other character onto one ("ſubject:" passes both);
// - \b is a change between [A-Za-z0-9_] and anything else.
// The rule (Peter, 2026-11-18): never stricter than the code; anything
// save.ts accepts passes here, shown by one case list run against both
// (test/request-rules.ts). Deliberate looseness: WS is fixed, so a space a
// later Unicode version adds to JavaScript's \s passes here while the code
// refuses its line. \r, tab, VT and FF are in LT and WS only to mirror the
// code; memos_request refuses them anyway.
const LT = "\\n\\r\\u2028\\u2029";
const WS =
  "\\t\\v\\f \\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\ufeff";
const LINE = `(^|[${LT}])[${WS}]*`;
const NOT_WORD = `[^A-Za-z0-9_${LT}]`;
const REQUEST_PASTED_SQL = [
  // /^\s*>/m
  `${LINE}>`,
  // /^\s*On\b.*\bwrote:\s*$/im
  `${LINE}[Oo][Nn]${NOT_WORD}([^${LT}]*${NOT_WORD})?[Ww][Rr][Oo][Tt][Ee]:[${WS}]*([${LT}]|$)`,
  // /^\s*(From|Subject):/im
  `${LINE}([Ff][Rr][Oo][Mm]|[Ss][Uu][Bb][Jj][Ee][Cc][Tt]):`,
];
const requestTyped = (request: unknown) =>
  sql.join([
    sql`${request} IS NULL OR (char_length(${request}) - char_length(replace(${request}, chr(10), '')) <= 11`,
    ...REQUEST_PASTED_SQL.map(
      (pattern) => sql` AND ${request} !~ ${sql.raw(`'${pattern}'`)}`,
    ),
    sql`)`,
  ]);

// A personal label for a kind of writing ("vendor decline"), shared by every
// memo of the account. Labels are unique per account regardless of case and
// never change; rows leave only with their account.
export const memoKinds = pgTable(
  "memo_kinds",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    label: text("label").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    uniqueIndex("memo_kinds_label").on(t.userId, sql`lower(${t.label})`),
    check("memo_kinds_label_check", oneLineCheck(t.label, 60)),
  ],
);
// One piece of writing the person settled on: the AI's first draft exactly as
// shown (or none, for writing the person gave; or missing, when the AI no
// longer had it verbatim), the accepted final, and its context. A row's
// words are never updated; only the context columns are updatable. A replace
// deletes the row and inserts its successor under the same id. tier and
// change are set at save, without a model.
export const memos = pgTable(
  "memos",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    kindId: text("kind_id"),
    medium: text("medium").notNull(),
    summary: text("summary").notNull(),
    audience: text("audience"),
    purpose: text("purpose"),
    // draft or edit; NULL for writing the person gave (no first draft).
    mode: text("mode"),
    firstDraft: text("first_draft"),
    // kept: first_draft holds it; missing: the AI no longer had it; none: the
    // person gave the writing.
    firstDraftState: text("first_draft_state").notNull(),
    final: text("final").notNull(),
    // Normalized token Levenshtein, first draft to final, over the longer.
    change: doublePrecision("change"),
    // own: the person's words; steered: a drafted final in which code finds
    // a change from its first draft; untouched: one in which it finds none.
    tier: text("tier").notNull(),
    clientJson: text("client_json").notNull(),
    requestId: text("request_id").notNull(),
    createdAt: createdAt(),
    contextUpdatedAt: timestamp("context_updated_at", { withTimezone: true }),
    // The ask the AI sent for the writing, asked to be only what the person
    // typed (drafted memos only), never served to an AI; the person can clear
    // it.
    request: text("request"),
    // itemized: memo_changes lists every spot code found; too_large: past the
    // diff's bounds, none. NULL before 0015 and without a kept first draft.
    changesState: text("changes_state"),
    search: tsvector("search").generatedAlwaysAs(
      sql`to_tsvector('english'::regconfig, summary || ' ' || coalesce(purpose, '') || ' ' || coalesce(audience, '') || ' ' || final)`,
    ),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    foreignKey({
      name: "memos_kind_fk",
      columns: [t.userId, t.kindId],
      foreignColumns: [memoKinds.userId, memoKinds.id],
    }).onDelete("cascade"),
    index("memos_by_user").on(t.userId, t.createdAt),
    check("memos_id", sql`${t.id} ~ '^[0-9a-f-]{36}$'`),
    check("memos_medium", sql`${t.medium} IN ${MEDIA}`),
    check("memos_summary", oneLineCheck(t.summary, 200)),
    check(
      "memos_audience",
      sql`${t.audience} IS NULL OR (${oneLineCheck(t.audience, 100)})`,
    ),
    check(
      "memos_purpose",
      sql`${t.purpose} IS NULL OR (${oneLineCheck(t.purpose, 100)})`,
    ),
    check(
      "memos_first_draft",
      sql`${t.firstDraftState} IN ('kept','missing','none') AND (${t.firstDraft} IS NOT NULL) = (${t.firstDraftState} = 'kept') AND (${t.mode} IS NULL) = (${t.firstDraftState} = 'none') AND (${t.change} IS NULL OR ${t.firstDraftState} = 'kept')`,
    ),
    check(
      "memos_mode",
      sql`${t.mode} IS NULL OR ${t.mode} IN ('draft','edit')`,
    ),
    check(
      "memos_words",
      sql`btrim(${t.final}) <> '' AND octet_length(${t.final}) <= 262144 AND (${t.firstDraft} IS NULL OR octet_length(${t.firstDraft}) <= 262144)`,
    ),
    check(
      "memos_change",
      sql`${t.change} IS NULL OR (${t.change} >= 0 AND ${t.change} <= 1)`,
    ),
    check("memos_tier", sql`${t.tier} IN ('own','steered','untouched')`),
    check(
      "memos_client_object",
      sql`jsonb_typeof(${t.clientJson}::jsonb)='object'`,
    ),
    check("memos_request_id", sql`${t.requestId} ~ '^[A-Za-z0-9._:-]{1,64}$'`),
    check(
      "memos_request",
      sql`${t.request} IS NULL OR (${t.firstDraftState} <> 'none' AND char_length(${t.request}) BETWEEN 1 AND 600 AND ${t.request} = btrim(${t.request}, ' ' || chr(10)) AND translate(${t.request}, chr(10), '') !~ '[[:cntrl:]]')`,
    ),
    check("memos_request_typed", requestTyped(t.request)),
    check(
      "memos_changes_state",
      sql`${t.changesState} IS NULL OR (${t.changesState} IN ('itemized','too_large') AND ${t.firstDraftState} = 'kept')`,
    ),
  ],
);
// What changed from a memo's kept first draft to its final (0015): one row per
// spot code found, in text order. Offsets are UTF-16 indices into first_draft
// and final; each side is cut to 300 characters, with truncated set. about is
// 'format' for a Markdown-only spot and otherwise NULL.
export const memoChanges = pgTable(
  "memo_changes",
  {
    userId: text("user_id").notNull(),
    memoId: text("memo_id").notNull(),
    n: smallint("n").notNull(),
    draftStart: integer("draft_start"),
    draftEnd: integer("draft_end"),
    finalStart: integer("final_start"),
    finalEnd: integer("final_end"),
    before: text("before").notNull(),
    after: text("after").notNull(),
    truncated: boolean("truncated").notNull().default(false),
    // format, from code, for a Markdown-only spot; otherwise NULL.
    about: text("about"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.memoId, t.n] }),
    foreignKey({
      name: "memo_changes_memo_fk",
      columns: [t.userId, t.memoId],
      foreignColumns: [memos.userId, memos.id],
    }).onDelete("cascade"),
    check("memo_changes_n", sql`${t.n} BETWEEN 0 AND 119`),
    check(
      "memo_changes_offsets",
      sql`(${t.draftStart} IS NULL) = (${t.draftEnd} IS NULL) AND (${t.finalStart} IS NULL) = (${t.finalEnd} IS NULL) AND (${t.draftStart} IS NULL OR 0 <= ${t.draftStart} AND ${t.draftStart} <= ${t.draftEnd}) AND (${t.finalStart} IS NULL OR 0 <= ${t.finalStart} AND ${t.finalStart} <= ${t.finalEnd})`,
    ),
    check(
      "memo_changes_sides",
      sql`char_length(${t.before}) <= 300 AND char_length(${t.after}) <= 300 AND (${t.before} <> '' OR ${t.after} <> '')`,
    ),
    check(
      "memo_changes_labels",
      sql`${t.about} IS NULL OR ${t.about} = 'format'`,
    ),
  ],
);
// The account's "Keep memos" switch; no row reads as on.
export const memoSettings = pgTable("memo_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  keepMemos: boolean("keep_memos").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Voice (0019, docs/voice.md): recordings the Mac app uploads, their
// transcripts and summaries. Every table carries user_id and cascades from
// users, directly or through a composite (user_id, ...) foreign key, so no
// row can name another account's parent and account erasure removes them all.
// Runtime grants: migrations/018-voice-roles.sql.
const AUDIO_RETENTION = sql.raw(`('keep','30d','delete_after_stt')`);
const providerCheck = (column: unknown) =>
  sql`${column} ~ '^[a-z0-9_-]{2,32}$'`;
const leasePair = (id: unknown, expires: unknown) =>
  sql`(${id} IS NULL) = (${expires} IS NULL)`;

// One row per account that has used voice: its sync counter, settings and
// the deletion flag the worker's pre-erase sets. voice_test_enabled is set
// only by the owner (no runtime may write it).
export const voiceAccounts = pgTable(
  "voice_accounts",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    lastSyncSeq: bigint("last_sync_seq", { mode: "number" })
      .notNull()
      .default(0),
    defaultAudioRetention: text("default_audio_retention")
      .notNull()
      .default("keep"),
    byokSttProvider: text("byok_stt_provider"),
    byokSttModel: text("byok_stt_model"),
    mcpTranscriptsEnabled: boolean("mcp_transcripts_enabled")
      .notNull()
      .default(true),
    voiceTestEnabled: boolean("voice_test_enabled").notNull().default(false),
    deleting: boolean("deleting").notNull().default(false),
    // When no write that passed its check before the account was marked
    // deleting can still land (0020): set once, by the purge's first
    // pre-erase, which answers "not finished" until then.
    writesSettleAt: timestamp("writes_settle_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "voice_accounts_retention",
      sql`${t.defaultAudioRetention} IN ${AUDIO_RETENTION}`,
    ),
    check("voice_accounts_sync_seq", sql`${t.lastSyncSeq} >= 0`),
    check(
      "voice_accounts_byok",
      sql`(${t.byokSttProvider} IS NULL OR ${providerCheck(t.byokSttProvider)}) AND (${t.byokSttModel} IS NULL OR char_length(${t.byokSttModel}) BETWEEN 1 AND 128)`,
    ),
  ],
);
// A person's own speech-to-text provider key, envelope-encrypted with Cloud
// KMS: a wrapped data key, the AES-256-GCM ciphertext and its nonce, bound by
// AAD to (user_id, provider, key_version). Only the last characters are kept
// in the clear, to show which key is stored.
export const voiceByokKeys = pgTable(
  "voice_byok_keys",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    keyVersion: integer("key_version").notNull(),
    wrappedDek: customType<{ data: Buffer }>({ dataType: () => "bytea" })(
      "wrapped_dek",
    ).notNull(),
    ciphertext: customType<{ data: Buffer }>({ dataType: () => "bytea" })(
      "ciphertext",
    ).notNull(),
    nonce: customType<{ data: Buffer }>({ dataType: () => "bytea" })(
      "nonce",
    ).notNull(),
    last4: text("last4").notNull(),
    createdAt: createdAt(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.provider, t.keyVersion] }),
    check("voice_byok_keys_provider", providerCheck(t.provider)),
    check("voice_byok_keys_version", sql`${t.keyVersion} >= 1`),
    check(
      "voice_byok_keys_last4",
      sql`char_length(${t.last4}) BETWEEN 1 AND 8`,
    ),
    check("voice_byok_keys_nonce", sql`octet_length(${t.nonce}) = 12`),
  ],
);
// Recorded seconds used per billing period (a Stripe period start, or the
// trial's lifetime key), split by who transcribed them.
export const voiceUsagePeriods = pgTable(
  "voice_usage_periods",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    periodKey: text("period_key").notNull(),
    billedSeconds: integer("billed_seconds").notNull().default(0),
    byokSeconds: integer("byok_seconds").notNull().default(0),
    geminiSeconds: integer("gemini_seconds").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.periodKey] }),
    check(
      "voice_usage_periods_key",
      sql`${t.periodKey} ~ '^[A-Za-z0-9:._-]{1,64}$'`,
    ),
    check(
      "voice_usage_periods_seconds",
      sql`${t.billedSeconds} >= 0 AND ${t.byokSeconds} >= 0 AND ${t.geminiSeconds} >= 0`,
    ),
  ],
);
// One recording: its upload, pipeline state and sync position. The id comes
// from the Mac app, so a retried create is the same row. sync_seq takes the
// account's next value on every change; deleted_at marks a tombstone that
// sync still reports.
export const voiceRecordings = pgTable(
  "voice_recordings",
  {
    id: uuid("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    syncSeq: bigint("sync_seq", { mode: "number" }).notNull(),
    title: text("title"),
    titleSource: text("title_source"),
    captureMode: text("capture_mode").notNull(),
    requestedTemplateId: text("requested_template_id"),
    space: text("space"),
    languageMode: text("language_mode"),
    audioRetention: text("audio_retention").notNull(),
    usedByok: boolean("used_byok").notNull().default(false),
    status: text("status").notNull(),
    stageVersion: integer("stage_version").notNull().default(0),
    leaseId: uuid("lease_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    // Unused since 0020 (attempts replaced it); dropped by a later migration.
    summarizeAttempts: integer("summarize_attempts").notNull().default(0),
    // The current stage's retry schedule (0020): failed tries that made no
    // progress (each uses one slot of RETRY_SECONDS), and when its next try
    // is due. Only these decide when a stage runs; the reaper requeues one
    // overdue with no live lease. The default stamps existing rows with the
    // migration's time, so a stage already running is seen by the reaper.
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The person's own requests: Retry of a failed or paused recording, and
    // re-summarize.
    personRetries: integer("person_retries").notNull().default(0),
    resummarizeRequests: integer("resummarize_requests").notNull().default(0),
    audioTracks: jsonb("audio_tracks"),
    uploadSessions: jsonb("upload_sessions"),
    timeAnchors: jsonb("time_anchors"),
    durationMs: integer("duration_ms"),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
    errorCode: text("error_code"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    // When finalize first accepted the audio: the 30d retention clock. Set
    // once, never reset.
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
    // When the recording entered its current status (0020): the clock of
    // the 7-day failed and 60-day paused rules. Only a status change moves
    // it (store.ts, setStatus). The default stamps existing rows with the
    // migration's time, so their clocks start then: never sooner than they
    // would have.
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // When every storage object (audio, stt-raw, open upload sessions) was
    // confirmed gone; NULL on a tombstone means the reaper still owes it.
    storageClearedAt: timestamp("storage_cleared_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("voice_recordings_user_id_id").on(t.userId, t.id),
    unique("voice_recordings_user_sync_seq").on(t.userId, t.syncSeq),
    index("voice_recordings_by_user").on(t.userId, t.recordedAt),
    // The reaper's scans, each a partial index so none reads the table.
    index("voice_recordings_active_stage")
      .on(t.updatedAt)
      .where(
        sql`${t.deletedAt} IS NULL AND ${t.status} IN ('transcribing','transcript_ready','summarizing')`,
      ),
    index("voice_recordings_pending_clear")
      .on(t.deletedAt)
      .where(sql`${t.deletedAt} IS NOT NULL AND ${t.storageClearedAt} IS NULL`),
    index("voice_recordings_retention_due")
      .on(t.finalizedAt)
      .where(
        sql`${t.deletedAt} IS NULL AND ${t.audioTracks} IS NOT NULL AND ${t.storageClearedAt} IS NULL AND ${t.audioRetention} IN ('delete_after_stt','30d')`,
      ),
    index("voice_recordings_stale_upload")
      .on(t.updatedAt)
      .where(sql`${t.deletedAt} IS NULL AND ${t.status} = 'uploading'`),
    // The reaper's scan of stages overdue (0020), by when they were due.
    index("voice_recordings_due")
      .on(t.nextAttemptAt)
      .where(
        sql`${t.deletedAt} IS NULL AND ${t.status} IN ('transcribing','transcript_ready','summarizing')`,
      ),
    // Retention's other two scans (0020): audio paused over quota, by when
    // it was paused, and delete_after_stt audio not yet cleared (few rows:
    // in-flight, paused, failed in the last 7 days, or a delete that failed),
    // by when it entered its status.
    index("voice_recordings_paused")
      .on(t.statusChangedAt)
      .where(sql`${t.deletedAt} IS NULL AND ${t.status} = 'quota_paused'`),
    // An account's uploads and paused recordings, counted under its lock by
    // create and finalize (0020): few rows each, never the whole account.
    index("voice_recordings_pending")
      .on(t.userId, t.status)
      .where(
        sql`${t.deletedAt} IS NULL AND ${t.status} IN ('uploading','quota_paused')`,
      ),
    index("voice_recordings_delete_after_stt")
      .on(t.statusChangedAt)
      .where(
        sql`${t.deletedAt} IS NULL AND ${t.audioTracks} IS NOT NULL AND ${t.storageClearedAt} IS NULL AND ${t.audioRetention} = 'delete_after_stt'`,
      ),
    // Audio the reaper claimed and has not yet confirmed gone (0020): a
    // claim whose deletes failed, found again on the next pass.
    index("voice_recordings_audio_claimed")
      .on(t.updatedAt)
      .where(
        sql`${t.deletedAt} IS NULL AND ${t.audioTracks} IS NULL AND ${t.storageClearedAt} IS NULL AND ${t.status} <> 'uploading'`,
      ),
    check(
      "voice_recordings_title",
      sql`(${t.title} IS NULL OR char_length(${t.title}) BETWEEN 1 AND 200) AND (${t.titleSource} IS NULL OR ${t.titleSource} IN ('ai','user'))`,
    ),
    check(
      "voice_recordings_capture_mode",
      sql`${t.captureMode} IN ('dual_track','mic_only')`,
    ),
    check(
      "voice_recordings_retention",
      sql`${t.audioRetention} IN ${AUDIO_RETENTION}`,
    ),
    check(
      "voice_recordings_status",
      sql`${t.status} IN ('uploading','quota_paused','byok_key_error','transcribing','transcript_ready','summarizing','ready','summary_failed','failed')`,
    ),
    check(
      "voice_recordings_counters",
      sql`${t.syncSeq} >= 1 AND ${t.stageVersion} >= 0 AND ${t.summarizeAttempts} >= 0 AND (${t.durationMs} IS NULL OR ${t.durationMs} >= 0)`,
    ),
    check("voice_recordings_lease", leasePair(t.leaseId, t.leaseExpiresAt)),
    check(
      "voice_recordings_retries",
      sql`${t.attempts} >= 0 AND ${t.personRetries} >= 0 AND ${t.resummarizeRequests} >= 0`,
    ),
  ],
);
// Seconds held against a period while a recording transcribes, settled on
// the provider's reported duration.
export const voiceUsageReservations = pgTable(
  "voice_usage_reservations",
  {
    recordingId: uuid("recording_id").primaryKey(),
    userId: text("user_id").notNull(),
    periodKey: text("period_key").notNull(),
    reservedSeconds: integer("reserved_seconds").notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "voice_usage_reservations_recording_fk",
      columns: [t.userId, t.recordingId],
      foreignColumns: [voiceRecordings.userId, voiceRecordings.id],
    }).onDelete("cascade"),
    check("voice_usage_reservations_seconds", sql`${t.reservedSeconds} >= 0`),
    check(
      "voice_usage_reservations_key",
      sql`${t.periodKey} ~ '^[A-Za-z0-9:._-]{1,64}$'`,
    ),
    // The quota's held seconds: open reservations of one account's period
    // (readQuota). Settled rows are kept, so without it every quota read
    // scans the whole table.
    index("voice_usage_reservations_open")
      .on(t.userId, t.periodKey)
      .where(sql`${t.settledAt} IS NULL`),
  ],
);
// One speech-to-text job per recording track.
export const voiceSttJobs = pgTable(
  "voice_stt_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    trackRole: text("track_role").notNull(),
    provider: text("provider").notNull(),
    externalJobId: text("external_job_id"),
    rawOutputGcsUri: text("raw_output_gcs_uri"),
    status: text("status").notNull(),
    stageVersion: integer("stage_version").notNull().default(0),
    leaseId: uuid("lease_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    errorCode: text("error_code"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("voice_stt_jobs_track").on(t.userId, t.recordingId, t.trackRole),
    foreignKey({
      name: "voice_stt_jobs_recording_fk",
      columns: [t.userId, t.recordingId],
      foreignColumns: [voiceRecordings.userId, voiceRecordings.id],
    }).onDelete("cascade"),
    check("voice_stt_jobs_track_role", sql`${t.trackRole} IN ('mic','system')`),
    check("voice_stt_jobs_provider", providerCheck(t.provider)),
    check(
      "voice_stt_jobs_status",
      sql`${t.status} IN ('queued','submitting','ambiguous','processing','completed','deleted','failed')`,
    ),
    check(
      "voice_stt_jobs_counters",
      sql`${t.stageVersion} >= 0 AND ${t.attempts} >= 0`,
    ),
    check("voice_stt_jobs_lease", leasePair(t.leaseId, t.leaseExpiresAt)),
  ],
);
// People the account names across recordings.
export const voicePeople = pgTable(
  "voice_people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    canonicalName: text("canonical_name").notNull(),
    aliases: text("aliases")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: createdAt(),
  },
  (t) => [
    unique("voice_people_user_id_id").on(t.userId, t.id),
    index("voice_people_by_name").on(t.userId, sql`lower(${t.canonicalName})`),
    check("voice_people_name", oneLineCheck(t.canonicalName, 100)),
  ],
);
// A diarized speaker in one recording. The mic track is always self.
// Deleting a person leaves the speaker, with person_id cleared (the
// migration names only that column in ON DELETE SET NULL).
export const voiceSpeakers = pgTable(
  "voice_speakers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    rawLabel: text("raw_label").notNull(),
    displayName: text("display_name"),
    suggestedName: text("suggested_name"),
    suggestionEvidence: text("suggestion_evidence"),
    role: text("role").notNull(),
    personId: uuid("person_id"),
  },
  (t) => [
    unique("voice_speakers_user_recording_id").on(
      t.userId,
      t.recordingId,
      t.id,
    ),
    unique("voice_speakers_raw_label").on(t.userId, t.recordingId, t.rawLabel),
    foreignKey({
      name: "voice_speakers_recording_fk",
      columns: [t.userId, t.recordingId],
      foreignColumns: [voiceRecordings.userId, voiceRecordings.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "voice_speakers_person_fk",
      columns: [t.userId, t.personId],
      foreignColumns: [voicePeople.userId, voicePeople.id],
    }).onDelete("set null"),
    check("voice_speakers_role", sql`${t.role} IN ('self','remote','unknown')`),
    check(
      "voice_speakers_names",
      sql`char_length(${t.rawLabel}) BETWEEN 1 AND 64 AND (${t.displayName} IS NULL OR char_length(${t.displayName}) BETWEEN 1 AND 100) AND (${t.suggestedName} IS NULL OR char_length(${t.suggestedName}) BETWEEN 1 AND 100) AND (${t.suggestionEvidence} IS NULL OR char_length(${t.suggestionEvidence}) <= 500)`,
    ),
  ],
);
// The verbatim transcript, one row per utterance in time order.
// bleed_suppressed marks a mic segment the system track overlapped.
export const voiceSegments = pgTable(
  "voice_segments",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    speakerId: uuid("speaker_id").notNull(),
    seq: integer("seq").notNull(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    text: text("text").notNull(),
    bleedSuppressed: boolean("bleed_suppressed").notNull().default(false),
  },
  (t) => [
    unique("voice_segments_seq").on(t.userId, t.recordingId, t.seq),
    // The speaker foreign key's own columns (0020): a speaker deleted, or
    // cascaded from its recording or account, finds its segments here
    // instead of scanning the recording's.
    index("voice_segments_speaker").on(t.userId, t.recordingId, t.speakerId),
    foreignKey({
      name: "voice_segments_speaker_fk",
      columns: [t.userId, t.recordingId, t.speakerId],
      foreignColumns: [
        voiceSpeakers.userId,
        voiceSpeakers.recordingId,
        voiceSpeakers.id,
      ],
    }).onDelete("cascade"),
    check(
      "voice_segments_times",
      sql`${t.seq} >= 0 AND ${t.startMs} >= 0 AND ${t.endMs} >= ${t.startMs}`,
    ),
  ],
);
// Bounded search chunks of a transcript or summary, with speaker names
// denormalized for filtering. tsv is generated ('simple', no stemming). The
// unique (user_id, recording_id, kind, chunk_index) index also serves lookups
// by recording, so there is no separate one.
export const voiceChunks = pgTable(
  "voice_chunks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    kind: text("kind").notNull(),
    startMs: integer("start_ms"),
    endMs: integer("end_ms"),
    // Never read, and no longer written; dropped by a later migration.
    speakerIds: uuid("speaker_ids").array(),
    speakerNames: text("speaker_names").array(),
    content: text("content").notNull(),
    tsv: tsvector("tsv").generatedAlwaysAs(
      sql`to_tsvector('simple'::regconfig, content)`,
    ),
  },
  (t) => [
    unique("voice_chunks_index").on(
      t.userId,
      t.recordingId,
      t.kind,
      t.chunkIndex,
    ),
    foreignKey({
      name: "voice_chunks_recording_fk",
      columns: [t.userId, t.recordingId],
      foreignColumns: [voiceRecordings.userId, voiceRecordings.id],
    }).onDelete("cascade"),
    // Search within one account: btree_gin (0020) lets user_id join tsv in
    // one GIN index, which keeps no per-account postings but intersects the
    // user_id entry with each word's entry before the table is read.
    index("voice_chunks_user_tsv").using("gin", t.userId, t.tsv),
    index("voice_chunks_speaker_names").using("gin", t.speakerNames),
    check("voice_chunks_kind", sql`${t.kind} IN ('transcript','summary')`),
    check(
      "voice_chunks_times",
      sql`${t.chunkIndex} >= 0 AND (${t.startMs} IS NULL) = (${t.endMs} IS NULL) AND (${t.startMs} IS NULL OR (${t.startMs} >= 0 AND ${t.endMs} >= ${t.startMs}))`,
    ),
    check(
      "voice_chunks_content",
      sql`char_length(${t.content}) BETWEEN 1 AND 8000`,
    ),
  ],
);
// A recording's summary: publishing a new version deletes the older one, so
// there is at most one row. version rises with each, as the voice API's
// summary.version does. Code reads the newest version and never names
// is_current, template_id or the two unique indexes on version and
// is_current: is_current takes its default (0020) until 0021 drops them.
export const voiceSummaries = pgTable(
  "voice_summaries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull(),
    recordingId: uuid("recording_id").notNull(),
    version: integer("version").notNull(),
    templateId: text("template_id"),
    model: text("model"),
    isCurrent: boolean("is_current").notNull().default(true),
    markdown: text("markdown").notNull(),
    structuredJson: jsonb("structured_json"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("voice_summaries_version").on(t.userId, t.recordingId, t.version),
    uniqueIndex("voice_summaries_current")
      .on(t.userId, t.recordingId)
      .where(sql`${t.isCurrent}`),
    foreignKey({
      name: "voice_summaries_recording_fk",
      columns: [t.userId, t.recordingId],
      foreignColumns: [voiceRecordings.userId, voiceRecordings.id],
    }).onDelete("cascade"),
    check("voice_summaries_version_check", sql`${t.version} >= 1`),
    check(
      "voice_summaries_markdown",
      sql`octet_length(${t.markdown}) <= 262144`,
    ),
  ],
);
// Where the voice reaper's orphan sweep resumes (0020, docs/voice.md): one
// row, made by the migration and updated by the voice worker each pass, so
// the sweep walks the whole bucket over many passes instead of its
// first pages every time. orphan_cursor is the last object name a pass
// examined (it names an account and recording), or NULL to start at the top.
export const voiceReaper = pgTable(
  "voice_reaper",
  {
    singleton: integer("singleton").primaryKey().default(1),
    orphanCursor: text("orphan_cursor"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [check("voice_reaper_singleton", sql`${t.singleton} = 1`)],
);
