// The voice tables as the voice API and worker change them (docs/voice.md),
// always as one account, through milton_voice_runtime.
//
// Every writer takes its locks in one order, and never the reverse:
//   users (FOR NO KEY UPDATE) -> voice_accounts (FOR UPDATE) -> voice_* rows.
// The users lock is the one memo writers take, so account erasure (users FOR
// UPDATE, then the cascade) waits for a voice writer or makes it wait, never
// both. The voice_accounts lock serializes the account's writers, so the sync
// counter it holds is handed out in commit order: every change a sync can see
// takes last_sync_seq + 1 inside a transaction that holds that lock until
// COMMIT, so a reader that has seen sequence N never later finds a smaller
// one appear.
import { sql, type SQL } from "drizzle-orm";
import {
  buildSearchChunks,
  inertMarkdown,
  renderRecordingMarkdown,
} from "@milton/voice/markdown";
import {
  fairUseGeminiSeconds,
  voiceAllowance,
  type AudioRetention,
  type CaptureMode,
  type RecordingStatus,
  type SpeakerRole,
  type TrackRole,
} from "@milton/voice/types";
import {
  readSnapshot,
  type StoreDatabase,
  type StoreSession,
} from "../store/database";
import { StoreError } from "../store/errors";
import { accountUnavailable } from "../store/accounts";
import { deletionBegun } from "../store/billing";
import { speakerName } from "./names";
import { ACCOUNT_SETTLE_SECONDS } from "./config";

/** A track the Mac app declared at create, and its upload session. */
export interface UploadSession {
  role: TrackRole;
  object: string;
  bytes: number;
  crc32c?: string;
  session_uri?: string;
}
/** A finalized track: verified FLAC under audio/. */
export interface AudioTrack {
  role: TrackRole;
  object: string;
  bytes: number;
  duration_ms: number;
}
export interface RecordingRow {
  id: string;
  user_id: string;
  sync_seq: number;
  title: string | null;
  title_source: "ai" | "user" | null;
  capture_mode: CaptureMode;
  space: string | null;
  audio_retention: AudioRetention;
  status: RecordingStatus;
  stage_version: number;
  lease_id: string | null;
  lease_expires_at: Date | null;
  attempts: number;
  next_attempt_at: Date;
  person_retries: number;
  resummarize_requests: number;
  audio_tracks: AudioTrack[] | null;
  upload_sessions: UploadSession[] | null;
  duration_ms: number | null;
  recorded_at: Date;
  error_code: string | null;
  deleted_at: Date | null;
  finalized_at: Date | null;
  storage_cleared_at: Date | null;
  updated_at: Date;
}
export interface Quota {
  allowed_seconds: number;
  used_seconds: number;
  reserved_seconds: number;
  remaining_seconds: number;
  period_key: string | null;
}

/** A stage's one retry schedule (attempts, next_attempt_at): after a try
 * that failed on an error that may pass and kept nothing new, the next is
 * due this many seconds later, one slot per such failure; a worker that died
 * mid-try (its lease expired) uses a slot too. Once every slot is used the
 * stage fails. 30 s and 2 minutes outlast a blip (a dropped connection, a
 * rate limit's window); 15 minutes, 1, 4 and 12 hours outlast a provider
 * outage or a spent daily quota, about 17.6 hours in all, before the person
 * is asked to retry. Seven tries at most, so the total stays bounded. */
export const RETRY_SECONDS = [30, 120, 900, 3600, 4 * 3600, 12 * 3600] as const;
/** Retries the person may make of one failed recording. Each may run a whole transcription again, up to
 * 7 tries a stage (RETRY_SECONDS), so 3 bounds one recording at four full
 * runs; the fair-use cap bounds the account. */
export const MAX_PERSON_RETRIES = 3;
/** Summaries the person may ask again for one recording. Each is a summarizer
 * call over the whole transcript, with its own automatic schedule, counted
 * apart (resummarize_requests) so an outage never uses up the person's. */
export const MAX_RESUMMARIZE_REQUESTS = 3;
/** A failed recording's audio under delete_after_stt is kept this many days
 * after it failed (status_changed_at, setStatus): the window the person has
 * to press Retry, which needs the audio. A rename or any other change to a
 * failed row leaves the clock; a Retry moves it out of failed, and a new
 * failure starts it again. */
export const FAILED_AUDIO_DAYS = 7;
/** Audio paused over quota is kept this many days after it was paused
 * (status_changed_at, setStatus): past the start of the next monthly period
 * (at most about 31 days away) with margin, so the person can press Retry
 * in a period with room (nothing re-admits a paused call on its own). Then
 * its audio is deleted and the recording ends failed with quota_expired. A
 * re-finalize that keeps it paused leaves the clock. */
export const PAUSED_AUDIO_DAYS = 60;
/** A stage's lease: the worker's 900 s request timeout
 * (WORKER_REQUEST_TIMEOUT_MS) plus a margin, so a lease outlives the request
 * holding it. */
export const LEASE_SECONDS = 960;
/** A stage due this long ago with no live lease is enqueued again by the
 * reaper: every enqueue runs right after its commit and gives up after 10 s
 * (tasks.ts), and Cloud Tasks dispatches at the due time, so two minutes
 * leaves margin for a slow request. The reaper never changes the stage's
 * version for that: it enqueues the same try, under its round's name. */
export const REAP_MARGIN_SECONDS = 120;
/** The reaper's rounds for a stage overdue with no lease: in its first 15
 * minutes past due it enqueues under the stage's own task name (tasks.ts,
 * taskName), which Cloud Tasks refuses while that task still waits in the
 * queue (nothing changes) and accepts if the enqueue was lost; each later
 * 15 minutes is a name of its own. Cloud Tasks gives up on a task after its
 * 5 deliveries (about 8 minutes of backoff when the worker cannot answer)
 * and then holds its name for about an hour, so a round of 15 minutes
 * replaces a task it gave up on within 20 minutes (15, plus the reaper's 5),
 * well inside that hour. A stage that is only waiting its turn keeps its
 * task and version; each round past the first adds at most one more task of
 * the same version, which does nothing once one of the two has run (the
 * worker takes a lease only for the current version, never over a lease). */
export const REAP_ROUND_SECONDS = 900;
/** A stage still overdue this long is stuck or the queue is far behind, and
 * the reaper says so (voice_stage_overdue, which pages). A lost or abandoned
 * task is replaced within 20 minutes, so a stage overdue an hour means every
 * task is held up: a paused queue, a worker that answers the reaper but
 * cannot run a stage, or a backlog the 2-dispatch cap cannot clear in an
 * hour (more than 8 full-length stages of 15 minutes ahead of it). */
export const OVERDUE_LINE_SECONDS = 3600;
/** The same for one recording's deletion, counted from its deleted_at, which
 * is when the deletion's transaction began, not when it committed: that
 * transaction is about a dozen statements, each ended by the voice login's
 * 30 s statement timeout, so it commits within 360 s; with the write's 20 s
 * and the 10 s to land, 390 s. Ten minutes rounds that up; the reaper
 * confirms a deleted recording's storage gone only from a clear begun after
 * it. */
export const RECORDING_SETTLE_SECONDS = 600;
/** Open recordings an account may hold of each kind: waiting for uploads
 * (each may hold two resumable sessions) and paused over quota (each keeps
 * up to two 4-hour tracks, about 0.97 GB, so 20 are about 19 GB for up to
 * PAUSED_AUDIO_DAYS, which a paid or early-access month's hours cover).
 * Bounds storage one account can claim. */
export const MAX_PENDING_RECORDINGS = 20;
/** Recordings paused over quota a trial account (or one with no period at
 * all, its trial or subscription ended) may hold. Its allowance is
 * one hour for the trial's life, so a paused call waits for room only a
 * subscription brings; 2 bound its stored audio at about 1.9 GB for the 60
 * days, about 9 cents at Standard storage's list price (about $0.023 a
 * GB-month in us-east4, not checked live) instead of about 90 for 20. */
export const MAX_TRIAL_PAUSED_RECORDINGS = 2;
/** An upload left unfinished this long is abandoned; its sessions and
 * staging objects are cleared by the reaper. */
export const STALE_UPLOAD_HOURS = 24;
/** Readable statuses: the transcript is stored and may be shown. */
export const READABLE: readonly RecordingStatus[] = [
  "transcript_ready",
  "summarizing",
  "ready",
  "summary_failed",
];

const RECORDING_COLUMN_NAMES =
  "id,user_id,sync_seq,title,title_source,capture_mode,space,audio_retention,status,stage_version,lease_id,lease_expires_at,attempts,next_attempt_at,person_retries,resummarize_requests,audio_tracks,upload_sessions,duration_ms,recorded_at,error_code,deleted_at,finalized_at,storage_cleared_at,updated_at";
const RECORDING_COLUMNS = sql.raw(RECORDING_COLUMN_NAMES);
/** The same columns of voice_recordings aliased r, beside a join. */
const R_COLUMNS = sql.raw(
  RECORDING_COLUMN_NAMES.split(",")
    .map((c) => `r.${c}`)
    .join(","),
);
const asRecording = (row: Record<string, unknown>): RecordingRow => ({
  ...(row as unknown as RecordingRow),
  sync_seq: Number(row.sync_seq),
  stage_version: Number(row.stage_version),
  lease_expires_at: row.lease_expires_at
    ? new Date(row.lease_expires_at as string)
    : null,
  attempts: Number(row.attempts),
  next_attempt_at: new Date(row.next_attempt_at as string),
  person_retries: Number(row.person_retries),
  resummarize_requests: Number(row.resummarize_requests),
  duration_ms: row.duration_ms === null ? null : Number(row.duration_ms),
  recorded_at: new Date(row.recorded_at as string),
  updated_at: new Date(row.updated_at as string),
  deleted_at: row.deleted_at ? new Date(row.deleted_at as string) : null,
  finalized_at: row.finalized_at ? new Date(row.finalized_at as string) : null,
  storage_cleared_at: row.storage_cleared_at
    ? new Date(row.storage_cleared_at as string)
    : null,
});
/** The open upload sessions a row still tracks. */
export const sessionUris = (sessions: UploadSession[] | null) =>
  (sessions ?? []).flatMap((s) => (s.session_uri ? [s.session_uri] : []));
/** Whether a retried create declares the same tracks as the first. */
const sameTracks = (a: UploadSession[] | null, b: UploadSession[]) => {
  const key = (t: UploadSession[]) =>
    JSON.stringify(
      [...t]
        .sort((x, y) => (x.role < y.role ? -1 : 1))
        .map((x) => [x.role, x.bytes, x.crc32c ?? null]),
    );
  return a !== null && key(a) === key(b);
};
/** What a tombstone keeps: its id, sync sequence and what storage it still
 * owes (upload_sessions, audio_tracks) until storage_cleared_at is set. */
const TOMBSTONE = sql`deleted_at=now(),storage_cleared_at=NULL,title=NULL,title_source=NULL,space=NULL,lease_id=NULL,lease_expires_at=NULL,stage_version=stage_version+1`;

/** Paused recordings the account may hold under its allowance now: the
 * trial's cap unless it has a paid or early-access period, so a trial that
 * ended (no period) cannot pause the uploads it opened past it. */
const pausedCap = (quota: Quota) =>
  quota.period_key === null || quota.period_key === "trial"
    ? MAX_TRIAL_PAUSED_RECORDINGS
    : MAX_PENDING_RECORDINGS;
const tooManyPending = () =>
  new StoreError(
    "too_many_pending",
    "Too many recordings are waiting. Finish or cancel some first.",
    429,
  );

export const notFound = () =>
  new StoreError("not_found", "No such recording.", 404);
const recordingExists = () =>
  new StoreError(
    "recording_exists",
    "This recording was already uploaded.",
    409,
  );
const conflict = (code: string, message: string) =>
  new StoreError(code, message, 409);
const retryLimit = () =>
  new StoreError(
    "retry_limit",
    "This recording has been retried as many times as allowed.",
    429,
  );
/** The stage a recording in progress is in, if any. */
export const stageOf = (status: RecordingStatus) =>
  status === "transcribing"
    ? ("transcribe" as const)
    : status === "transcript_ready" || status === "summarizing"
      ? ("summarize" as const)
      : undefined;
const audioGone = () =>
  conflict(
    "audio_gone",
    "This recording's audio is no longer stored, so it cannot be retried.",
  );

/** The refusal of a paid request from an account with no allowance: a test
 * account without voice, or no plan that gives voice seconds. */
const noAllowance = (
  testAccount: boolean,
  account: { voice_test_enabled: boolean },
) =>
  testAccount && !account.voice_test_enabled
    ? new StoreError(
        "voice_disabled",
        "Voice is not available on this account.",
        403,
      )
    : new StoreError(
        "subscription_required",
        "Subscribe to Milton to transcribe recordings.",
        402,
      );

type AccountRow = {
  last_sync_seq: number;
  default_audio_retention: AudioRetention;
  mcp_transcripts_enabled: boolean;
  voice_test_enabled: boolean;
  deleting: boolean;
};
type Locked = { testAccount: boolean; account: AccountRow };

/** Whether the account `u` (a users row) has a deletion confirmed: its
 * lifecycle operation past pending, which the person's own request makes.
 * Voice stops there, not at the pre-erase's deleting mark, which
 * milton-finish makes 10 to 25 minutes later. The voice login reads
 * lifecycle's kind, user_id and progress (owner file 019). */
const DELETION_CONFIRMED = deletionBegun(sql`u.id`);
/** Whether the account `u`, with its voice_accounts row `a` if any, may use
 * voice: active, not marked deleting and no deletion confirmed. Every voice
 * gate that reads tests it; lockVoiceAccount, the writers' gate, tests the
 * same three in its own statements (it must read the deletion after its
 * lock), so a term added here is added there. */
const OPEN = sql`(u.status='active' AND NOT coalesce(a.deleting,false) AND NOT ${DELETION_CONFIRMED})`;

/** The lock every voice writer takes first: the active account's users row,
 * then its voice_accounts row (made on first use). Refuses a closed account
 * or one whose deletion has begun. The deletion is read by the statements
 * after the users lock (the insert, so a confirmed deletion makes no row, and
 * the select), not the one taking it: under READ COMMITTED a statement's
 * subqueries read its snapshot, taken before a lock it waited for, so a
 * writer queued behind the request confirming the deletion (it holds the
 * users row while it writes the lifecycle row) would miss it. A pending row
 * from before 2026-12-09, confirmed without the users lock
 * (auth-lifecycle.ts), can still pass; the pre-erase covers it. */
export async function lockVoiceAccount(
  tx: StoreSession,
  userId: string,
): Promise<Locked> {
  const user = (
    await tx.query<{ active: boolean; test_account: boolean }>(
      sql`SELECT u.status='active' AS active,test_account FROM users u WHERE id=${userId} FOR NO KEY UPDATE OF u`,
    )
  )[0];
  if (!user?.active) throw accountUnavailable();
  await tx.query(
    sql`INSERT INTO voice_accounts(user_id) SELECT ${userId}::text WHERE NOT ${deletionBegun(userId)} ON CONFLICT DO NOTHING`,
  );
  const account = (
    await tx.query<AccountRow & { confirmed: boolean }>(
      sql`SELECT last_sync_seq,default_audio_retention,mcp_transcripts_enabled,voice_test_enabled,deleting,${deletionBegun(userId)} AS confirmed FROM voice_accounts WHERE user_id=${userId} FOR UPDATE`,
    )
  )[0];
  if (!account || account.deleting || account.confirmed)
    throw accountUnavailable();
  const { confirmed: _, ...row } = account;
  return { testAccount: user.test_account, account: row };
}

/** The next sync sequence; the caller holds the voice_accounts lock. */
async function nextSyncSeq(tx: StoreSession, userId: string) {
  const row = (
    await tx.query<{ seq: string | number }>(
      sql`UPDATE voice_accounts SET last_sync_seq=last_sync_seq+1,updated_at=now() WHERE user_id=${userId} RETURNING last_sync_seq AS seq`,
    )
  )[0];
  if (!row) throw accountUnavailable();
  return Number(row.seq);
}

/** Sets a recording's status. status_changed_at (0020) moves only when the
 * status does, so it is when the recording entered its current status: the
 * clock of the 7-day failed rule (FAILED_AUDIO_DAYS) and the 60-day paused
 * rule (PAUSED_AUDIO_DAYS). Nothing else sets it; a rename, a re-finalize of
 * a paused recording or a lease leaves it. */
function setStatus(status: RecordingStatus) {
  return sql`status=${status},status_changed_at=CASE WHEN status=${status} THEN status_changed_at ELSE now() END`;
}

/** Changes a recording and gives it the next sync sequence, so a sync shows
 * the change. The caller holds the account lock. */
async function touch(tx: StoreSession, userId: string, id: string, set: SQL) {
  const seq = await nextSyncSeq(tx, userId);
  await tx.query(
    sql`UPDATE voice_recordings SET ${set},sync_seq=${seq},updated_at=now() WHERE user_id=${userId} AND id=${id}`,
  );
  return seq;
}

/** The account's allowance now and what it has used and holds against it. */
export async function readQuota(
  db: StoreSession,
  userId: string,
  testAccount: boolean,
  voiceTestEnabled: boolean,
): Promise<Quota> {
  const row = (
    await db.query<{
      trials_enabled: boolean;
      has_row: boolean;
      status: string | null;
      period_start: Date | string | null;
      now: Date | string;
    }>(sql`SELECT c.trials_enabled, t.user_id IS NOT NULL AS has_row,
      t.subscription_status AS status, t.current_period_start AS period_start,
      clock_timestamp() AS now
      FROM store_config c LEFT JOIN trial_accounts t ON t.user_id=${userId}
      WHERE c.singleton=1`)
  )[0];
  if (!row)
    throw new StoreError("configuration", "Voice is unavailable right now.");
  const allowance = voiceAllowance({
    subscriptionStatus: row.status,
    currentPeriodStart: row.period_start ? new Date(row.period_start) : null,
    trialsEnabled: row.trials_enabled,
    hasTrialRow: row.has_row,
    testAccount,
    voiceTestEnabled,
    now: new Date(row.now),
  });
  if (!allowance.periodKey)
    return {
      allowed_seconds: 0,
      used_seconds: 0,
      reserved_seconds: 0,
      remaining_seconds: 0,
      period_key: null,
    };
  const usage = (
    await db.query<{ used: number | string; held: number | string }>(sql`SELECT
      coalesce((SELECT billed_seconds FROM voice_usage_periods WHERE user_id=${userId} AND period_key=${allowance.periodKey}),0) AS used,
      coalesce((SELECT sum(reserved_seconds) FROM voice_usage_reservations WHERE user_id=${userId} AND period_key=${allowance.periodKey} AND settled_at IS NULL),0) AS held`)
  )[0]!;
  const used = Number(usage.used);
  const held = Number(usage.held);
  return {
    allowed_seconds: allowance.seconds,
    used_seconds: used,
    reserved_seconds: held,
    remaining_seconds: Math.max(0, allowance.seconds - used - held),
    period_key: allowance.periodKey,
  };
}

/** Whether no transcription may start now: the account has no allowance, or
 * the provider audio (retries and deleted recordings included) of the period
 * a try is charged to has reached the fair-use cap of today's allowance. At
 * finalize and the person's Retry that is the current period, where they
 * reserve; before every transcription try it is the recording's
 * reservation's period, so retries never run past it. */
async function atFairUseCap(
  tx: StoreSession,
  userId: string,
  quota: Quota,
  periodKey = quota.period_key,
) {
  if (!quota.period_key || !periodKey) return true;
  const spent = Number(
    (
      await tx.query<{ s: number | string }>(
        sql`SELECT coalesce((SELECT gemini_seconds FROM voice_usage_periods WHERE user_id=${userId} AND period_key=${periodKey}),0) AS s`,
      )
    )[0]?.s ?? 0,
  );
  return spent >= fairUseGeminiSeconds(quota.allowed_seconds);
}

/** Rebuilds a recording's search chunks from its speakers' current names,
 * its segments and its current summary, in the caller's transaction. */
export async function rebuildChunks(
  tx: StoreSession,
  userId: string,
  recordingId: string,
) {
  await writeChunks(
    tx,
    userId,
    recordingId,
    await recordingContent(tx, userId, recordingId),
  );
}

/** Replaces a recording's search chunks with those built from this content,
 * in the caller's transaction. */
async function writeChunks(
  tx: StoreSession,
  userId: string,
  recordingId: string,
  {
    speakers,
    segments,
    summary,
  }: {
    speakers: Pick<SpeakerRow, "id" | "raw_label" | "display_name" | "role">[];
    segments: Pick<SegmentRow, "speaker_id" | "start_ms" | "end_ms" | "text">[];
    summary: Pick<SummaryRow, "markdown"> | undefined;
  },
) {
  await tx.query(
    sql`DELETE FROM voice_chunks WHERE user_id=${userId} AND recording_id=${recordingId}`,
  );
  const chunks = buildSearchChunks({
    speakers: speakers.map((s) => ({ id: s.id, name: speakerName(s) })),
    segments: segments.map((s) => ({
      speakerId: s.speaker_id,
      startMs: s.start_ms,
      endMs: s.end_ms,
      text: s.text,
    })),
    summaryMarkdown: summary?.markdown ?? null,
  });
  if (!chunks.length) return;
  await tx.query(sql`INSERT INTO voice_chunks(user_id,recording_id,chunk_index,kind,start_ms,end_ms,speaker_names,content)
    SELECT ${userId},${recordingId}::uuid,x.chunk_index,x.kind,x.start_ms,x.end_ms,x.speaker_names,x.content
    FROM jsonb_to_recordset(${JSON.stringify(
      chunks.map((c) => ({
        chunk_index: c.chunkIndex,
        kind: c.kind,
        start_ms: c.startMs,
        end_ms: c.endMs,
        speaker_names: c.speakerNames,
        content: c.content,
      })),
    )}::jsonb) AS x(chunk_index int,kind text,start_ms int,end_ms int,speaker_names text[],content text)`);
}

export type SpeakerRow = {
  id: string;
  raw_label: string;
  display_name: string | null;
  suggested_name: string | null;
  suggestion_evidence: string | null;
  role: SpeakerRole;
};
export type SegmentRow = {
  speaker_id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
};
export type SummaryRow = {
  version: number;
  markdown: string;
  tldr: string | null;
};

export type RecordingContent = {
  speakers: SpeakerRow[];
  segments: SegmentRow[];
  summary: SummaryRow | undefined;
};

/** Several recordings' speakers and segments in order, in two queries
 * whatever their number. */
async function recordingTranscripts(
  db: StoreSession,
  userId: string,
  recordingIds: string[],
) {
  const out = new Map<string, Omit<RecordingContent, "summary">>(
    recordingIds.map((id) => [id, { speakers: [], segments: [] }]),
  );
  if (!recordingIds.length) return out;
  const ids = sql`ANY(${sql.param(recordingIds)}::uuid[])`;
  const [speakers, segments] = [
    await db.query<SpeakerRow & { recording_id: string }>(
      sql`SELECT recording_id,id,raw_label,display_name,suggested_name,suggestion_evidence,role FROM voice_speakers WHERE user_id=${userId} AND recording_id=${ids} ORDER BY recording_id,raw_label`,
    ),
    await db.query<SegmentRow & { recording_id: string }>(
      // Mic echoes of the system track: publish stores none now, but rows
      // stored before stay until a later clean-up (TODO.md #50).
      sql`SELECT recording_id,speaker_id,seq,start_ms,end_ms,text FROM voice_segments WHERE user_id=${userId} AND recording_id=${ids} AND NOT bleed_suppressed ORDER BY recording_id,seq`,
    ),
  ];
  for (const { recording_id, ...row } of speakers)
    out.get(recording_id)?.speakers.push(row);
  for (const { recording_id, ...row } of segments)
    out.get(recording_id)?.segments.push(row);
  return out;
}

/** Several recordings' speakers, segments in order and current summaries,
 * in three queries whatever their number. */
export async function recordingContents(
  db: StoreSession,
  userId: string,
  recordingIds: string[],
) {
  const out = new Map<string, RecordingContent>(
    [...(await recordingTranscripts(db, userId, recordingIds))].map(
      ([id, transcript]) => [id, { ...transcript, summary: undefined }],
    ),
  );
  if (!recordingIds.length) return out;
  const ids = sql`ANY(${sql.param(recordingIds)}::uuid[])`;
  const summaries = await db.query<SummaryRow & { recording_id: string }>(
    // The newest version: a publish leaves one row, but a recording last
    // summarized before publishing replaced its rows may hold several.
    sql`SELECT DISTINCT ON (recording_id) recording_id,version,markdown,structured_json->>'tldr' AS tldr FROM voice_summaries WHERE user_id=${userId} AND recording_id=${ids} ORDER BY recording_id,version DESC`,
  );
  for (const { recording_id, ...row } of summaries) {
    const content = out.get(recording_id);
    if (content) content.summary = row;
  }
  return out;
}

/** A recording's speakers, segments in order and current summary. */
export async function recordingContent(
  db: StoreSession,
  userId: string,
  recordingId: string,
) {
  return (await recordingContents(db, userId, [recordingId])).get(recordingId)!;
}

/** The recording's synced Markdown file, from its content. */
export function renderRecordingWith(
  recording: RecordingRow,
  { speakers, segments, summary }: RecordingContent,
) {
  return renderRecordingMarkdown({
    recording: {
      id: recording.id,
      title: recording.title,
      recordedAt: recording.recorded_at,
      durationMs: recording.duration_ms,
      captureMode: recording.capture_mode,
      space: recording.space,
    },
    speakers: speakers.map((s) => ({ id: s.id, name: speakerName(s) })),
    segments: segments.map((s) => ({
      speakerId: s.speaker_id,
      startMs: s.start_ms,
      endMs: s.end_ms,
      text: s.text,
    })),
    summary: summary
      ? { tldr: summary.tldr ?? "", markdown: summary.markdown }
      : null,
  });
}

/** Readable recordings one sync reads the content of at a time. A page is
 * at most 50 (the route's cap), so 10 at a time is 3 queries per 10 rather
 * than per recording, 15 for a full page instead of 150; and a batch holds
 * at most 10 transcripts, a few MB even of 4-hour calls (about 300 KB of
 * Markdown each, by arithmetic, not measured), before the 8 MB byte budget
 * stops the page. */
export const SYNC_CONTENT_BATCH = 10;

export interface NewRecording {
  id: string;
  capture_mode: CaptureMode;
  recorded_at: Date;
  title?: string;
  space?: string;
  audio_retention?: AudioRetention;
  tracks: UploadSession[];
}
export type SyncItem =
  | { id: string; sync_seq: number; deleted: true }
  | {
      id: string;
      sync_seq: number;
      deleted: false;
      status: RecordingStatus;
      title: string | null;
      recorded_at: string;
      duration_ms: number | null;
      markdown?: string;
    };
export type Settings = {
  default_audio_retention: AudioRetention;
  mcp_transcripts_enabled: boolean;
  quota: Quota;
};

/** One account's voice data as its Mac app and other clients change it. */
export function voiceStore(db: StoreDatabase, userId: string) {
  const mine = async (session: StoreSession, id: string, lock = false) => {
    const row = (
      await session.query(
        sql`SELECT ${RECORDING_COLUMNS} FROM voice_recordings WHERE user_id=${userId} AND id=${id}${lock ? sql` FOR UPDATE` : sql``}`,
      )
    )[0];
    return row ? asRecording(row) : undefined;
  };
  const live = async (session: StoreSession, id: string, lock = false) => {
    const row = await mine(session, id, lock);
    if (!row || row.deleted_at) throw notFound();
    return row;
  };
  /** Refuses a failed or paused recording past its retention time
   * (PAST_RETENTION): the reaper may be deleting its audio, so nothing may
   * queue it meanwhile. Each clock is fixed while the recording stays in
   * its status (status_changed_at moves only with the status, finalized_at
   * is set once), so once the reaper may take a recording, no Retry or
   * finalize can admit it. */
  const refuseExpired = async (tx: StoreSession, row: RecordingRow) => {
    const expired = await tx.query(
      sql`SELECT 1 FROM voice_recordings r WHERE r.user_id=${userId} AND r.id=${row.id} AND ${PAST_RETENTION}`,
    );
    if (expired.length) throw audioGone();
  };
  /** Finalize's quota decision, on a recording's verified audio: over the
   * allowance or the fair-use cap it waits in quota_paused, its audio kept;
   * otherwise its seconds are reserved and it is queued for transcription
   * under a new stage version, every automatic count afresh. A failed one
   * (the person's Retry) counts against person_retries whether it starts
   * again or pauses; one that pauses starts its paused time (status_changed_at), as
   * it enters quota_paused; one already paused keeps it. One that would pause past the account's
   * paused cap (pausedCap) is refused instead, changing nothing: an upload
   * is reaped as stale, a failed recording stays failed. The caller holds
   * the account lock. */
  const admit = async (
    tx: StoreSession,
    row: RecordingRow,
    audio: AudioTrack[],
    quota: Quota,
  ) => {
    const id = row.id;
    // A Retry that takes a recording out of failed counts against
    // person_retries whichever status it lands in, queued or paused.
    const retried = row.status === "failed";
    const counted = retried ? sql`,person_retries=person_retries+1` : sql``;
    const durationMs = Math.max(...audio.map((t) => t.duration_ms));
    const seconds = Math.ceil(durationMs / 1000);
    if (
      quota.remaining_seconds < seconds ||
      (await atFairUseCap(tx, userId, quota))
    ) {
      if (row.status !== "quota_paused") {
        const paused = (
          await tx.query<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM voice_recordings WHERE user_id=${userId} AND status='quota_paused' AND deleted_at IS NULL`,
          )
        )[0]!;
        if (Number(paused.n) >= pausedCap(quota)) throw tooManyPending();
      }
      await touch(
        tx,
        userId,
        id,
        sql`${setStatus("quota_paused")},audio_tracks=${JSON.stringify(audio)}::jsonb,upload_sessions=NULL,duration_ms=${durationMs},error_code=NULL,finalized_at=coalesce(finalized_at,now())${counted}`,
      );
      return {
        status: "quota_paused" as const,
        stage_version: row.stage_version,
        remaining_seconds: quota.remaining_seconds,
        queued: false,
      };
    }
    // A failure settled its reservation at 0; a Retry reserves again, in
    // the current period. An open reservation is never replaced.
    await tx.query(sql`INSERT INTO voice_usage_reservations(recording_id,user_id,period_key,reserved_seconds)
      VALUES(${id},${userId},${quota.period_key},${seconds})
      ON CONFLICT (recording_id) DO UPDATE SET period_key=EXCLUDED.period_key,reserved_seconds=EXCLUDED.reserved_seconds,settled_at=NULL
      WHERE voice_usage_reservations.settled_at IS NOT NULL`);
    const stage = row.stage_version + 1;
    await touch(
      tx,
      userId,
      id,
      sql`${setStatus("transcribing")},stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,audio_tracks=${JSON.stringify(audio)}::jsonb,upload_sessions=NULL,duration_ms=${durationMs},error_code=NULL,finalized_at=coalesce(finalized_at,now()),attempts=0,next_attempt_at=now()${counted}`,
    );
    return {
      status: "transcribing" as const,
      stage_version: stage,
      remaining_seconds: quota.remaining_seconds - seconds,
      queued: true,
    };
  };
  const store = {
    recording: (id: string) => mine(db, id),

    /** Creates a recording waiting for its uploads, or returns the one this
     * account already made under the id while it still waits (a retry). */
    async createRecording(input: NewRecording) {
      return db.transaction(async (tx) => {
        const { account, testAccount } = await lockVoiceAccount(tx, userId);
        const quota = await readQuota(
          tx,
          userId,
          testAccount,
          account.voice_test_enabled,
        );
        const existing = await mine(tx, input.id, true);
        if (existing) {
          // A retry only when it declares what the first create did.
          if (
            existing.status !== "uploading" ||
            existing.deleted_at ||
            existing.capture_mode !== input.capture_mode ||
            !sameTracks(existing.upload_sessions, input.tracks)
          )
            throw recordingExists();
          return { recording: existing, created: false, quota };
        }
        if (quota.allowed_seconds === 0)
          throw noAllowance(testAccount, account);
        const pending = (
          await tx.query<{ uploading: number; paused: number }>(
            sql`SELECT count(*) FILTER (WHERE status='uploading')::int AS uploading,count(*) FILTER (WHERE status='quota_paused')::int AS paused
              FROM voice_recordings WHERE user_id=${userId} AND deleted_at IS NULL AND status IN ('uploading','quota_paused')`,
          )
        )[0]!;
        if (
          Number(pending.uploading) >= MAX_PENDING_RECORDINGS ||
          Number(pending.paused) >= pausedCap(quota)
        )
          throw tooManyPending();
        const seq = await nextSyncSeq(tx, userId);
        const inserted =
          await tx.query(sql`INSERT INTO voice_recordings(id,user_id,sync_seq,title,title_source,capture_mode,space,audio_retention,status,recorded_at,upload_sessions)
          VALUES(${input.id},${userId},${seq},${input.title ?? null},${input.title ? "user" : null},${input.capture_mode},${input.space ?? null},
            ${input.audio_retention ?? account.default_audio_retention},'uploading',${input.recorded_at.toISOString()},
            ${JSON.stringify(input.tracks)}::jsonb)
          ON CONFLICT (id) DO NOTHING RETURNING id`);
        // Another account holds this id: the same answer as a used one.
        if (!inserted.length) throw recordingExists();
        return {
          recording: (await mine(tx, input.id))!,
          created: true,
          quota,
        };
      });
    },

    /** Records the upload sessions made for a waiting recording. The first
     * request to record them wins: a concurrent retry gets those back with
     * won false, and must end its own. Refused (so the caller ends what it
     * made) when the recording is gone or no longer waiting. */
    async saveUploadSessions(
      id: string,
      sessions: UploadSession[],
    ): Promise<{ sessions: UploadSession[]; won: boolean }> {
      return db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const row = await mine(tx, id, true);
        if (!row || row.deleted_at) throw notFound();
        if (row.status !== "uploading") throw recordingExists();
        const existing = row.upload_sessions;
        if (existing?.length && existing.every((s) => s.session_uri))
          return { sessions: existing, won: false };
        await tx.query(
          sql`UPDATE voice_recordings SET upload_sessions=${JSON.stringify(sessions)}::jsonb,updated_at=now() WHERE user_id=${userId} AND id=${id}`,
        );
        return { sessions, won: true };
      });
    },

    /** The recording finalize may work on: live, on an active account that
     * is not being deleted. Checked before any storage call. */
    async finalizable(id: string) {
      const row = (
        await db.query(
          sql`SELECT ${R_COLUMNS},${OPEN} AS open
            FROM users u LEFT JOIN voice_accounts a ON a.user_id=u.id JOIN voice_recordings r ON r.user_id=u.id
            WHERE r.user_id=${userId} AND r.id=${id}`,
        )
      )[0];
      if (!row || row.deleted_at) throw notFound();
      if (row.open !== true) throw accountUnavailable();
      return asRecording(row);
    },

    /** Finalizes verified tracks: over quota the recording waits in
     * quota_paused, its audio kept; otherwise its seconds are reserved and
     * it is queued for transcription. A recording already past this point
     * answers its status, so a retry changes nothing. */
    async finalize(id: string, tracks: AudioTrack[] | null) {
      return db.transaction(async (tx) => {
        const { account, testAccount } = await lockVoiceAccount(tx, userId);
        const row = await live(tx, id, true);
        const quota = await readQuota(
          tx,
          userId,
          testAccount,
          account.voice_test_enabled,
        );
        if (row.status !== "uploading" && row.status !== "quota_paused")
          return {
            status: row.status,
            stage_version: row.stage_version,
            remaining_seconds: quota.remaining_seconds,
            queued: false,
          };
        await refuseExpired(tx, row);
        const audio = tracks ?? row.audio_tracks;
        if (!audio?.length)
          throw row.status === "quota_paused"
            ? audioGone()
            : conflict("upload_incomplete", "The upload is not complete.");
        return admit(tx, row, audio, quota);
      });
    },

    /** The person's Retry (POST …/retry). A failed recording whose audio is
     * still stored is admitted again as at finalize, its schedule afresh: a
     * failure gave its reserved seconds back, so the quota is decided again
     * and it may wait in quota_paused. That counts against
     * MAX_PERSON_RETRIES, whether it is queued or paused. A recording in a
     * stage (running, due or waiting for its next scheduled try) answers its
     * status and changes nothing: its schedule runs on its own, and the Mac
     * app offers Retry only on a failed recording. A paused one has its quota
     * checked again, as a repeated finalize would. */
    async retry(id: string): Promise<{
      status: RecordingStatus;
      stage_version: number;
      queued: boolean;
    }> {
      return db.transaction(async (tx) => {
        const { account, testAccount } = await lockVoiceAccount(tx, userId);
        const row = await live(tx, id, true);
        if (stageOf(row.status))
          return {
            status: row.status,
            stage_version: row.stage_version,
            queued: false,
          };
        if (row.status !== "failed" && row.status !== "quota_paused")
          throw conflict(
            "not_retryable",
            "Only a failed or paused recording can be retried.",
          );
        if (!row.audio_tracks?.length) throw audioGone();
        await refuseExpired(tx, row);
        if (row.status === "failed" && row.person_retries >= MAX_PERSON_RETRIES)
          throw retryLimit();
        const quota = await readQuota(
          tx,
          userId,
          testAccount,
          account.voice_test_enabled,
        );
        return admit(tx, row, row.audio_tracks, quota);
      });
    },

    /** Tombstones a recording and removes its words, keeping only what a
     * sync needs to delete it too and the storage it still owes (its upload
     * sessions and tracks), until the reaper confirms it cleared
     * (pendingClears). Returns the recording as it was; undefined when it was already
     * gone. With `uploading`, only a recording not yet transcribed (a
     * cancel). */
    async remove(id: string, { uploading = false } = {}) {
      return db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const row = await mine(tx, id, true);
        if (!row) throw notFound();
        if (row.deleted_at) return undefined;
        if (
          uploading &&
          row.status !== "uploading" &&
          row.status !== "quota_paused"
        )
          throw conflict(
            "already_finalized",
            "This recording is already being transcribed; delete it instead.",
          );
        for (const table of [
          sql`voice_chunks`,
          sql`voice_summaries`,
          sql`voice_segments`,
          sql`voice_speakers`,
        ])
          await tx.query(
            sql`DELETE FROM ${table} WHERE user_id=${userId} AND recording_id=${id}`,
          );
        // Seconds not yet transcribed go back to the period.
        await tx.query(
          sql`UPDATE voice_usage_reservations SET reserved_seconds=0,settled_at=now() WHERE recording_id=${id} AND user_id=${userId} AND settled_at IS NULL`,
        );
        await touch(tx, userId, id, TOMBSTONE);
        return row;
      });
    },

    /** Names a speaker, re-indexes the recording's search chunks with the
     * new name in the same transaction, and shows the change to sync. */
    async renameSpeaker(
      id: string,
      speakerId: string,
      change: { display_name: string | null },
    ) {
      return db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const row = await live(tx, id, true);
        if (!READABLE.includes(row.status)) throw notFound();
        const updated = await tx.query(
          sql`UPDATE voice_speakers SET display_name=${change.display_name} WHERE user_id=${userId} AND recording_id=${id} AND id=${speakerId} RETURNING id`,
        );
        if (!updated.length)
          throw new StoreError("not_found", "No such speaker.", 404);
        await rebuildChunks(tx, userId, id);
        return { sync_seq: await touch(tx, userId, id, sql`status=status`) };
      });
    },

    /** Queues another summary at the person's request, within
     * MAX_RESUMMARIZE_REQUESTS per recording; its automatic tries start
     * afresh. A summary is a paid model call, so an account with no
     * allowance is refused as create refuses it. */
    async resummarize(id: string) {
      return db.transaction(async (tx) => {
        const { account, testAccount } = await lockVoiceAccount(tx, userId);
        const row = await live(tx, id, true);
        const quota = await readQuota(
          tx,
          userId,
          testAccount,
          account.voice_test_enabled,
        );
        if (quota.allowed_seconds === 0)
          throw noAllowance(testAccount, account);
        if (row.status !== "ready" && row.status !== "summary_failed")
          throw conflict(
            "not_ready",
            "This recording is still being transcribed or summarized.",
          );
        if (row.resummarize_requests >= MAX_RESUMMARIZE_REQUESTS)
          throw new StoreError(
            "summarize_limit",
            "This recording has been summarized as many times as allowed.",
            429,
          );
        const stage = row.stage_version + 1;
        await touch(
          tx,
          userId,
          id,
          sql`${setStatus("summarizing")},stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,error_code=NULL,resummarize_requests=resummarize_requests+1,attempts=0,next_attempt_at=now()`,
        );
        return { stage_version: stage };
      });
    },

    /** Checks that the account is active and not being deleted. Only the
     * person's own Mac app reads here, so the switch for AIs (which MCP's
     * transcript tools enforce) does not apply. */
    async assertReadable(session: StoreSession = db) {
      const row = (
        await session.query<{ active: boolean }>(
          sql`SELECT ${OPEN} AS active
            FROM users u LEFT JOIN voice_accounts a ON a.user_id=u.id WHERE u.id=${userId}`,
        )
      )[0];
      if (!row?.active) throw accountUnavailable();
    },

    /** Changes since `afterSeq`, oldest first: each recording as it is now
     * (with its Markdown once its transcript is readable) or its tombstone.
     * The page's rows and their content are read in one read-only
     * REPEATABLE READ transaction, so one snapshot: a recording deleted
     * between the two reads is served whole, and its tombstone comes on a
     * later page, never served ready with the empty transcript its
     * deletion leaves (which the Mac app would write as a file). */
    async sync(
      afterSeq: number,
      limit: number,
      { maxBytes = 8 * 1024 * 1024 }: { maxBytes?: number } = {},
    ) {
      return readSnapshot(db, async (tx) => {
        await store.assertReadable(tx);
        const rows = (
          await tx.query(
            sql`SELECT ${RECORDING_COLUMNS} FROM voice_recordings WHERE user_id=${userId} AND sync_seq>${afterSeq} ORDER BY sync_seq LIMIT ${limit + 1}`,
          )
        ).map(asRecording);
        const items: SyncItem[] = [];
        let bytes = 0;
        let contents = new Map<string, RecordingContent>();
        const page = rows.slice(0, limit);
        for (const [i, row] of page.entries()) {
          // The next readable recordings' content, read together.
          if (
            !row.deleted_at &&
            READABLE.includes(row.status) &&
            !contents.has(row.id)
          )
            contents = await recordingContents(
              tx,
              userId,
              page
                .slice(i)
                .filter((r) => !r.deleted_at && READABLE.includes(r.status))
                .slice(0, SYNC_CONTENT_BATCH)
                .map((r) => r.id),
            );
          const item: SyncItem = row.deleted_at
            ? { id: row.id, sync_seq: row.sync_seq, deleted: true }
            : {
                id: row.id,
                sync_seq: row.sync_seq,
                deleted: false,
                status: row.status,
                title: row.title,
                recorded_at: row.recorded_at.toISOString(),
                duration_ms: row.duration_ms,
                ...(READABLE.includes(row.status)
                  ? {
                      markdown: renderRecordingWith(row, contents.get(row.id)!),
                    }
                  : {}),
              };
          const size = Buffer.byteLength(JSON.stringify(item));
          if (items.length && bytes + size > maxBytes) break;
          items.push(item);
          bytes += size;
        }
        const last = items.at(-1);
        return {
          items,
          next_seq: last ? last.sync_seq : afterSeq,
          has_more: items.length < rows.length,
        };
      });
    },

    /** One recording with its speakers, current summary and segments, read
     * in one snapshot as sync reads: a deletion or a new summary between
     * the reads never serves a `ready` recording with no segments or
     * another version's summary. */
    async detail(id: string) {
      const { row, content } = await readSnapshot(db, async (tx) => {
        await store.assertReadable(tx);
        return {
          row: await live(tx, id),
          content: await recordingContent(tx, userId, id),
        };
      });
      return {
        id: row.id,
        sync_seq: row.sync_seq,
        status: row.status,
        title: row.title,
        title_source: row.title_source,
        capture_mode: row.capture_mode,
        space: row.space,
        audio_retention: row.audio_retention,
        recorded_at: row.recorded_at.toISOString(),
        duration_ms: row.duration_ms,
        error_code: row.error_code,
        speakers: content.speakers.map((s) => ({
          id: s.id,
          name: speakerName(s),
          display_name: s.display_name,
          raw_label: s.raw_label,
          role: s.role,
          suggested_name: s.suggested_name,
          suggestion_evidence: s.suggestion_evidence,
        })),
        summary: content.summary
          ? {
              version: content.summary.version,
              tldr: content.summary.tldr,
              // Stored as the model wrote it, so search finds its words;
              // made inert here, as the synced file makes it (a summary
              // stored inert before then passes through unchanged).
              markdown: inertMarkdown(content.summary.markdown),
            }
          : null,
        // Bounded by the 4-hour recording cap (MAX_RECORDING_MS): even a
        // turn every 2 s is 7,200 segments, about 1 to 2 MB, by arithmetic.
        segments: content.segments.map((s) => ({
          seq: s.seq,
          speaker_id: s.speaker_id,
          start_ms: s.start_ms,
          end_ms: s.end_ms,
          text: s.text,
        })),
      };
    },

    /** The account's settings and quota, read in one snapshot as a sync page
     * is: an account erased between the two reads is refused, not answered
     * with the allowance of an account that has no billing row. */
    async settings(): Promise<Settings> {
      return readSnapshot(db, async (tx) => {
        const row = (
          await tx.query<{
            test: boolean;
            default_audio_retention: AudioRetention | null;
            mcp_transcripts_enabled: boolean | null;
            voice_test_enabled: boolean | null;
          }>(sql`SELECT u.test_account AS test,a.default_audio_retention,a.mcp_transcripts_enabled,a.voice_test_enabled
          FROM users u LEFT JOIN voice_accounts a ON a.user_id=u.id
          WHERE u.id=${userId} AND ${OPEN}`)
        )[0];
        if (!row) throw accountUnavailable();
        return {
          default_audio_retention: row.default_audio_retention ?? "keep",
          mcp_transcripts_enabled: row.mcp_transcripts_enabled ?? true,
          quota: await readQuota(
            tx,
            userId,
            row.test,
            row.voice_test_enabled ?? false,
          ),
        };
      });
    },

    async updateSettings(change: {
      default_audio_retention?: AudioRetention;
      mcp_transcripts_enabled?: boolean;
    }) {
      await db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const sets: SQL[] = [sql`updated_at=now()`];
        if (change.default_audio_retention !== undefined)
          sets.push(
            sql`default_audio_retention=${change.default_audio_retention}`,
          );
        if (change.mcp_transcripts_enabled !== undefined)
          sets.push(
            sql`mcp_transcripts_enabled=${change.mcp_transcripts_enabled}`,
          );
        await tx.query(
          sql`UPDATE voice_accounts SET ${sql.join(sets, sql`,`)} WHERE user_id=${userId}`,
        );
      });
      return store.settings();
    },
  };
  return store;
}

/** A stage the worker holds: the recording as leased and the fence that
 * every write of the stage's result must still match. */
export interface Lease {
  userId: string;
  recordingId: string;
  leaseId: string;
  stageVersion: number;
  recording: RecordingRow;
}

/** What a stage task carries (tasks.ts). */
export interface StageTaskRef {
  user_id: string;
  recording_id: string;
  stage_version: number;
}
/** A stage's next try, recorded and to be enqueued for `at` (Cloud Tasks'
 * scheduleTime; omitted when due now), under its round's name when the
 * reaper enqueues it again (REAP_ROUND_SECONDS). */
export interface NextTry {
  stage: "transcribe" | "summarize";
  task: StageTaskRef;
  at?: Date;
  round?: number;
  waitSeconds: number;
}

/** A transcript ready to store. Speakers are keyed by `key`, which segments
 * name. */
export interface TranscriptResult {
  speakers: { key: string; raw_label: string; role: SpeakerRole }[];
  segments: {
    speaker: string;
    start_ms: number;
    end_ms: number;
    text: string;
    bleed_suppressed: boolean;
  }[];
  /** The longest track's provider-counted seconds of the audio its windows
   * own (the overlap shared at each cut counted once); recorded seconds
   * settle on it, at most what was reserved. */
  billed_seconds: number;
}

/** The worker's view: any account, one recording at a time, always fenced by
 * the stage's lease and version. */
export function voiceWorkerStore(db: StoreDatabase) {
  /** Locks as a writer does but answers instead of refusing: false when the
   * account is closed, gone or being deleted. */
  const lockIfLive = async (tx: StoreSession, userId: string) => {
    try {
      return await lockVoiceAccount(tx, userId);
    } catch (error) {
      if (error instanceof StoreError && error.code === "account_unavailable")
        return false;
      throw error;
    }
  };
  /** The leased recording, still on this lease and version and not deleted. */
  const fenced = async (tx: StoreSession, lease: Lease) => {
    const row = (
      await tx.query(
        sql`SELECT ${RECORDING_COLUMNS} FROM voice_recordings WHERE user_id=${lease.userId} AND id=${lease.recordingId} AND lease_id=${lease.leaseId} AND stage_version=${lease.stageVersion} AND deleted_at IS NULL FOR UPDATE`,
      )
    )[0];
    return row ? asRecording(row) : undefined;
  };
  return {
    /** Takes the stage's lease. Answers why not when the task is stale (its
     * version moved on), the recording or account is gone or closing, or a
     * try already holds the lease. The fence is the stage version, never a
     * task's name: the reaper may enqueue one try under several names
     * (REAP_ROUND_SECONDS), and only the first delivery takes the lease; a
     * later one finds it taken (leased) or the version moved on (stale). A
     * lease that expired (its worker died) is the reaper's to count as a
     * failed try (stalled) before the next is recorded, so no delivery takes
     * it over. */
    async acquire(
      stage: "transcribe" | "summarize",
      task: StageTaskRef,
    ): Promise<{ lease: Lease } | { skip: string }> {
      return db.transaction(async (tx) => {
        const locked = await lockIfLive(tx, task.user_id);
        if (!locked) return { skip: "account_unavailable" };
        const row = (
          await tx.query(
            sql`SELECT ${RECORDING_COLUMNS},lease_id IS NULL AS free FROM voice_recordings WHERE user_id=${task.user_id} AND id=${task.recording_id} FOR UPDATE`,
          )
        )[0];
        if (!row || row.deleted_at) return { skip: "not_found" };
        const recording = asRecording(row);
        if (recording.stage_version !== task.stage_version)
          return { skip: "stale" };
        const expected: RecordingStatus[] =
          stage === "transcribe"
            ? ["transcribing"]
            : ["transcript_ready", "summarizing"];
        if (!expected.includes(recording.status)) return { skip: "stale" };
        if (row.free !== true) return { skip: "leased" };
        if (stage === "transcribe") {
          // At the fair-use cap (or with no allowance left) no try starts:
          // the recording waits in quota_paused, its audio kept, as finalize
          // and the person's Retry decide, and they admit it again. Its
          // reservation goes back (admitting reserves anew) and its paused
          // time starts now. Not held to the paused cap (pausedCap), on
          // purpose: it was admitted with its seconds reserved, and once a
          // period is at the cap finalize pauses (under the cap) instead of
          // admitting, so what can pause here is at most the seconds a
          // period reserved before reaching it; refusing would leave
          // nothing to do with the audio but fail it.
          const quota = await readQuota(
            tx,
            task.user_id,
            locked.testAccount,
            locked.account.voice_test_enabled,
          );
          // The period this try's provider seconds are charged to: its
          // reservation's (addGeminiSeconds), which may be an earlier one
          // than now's.
          const charged = (
            await tx.query<{ period_key: string }>(
              sql`SELECT period_key FROM voice_usage_reservations WHERE recording_id=${task.recording_id} AND user_id=${task.user_id}`,
            )
          )[0]?.period_key;
          if (await atFairUseCap(tx, task.user_id, quota, charged)) {
            await tx.query(
              sql`UPDATE voice_usage_reservations SET reserved_seconds=0,settled_at=now() WHERE recording_id=${task.recording_id} AND user_id=${task.user_id} AND settled_at IS NULL`,
            );
            await touch(
              tx,
              task.user_id,
              task.recording_id,
              sql`${setStatus("quota_paused")},lease_id=NULL,lease_expires_at=NULL,attempts=0,error_code=NULL`,
            );
            return { skip: "quota_paused" };
          }
        }
        const leaseId = crypto.randomUUID();
        if (stage === "summarize" && recording.status !== "summarizing")
          await touch(
            tx,
            task.user_id,
            task.recording_id,
            setStatus("summarizing"),
          );
        await tx.query(
          sql`UPDATE voice_recordings SET lease_id=${leaseId},lease_expires_at=now()+make_interval(secs=>${LEASE_SECONDS}),updated_at=now() WHERE user_id=${task.user_id} AND id=${task.recording_id}`,
        );
        return {
          lease: {
            userId: task.user_id,
            recordingId: task.recording_id,
            leaseId,
            stageVersion: task.stage_version,
            recording,
          },
        };
      });
    },

    /** Stores a transcript under its lease: speakers, segments and chunks,
     * the reservation settled on the provider's count, the recording
     * transcript_ready with a new stage version for its summary. Null, with
     * nothing written, when the lease no longer holds (deleted, account
     * closing or erased, or a newer stage). */
    async publishTranscript(lease: Lease, result: TranscriptResult) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, lease.userId))) return null;
        const row = await fenced(tx, lease);
        if (!row) return null;
        const ids = new Map(
          result.speakers.map((s) => [s.key, crypto.randomUUID()]),
        );
        await tx.query(
          sql`DELETE FROM voice_speakers WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId}`,
        );
        const speakers = result.speakers.map((s) => ({
          id: ids.get(s.key)!,
          raw_label: s.raw_label,
          role: s.role,
        }));
        if (speakers.length)
          await tx.query(sql`INSERT INTO voice_speakers(id,user_id,recording_id,raw_label,role)
            SELECT x.id,${lease.userId},${lease.recordingId}::uuid,x.raw_label,x.role
            FROM jsonb_to_recordset(${JSON.stringify(speakers)}::jsonb) AS x(id uuid,raw_label text,role text)`);
        // A mic echo of the system track is not stored: every reader would
        // leave it out, as the system track holds the same words.
        const segments = result.segments
          .filter((s) => !s.bleed_suppressed && s.text.trim())
          .map((s, seq) => {
            // The start clamped to the track, then the end to that start:
            // voice_segments_times refuses any other order.
            const start = Math.max(0, Math.round(s.start_ms));
            return {
              speaker_id: ids.get(s.speaker)!,
              seq,
              start_ms: start,
              end_ms: Math.max(start, Math.round(s.end_ms)),
              text: s.text,
            };
          });
        if (segments.length)
          await tx.query(sql`INSERT INTO voice_segments(user_id,recording_id,speaker_id,seq,start_ms,end_ms,text)
            SELECT ${lease.userId},${lease.recordingId}::uuid,x.speaker_id,x.seq,x.start_ms,x.end_ms,x.text
            FROM jsonb_to_recordset(${JSON.stringify(segments)}::jsonb) AS x(speaker_id uuid,seq int,start_ms int,end_ms int,text text)`);
        // The chunks are built from the rows just written, not read back:
        // a new speaker has no name the person gave, and a recording being
        // transcribed has no summary (one is stored only after its
        // transcript, and a transcript is published once).
        await writeChunks(tx, lease.userId, lease.recordingId, {
          speakers: speakers.map((s) => ({ ...s, display_name: null })),
          segments,
          summary: undefined,
        });
        const reservation = (
          await tx.query<{ period_key: string; reserved_seconds: number }>(
            sql`SELECT period_key,reserved_seconds FROM voice_usage_reservations WHERE recording_id=${lease.recordingId} AND user_id=${lease.userId} AND settled_at IS NULL FOR UPDATE`,
          )
        )[0];
        if (reservation) {
          const billed = Math.min(
            Number(reservation.reserved_seconds),
            Math.ceil(result.billed_seconds),
          );
          // Gemini seconds were counted as each call returned
          // (recordProviderUsage); only the recorded seconds settle here.
          await tx.query(
            sql`UPDATE voice_usage_reservations SET reserved_seconds=${billed},settled_at=now() WHERE recording_id=${lease.recordingId} AND user_id=${lease.userId}`,
          );
          await tx.query(sql`INSERT INTO voice_usage_periods(user_id,period_key,billed_seconds)
            VALUES(${lease.userId},${reservation.period_key},${billed})
            ON CONFLICT (user_id,period_key) DO UPDATE SET billed_seconds=voice_usage_periods.billed_seconds+EXCLUDED.billed_seconds`);
        }
        const stage = lease.stageVersion + 1;
        await touch(
          tx,
          lease.userId,
          lease.recordingId,
          sql`${setStatus("transcript_ready")},stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,error_code=NULL,attempts=0,next_attempt_at=now()`,
        );
        return { stage_version: stage, recording: row };
      });
    },

    /** The leased recording's speakers and segments, for its summary, read
     * in one snapshot: a rename or deletion between the reads never pairs
     * segments with another moment's speakers. */
    content: (lease: Lease) =>
      readSnapshot(db, async (tx) =>
        (await recordingTranscripts(tx, lease.userId, [lease.recordingId])).get(
          lease.recordingId,
        )!,
      ),

    /** Stores a summary under its lease as the current one, retitles the
     * recording unless the person titled it, replaces speaker suggestions,
     * re-indexes chunks and marks it ready. False when the lease no longer
     * holds. */
    async publishSummary(
      lease: Lease,
      summary: {
        title: string;
        tldr: string;
        markdown: string;
        speakerSuggestions: {
          speakerId: string;
          name: string;
          evidence: string;
        }[];
      },
      model: string,
    ) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, lease.userId))) return false;
        const row = await fenced(tx, lease);
        if (!row) return false;
        const next = (
          await tx.query<{ v: number }>(
            sql`SELECT coalesce(max(version),0)+1 AS v FROM voice_summaries WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId}`,
          )
        )[0]!;
        // Older versions go with it: nothing reads them, and a summary
        // the person replaced is not kept.
        await tx.query(
          sql`DELETE FROM voice_summaries WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId}`,
        );
        // version still rises, as the API's summary.version does.
        await tx.query(sql`INSERT INTO voice_summaries(user_id,recording_id,version,model,markdown,structured_json)
          VALUES(${lease.userId},${lease.recordingId},${Number(next.v)},${model},${summary.markdown},
            ${JSON.stringify({ title: summary.title, tldr: summary.tldr, speaker_suggestions: summary.speakerSuggestions })}::jsonb)`);
        // The new summary's suggestions replace the old ones: a speaker it
        // does not name keeps none from an earlier summary.
        await tx.query(
          sql`UPDATE voice_speakers SET suggested_name=NULL,suggestion_evidence=NULL WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId} AND (suggested_name IS NOT NULL OR suggestion_evidence IS NOT NULL)`,
        );
        for (const s of summary.speakerSuggestions)
          await tx.query(
            sql`UPDATE voice_speakers SET suggested_name=${s.name},suggestion_evidence=${s.evidence} WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId} AND id=${s.speakerId}`,
          );
        await rebuildChunks(tx, lease.userId, lease.recordingId);
        await touch(
          tx,
          lease.userId,
          lease.recordingId,
          sql`${setStatus("ready")},lease_id=NULL,lease_expires_at=NULL,error_code=NULL${row.title_source === "user" ? sql`` : sql`,title=${summary.title},title_source='ai'`}`,
        );
        return true;
      });
    },

    /** Ends a try that did not finish, under its lease. `continue` (it kept
     * new windows and stopped at its deadline): the next try is due now, no
     * slot used. `retry` (an error that may pass): due RETRY_SECONDS[0] later
     * if it kept new windows, no slot used; otherwise due after the next slot
     * of the schedule, or failed once every slot is used. A retry whose try
     * met an unreadable reply (`unreadable`, the highest count a window
     * reached: transcribe.ts, UNREADABLE_TRIES) is due after
     * RETRY_SECONDS[count - 1] instead, with or without new windows kept, so
     * that window's calls are spaced alike in a short call and a long one;
     * whether it uses a slot is decided as above. `failed`:
     * transcription fails (its seconds go back) or the summary fails, the
     * transcript staying readable (failStage, whose status it returns). A next try takes a new stage version, so
     * its task has a name of its own and any older task is stale. Null, with nothing recorded, when the lease no longer holds or
     * the account is gone or closing. */
    async release(
      lease: Lease,
      stage: "transcribe" | "summarize",
      outcome: "continue" | "retry" | "failed",
      code: string,
      progress = false,
      unreadable = 0,
    ): Promise<NextTry | { failed: RecordingStatus } | null> {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, lease.userId))) return null;
        const row = await fenced(tx, lease);
        if (!row) return null;
        if (outcome === "continue")
          return scheduleNext(tx, stage, row, 0, false, null);
        const unreadableWait =
          unreadable > 0
            ? RETRY_SECONDS[Math.min(unreadable, RETRY_SECONDS.length) - 1]
            : undefined;
        if (outcome === "retry" && progress)
          return scheduleNext(
            tx,
            stage,
            row,
            unreadableWait ?? RETRY_SECONDS[0],
            false,
            code,
          );
        const wait = RETRY_SECONDS[row.attempts];
        if (outcome === "retry" && wait !== undefined)
          return scheduleNext(
            tx,
            stage,
            row,
            unreadableWait ?? wait,
            true,
            code,
          );
        return {
          failed: await failStage(
            tx,
            stage,
            lease.userId,
            lease.recordingId,
            code,
          ),
        };
      });
    },

    /** Whether the lease still holds: the recording live on this lease and
     * version, the lease unexpired, the account active and not deleting.
     * Checked before every provider call and window write. */
    async leaseActive(lease: Lease) {
      const rows = await db.query(
        sql`SELECT 1 FROM users u JOIN voice_accounts a ON a.user_id=u.id JOIN voice_recordings r ON r.user_id=u.id
          WHERE r.user_id=${lease.userId} AND r.id=${lease.recordingId} AND r.lease_id=${lease.leaseId} AND r.stage_version=${lease.stageVersion}
          AND r.deleted_at IS NULL AND r.lease_expires_at>now() AND ${OPEN}`,
      );
      return rows.length > 0;
    },

    /** Adds one provider call's audio seconds to the period the recording
     * reserved against, at once and whatever later happens to the
     * recording, so the fair-use cap sees every call. */
    async recordProviderUsage(lease: Lease, audioSeconds: number) {
      if (!(Math.ceil(audioSeconds) > 0)) return;
      await db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, lease.userId))) return;
        await addGeminiSeconds(
          tx,
          lease.userId,
          lease.recordingId,
          audioSeconds,
        );
      });
    },

    /** Claims a live recording's audio for deletion, under the account
     * lock, if it is due (AUDIO_DUE): its tracks are forgotten first, so from
     * this commit a Retry or finalize answers audio_gone and nothing can
     * admit it while its objects are deleted. A recording paused past its
     * time also ends failed (quota_expired) here, as a sync shows. Then the
     * caller deletes its objects and records them gone (audioCleared); until
     * then storage_cleared_at stays NULL and the reaper finds it again
     * (claimedAudio). True when claimed. */
    async claimAudio(userId: string, recordingId: string) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, userId))) return false;
        const row = (
          await tx.query<{ status: RecordingStatus }>(
            sql`SELECT r.status FROM voice_recordings r WHERE r.user_id=${userId} AND r.id=${recordingId}
              AND r.deleted_at IS NULL AND r.audio_tracks IS NOT NULL AND ${AUDIO_DUE} FOR UPDATE`,
          )
        )[0];
        if (!row) return false;
        if (row.status === "quota_paused")
          await touch(
            tx,
            userId,
            recordingId,
            sql`${setStatus("failed")},error_code='quota_expired',audio_tracks=NULL,storage_cleared_at=NULL`,
          );
        else
          await tx.query(
            sql`UPDATE voice_recordings SET audio_tracks=NULL,storage_cleared_at=NULL,updated_at=now() WHERE user_id=${userId} AND id=${recordingId}`,
          );
        return true;
      });
    },

    /** Records a claimed recording's objects confirmed deleted. */
    async audioCleared(userId: string, recordingId: string) {
      await db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, userId))) return;
        await tx.query(
          sql`UPDATE voice_recordings SET storage_cleared_at=now(),updated_at=now() WHERE user_id=${userId} AND id=${recordingId}
            AND deleted_at IS NULL AND audio_tracks IS NULL AND storage_cleared_at IS NULL`,
        );
      });
    },

    /** Notes that a tombstone's storage is gone (the reaper's sweep). */
    async markStorageCleared(userId: string, recordingId: string) {
      await db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, userId))) return;
        await tx.query(
          sql`UPDATE voice_recordings SET upload_sessions=NULL,audio_tracks=NULL,storage_cleared_at=now(),updated_at=now() WHERE user_id=${userId} AND id=${recordingId} AND deleted_at IS NOT NULL`,
        );
      });
    },

    /** Whether a purge request names a real deletion of this account at the
     * step its phase belongs to. pre-erase: the account's Stripe ended and
     * writing not yet erased, or erased before any pre-erase was recorded;
     * post-erase: writing erased. */
    async verifyPurgeOperation(
      operationId: string,
      userId: string,
      phase: "pre-erase" | "post-erase",
    ) {
      const row = (
        await db.query<{
          kind: string;
          user_id: string;
          progress: string;
          pre_erased: boolean;
        }>(
          sql`SELECT l.kind,l.user_id,l.progress,(p.pre_erased_at IS NOT NULL) AS pre_erased
            FROM milton_app.lifecycle l LEFT JOIN milton_app.voice_purge p ON p.operation_id=l.operation_id
            WHERE l.operation_id=${operationId}::uuid`,
        )
      )[0];
      if (!row || row.kind !== "delete" || row.user_id !== userId) return false;
      return phase === "pre-erase"
        ? row.progress === "stripe-ended" ||
            (row.progress === "writing-erased" && !row.pre_erased)
        : row.progress === "writing-erased";
    },

    /** The purge's first step: marks the account deleting, so no stage
     * publishes and no request writes from here on, and at the first marking
     * moves on the stage version of every recording leased or in a stage
     * (the rest have no try to fence). Records, once, at the first marking (writes_settle_at), when
     * no write that passed its check before the marking can still land:
     * ACCOUNT_SETTLE_SECONDS from then if anything could have been in flight
     * (a lease recorded, an upload not yet finalized, an upload session a
     * removed recording still holds, or a recording changed within that
     * time), else the marking itself. Returns how long until then (ms, 0
     * once passed) and each recording's upload sessions still open, which
     * stay recorded until clearUploadSessions forgets them after their aborts
     * succeeded, so a failed abort is retried. Works on a closed account;
     * nothing when the account is already gone (its rows erased before any
     * pre-erase, under an earlier configuration). */
    async markDeleting(userId: string) {
      return db.transaction(async (tx) => {
        const user = await tx.query(
          sql`SELECT 1 FROM users WHERE id=${userId} FOR NO KEY UPDATE`,
        );
        if (!user.length)
          return {
            settleMs: 0,
            sessions: [] as { id: string; uris: string[] }[],
          };
        await tx.query(
          sql`INSERT INTO voice_accounts(user_id,deleting) VALUES(${userId},true) ON CONFLICT DO NOTHING`,
        );
        // The first marking records writes_settle_at; later calls find it.
        const first =
          (
            await tx.query<{ first: boolean }>(
              sql`SELECT writes_settle_at IS NULL AS first FROM voice_accounts WHERE user_id=${userId} FOR UPDATE`,
            )
          )[0]?.first === true;
        const settle = (
          await tx.query<{ ms: number }>(
            sql`UPDATE voice_accounts SET deleting=true,updated_at=now(),
              writes_settle_at=coalesce(writes_settle_at,now()+CASE WHEN EXISTS(
                SELECT 1 FROM voice_recordings WHERE user_id=${userId} AND (lease_id IS NOT NULL
                  OR (status='uploading' AND deleted_at IS NULL) OR upload_sessions IS NOT NULL
                  OR updated_at>now()-make_interval(secs=>${ACCOUNT_SETTLE_SECONDS})))
                THEN make_interval(secs=>${ACCOUNT_SETTLE_SECONDS}) ELSE interval '0' END)
              WHERE user_id=${userId}
              RETURNING greatest(0,ceil(extract(epoch FROM writes_settle_at-now())*1000))::int AS ms`,
          )
        )[0];
        const rows = await tx.query<{
          id: string;
          upload_sessions: UploadSession[] | null;
        }>(
          sql`SELECT id,upload_sessions FROM voice_recordings WHERE user_id=${userId} AND upload_sessions IS NOT NULL`,
        );
        // Fenced once: from the marking no try takes a lease
        // (lockVoiceAccount refuses a deleting account), so a later call
        // would only rewrite the same rows again.
        if (first)
          await tx.query(
            sql`UPDATE voice_recordings SET lease_id=NULL,lease_expires_at=NULL,stage_version=stage_version+1,updated_at=now()
              WHERE user_id=${userId} AND (lease_id IS NOT NULL OR status IN ('transcribing','transcript_ready','summarizing'))`,
          );
        return {
          settleMs: Number(settle?.ms ?? 0),
          sessions: rows.map((r) => ({
            id: r.id,
            uris: sessionUris(r.upload_sessions),
          })),
        };
      });
    },

    /** Deletes up to `limit` of a deleting account's recordings, and with
     * them (by cascade) their transcripts, speakers, summaries, chunks and
     * reservations, in one statement under the account's lock, so the
     * erase's single cascade from users has little left. The number
     * deleted; 0 once none is left. */
    async deleteRecordings(userId: string, limit: number) {
      return db.transaction(async (tx) => {
        const user = await tx.query(
          sql`SELECT 1 FROM users WHERE id=${userId} FOR NO KEY UPDATE`,
        );
        if (!user.length) return 0;
        const deleting = await tx.query(
          sql`SELECT 1 FROM voice_accounts WHERE user_id=${userId} AND deleting FOR UPDATE`,
        );
        if (!deleting.length) return 0;
        const rows = await tx.query(
          sql`DELETE FROM voice_recordings WHERE user_id=${userId} AND id IN (SELECT id FROM voice_recordings WHERE user_id=${userId} LIMIT ${limit}) RETURNING 1`,
        );
        return rows.length;
      });
    },

    /** Forgets the upload sessions of these recordings of a deleting
     * account, once every one of theirs was ended. */
    async clearUploadSessions(userId: string, recordingIds: string[]) {
      await db.query(
        sql`UPDATE voice_recordings SET upload_sessions=NULL,updated_at=now() WHERE user_id=${userId} AND id=ANY(${sql.param(recordingIds)}::uuid[])`,
      );
    },

    /** Stages overdue (DUE): due over REAP_MARGIN_SECONDS ago with no live
     * lease, those whose lease expired (a worker that died) first, then
     * those merely waiting with none, each oldest due first, one query each
     * so voice_recordings_due serves both orders and a backlog of waiting
     * stages larger than `limit` never hides a crashed worker's. Only active
     * accounts not being deleted, so closed ones never fill the batch. */
    async due(limit: number) {
      const due = [];
      for (const lease of [
        sql`r.lease_id IS NOT NULL`,
        sql`r.lease_id IS NULL`,
      ]) {
        if (due.length >= limit) break;
        due.push(
          ...(await db.query<{
            user_id: string;
            id: string;
            stage_version: number;
          }>(sql`SELECT r.user_id,r.id,r.stage_version FROM users u JOIN voice_accounts a ON a.user_id=u.id JOIN voice_recordings r ON r.user_id=u.id
            WHERE ${DUE} AND ${lease} AND ${OPEN}
            ORDER BY r.next_attempt_at LIMIT ${limit - due.length}`)),
        );
      }
      return due;
    },

    /** One overdue stage, rechecked under the row lock. A lease that expired
     * (its worker died mid-try) is a failed try: the next is scheduled as
     * release schedules one (code stalled), or the stage fails once every
     * slot is used. With no lease (its task still waiting in the queue, its
     * enqueue lost, or a task Cloud Tasks gave up on) nothing changes: the
     * same try, its version and due time kept, is returned to enqueue under
     * the name of its round (REAP_ROUND_SECONDS), with how long it has been
     * due. Null when the stage moved on meanwhile. */
    async reap(row: { user_id: string; id: string; stage_version: number }) {
      return db.transaction(
        async (
          tx,
        ): Promise<
          | (NextTry & { overdueSeconds: number })
          | { failed: "transcribe" | "summarize"; reason: string }
          | null
        > => {
          if (!(await lockIfLive(tx, row.user_id))) return null;
          const current = (
            await tx.query(
              sql`SELECT ${RECORDING_COLUMNS},extract(epoch FROM now()-next_attempt_at)::int AS overdue FROM voice_recordings r WHERE user_id=${row.user_id} AND id=${row.id} AND stage_version=${row.stage_version} AND ${DUE} FOR UPDATE`,
            )
          )[0];
          if (!current) return null;
          const recording = asRecording(current);
          const stage = stageOf(recording.status)!;
          if (recording.lease_id !== null) {
            const wait = RETRY_SECONDS[recording.attempts];
            if (wait !== undefined)
              return {
                ...(await scheduleNext(
                  tx,
                  stage,
                  recording,
                  wait,
                  true,
                  "stalled",
                )),
                overdueSeconds: 0,
              };
            await failStage(tx, stage, row.user_id, row.id, "stalled");
            return { failed: stage, reason: "stalled" };
          }
          const overdueSeconds = Math.max(0, Number(current.overdue));
          return {
            stage,
            task: {
              user_id: row.user_id,
              recording_id: row.id,
              stage_version: recording.stage_version,
            },
            round: Math.floor(overdueSeconds / REAP_ROUND_SECONDS),
            waitSeconds: 0,
            overdueSeconds,
          };
        },
      );
    },

    /** Uploads left unfinished over STALE_UPLOAD_HOURS, of active
     * accounts not being deleted. */
    async staleUploads(limit: number) {
      return db.query<{ user_id: string; id: string }>(
        sql`SELECT r.user_id,r.id FROM users u JOIN voice_accounts a ON a.user_id=u.id JOIN voice_recordings r ON r.user_id=u.id
          WHERE r.deleted_at IS NULL AND r.status='uploading' AND r.updated_at<now()-make_interval(hours=>${STALE_UPLOAD_HOURS})
          AND ${OPEN}
          ORDER BY r.updated_at LIMIT ${limit}`,
      );
    },

    /** Tombstones an abandoned upload, its storage left for the sweep of
     * pending clears. False when it moved on meanwhile. */
    async abandonUpload(row: { user_id: string; id: string }) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, row.user_id))) return false;
        const current = await tx.query(
          sql`SELECT 1 FROM voice_recordings WHERE user_id=${row.user_id} AND id=${row.id} AND status='uploading' AND deleted_at IS NULL
            AND updated_at<now()-make_interval(hours=>${STALE_UPLOAD_HOURS}) FOR UPDATE`,
        );
        if (!current.length) return false;
        await touch(tx, row.user_id, row.id, TOMBSTONE);
        return true;
      });
    },

    /** Tombstones whose storage is not yet confirmed gone, of active
     * accounts not being deleted (a deletion's purge clears the rest), each
     * deleted over RECORDING_SETTLE_SECONDS ago: a clear begun after then
     * leaves nothing a stage could still write. */
    async pendingClears(limit: number) {
      return (
        await db.query<{
          user_id: string;
          id: string;
          upload_sessions: UploadSession[] | null;
        }>(
          sql`SELECT r.user_id,r.id,r.upload_sessions FROM users u JOIN voice_accounts a ON a.user_id=u.id JOIN voice_recordings r ON r.user_id=u.id
            WHERE r.deleted_at IS NOT NULL AND r.storage_cleared_at IS NULL
            AND r.deleted_at<now()-make_interval(secs=>${RECORDING_SETTLE_SECONDS})
            AND ${OPEN}
            ORDER BY r.deleted_at LIMIT ${limit}`,
        )
      ).map((r) => ({ ...r, sessions: sessionUris(r.upload_sessions) }));
    },

    /** Recordings whose audio is due to go (AUDIO_DUE), each rule its own
     * query so each walks its partial index in order and stops at the
     * limit: delete_after_stt audio a transcribe could not clear (readable)
     * or of a recording failed FAILED_AUDIO_DAYS ago, 30d audio 30 days past
     * finalize (of a failed recording, also FAILED_AUDIO_DAYS past failing),
     * then audio paused
     * PAUSED_AUDIO_DAYS ago. Each is claimed (claimAudio) before any delete. */
    async audioDue(limit: number) {
      const due = [];
      for (const [rule, order] of [
        [AFTER_STT_DUE, sql`r.status_changed_at`],
        [THIRTY_DAYS_DUE, sql`r.finalized_at`],
        [PAUSED_DUE, sql`r.status_changed_at`],
      ] as const) {
        if (due.length >= limit) break;
        due.push(
          ...(await db.query<{ user_id: string; id: string }>(
            sql`SELECT r.user_id,r.id FROM users u JOIN voice_accounts a ON a.user_id=u.id JOIN voice_recordings r ON r.user_id=u.id
              WHERE r.deleted_at IS NULL AND r.audio_tracks IS NOT NULL AND r.storage_cleared_at IS NULL AND ${rule}
              AND ${OPEN}
              ORDER BY ${order} LIMIT ${limit - due.length}`,
          )),
        );
      }
      return due;
    },

    /** Recordings whose audio was claimed (claimAudio) but not yet recorded
     * gone: a delete that failed or a pass that stopped between the two. */
    async claimedAudio(limit: number) {
      return db.query<{ user_id: string; id: string }>(
        sql`SELECT r.user_id,r.id FROM users u JOIN voice_accounts a ON a.user_id=u.id JOIN voice_recordings r ON r.user_id=u.id
          WHERE ${CLAIMED} AND ${OPEN}
          ORDER BY r.updated_at LIMIT ${limit}`,
      );
    },

    /** Where the orphan sweep resumes: the last object name a pass
     * examined, or null to start at the top (voice_reaper's one row). */
    async orphanCursor() {
      return (
        (
          await db.query<{ cursor: string | null }>(
            sql`SELECT orphan_cursor AS cursor FROM voice_reaper WHERE singleton=1`,
          )
        )[0]?.cursor ?? null
      );
    },
    async saveOrphanCursor(cursor: string | null) {
      await db.query(
        sql`UPDATE voice_reaper SET orphan_cursor=${cursor},updated_at=now() WHERE singleton=1`,
      );
    },

    /** Of the given recordings, the ones still live on an active account
     * not being deleted: their objects are not orphans. */
    async liveRecordings(pairs: { user_id: string; id: string }[]) {
      if (!pairs.length) return new Set<string>();
      const rows = await db.query<{ user_id: string; id: string }>(
        sql`SELECT r.user_id,r.id FROM users u JOIN voice_accounts a ON a.user_id=u.id JOIN voice_recordings r ON r.user_id=u.id
          JOIN jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS x(user_id text,id uuid) ON x.user_id=r.user_id AND x.id=r.id
          WHERE r.deleted_at IS NULL AND ${OPEN}`,
      );
      return new Set(rows.map((r) => `${r.user_id}/${r.id}`));
    },
  };
}

/** The rules under which a live recording's audio goes, each for the
 * recording aliased r. delete_after_stt: once transcribed (readable), or
 * FAILED_AUDIO_DAYS after it failed. 30d: 30 days past finalize, readable;
 * failed, also FAILED_AUDIO_DAYS after it failed, so one that waited paused
 * past its 30 days and failed later still has its days to Retry. Paused over
 * quota: PAUSED_AUDIO_DAYS after it was paused. */
const AFTER_STT_DUE = sql`r.audio_retention='delete_after_stt' AND (r.status IN ('transcript_ready','summarizing','ready','summary_failed')
  OR (r.status='failed' AND r.status_changed_at<now()-make_interval(days=>${FAILED_AUDIO_DAYS})))`;
const THIRTY_DAYS_DUE = sql`r.audio_retention='30d' AND r.finalized_at<now()-interval '30 days'
  AND (r.status IN ('transcript_ready','summarizing','ready','summary_failed')
    OR (r.status='failed' AND r.status_changed_at<now()-make_interval(days=>${FAILED_AUDIO_DAYS})))`;
const PAUSED_DUE = sql`r.status='quota_paused' AND r.status_changed_at<now()-make_interval(days=>${PAUSED_AUDIO_DAYS})`;
const AUDIO_DUE = sql`((${AFTER_STT_DUE}) OR (${THIRTY_DAYS_DUE}) OR (${PAUSED_DUE}))`;
/** A live recording, aliased r, whose audio was claimed and not yet
 * confirmed gone: only a claim leaves a finalized recording with no tracks
 * and storage_cleared_at NULL (voice_recordings_audio_claimed, 0020). */
const CLAIMED = sql`r.deleted_at IS NULL AND r.audio_tracks IS NULL AND r.storage_cleared_at IS NULL AND r.status <> 'uploading'`;

/** A failed or paused recording, aliased r, past the time its audio is
 * kept for a Retry: failed under delete_after_stt FAILED_AUDIO_DAYS ago,
 * failed under 30d FAILED_AUDIO_DAYS ago and 30 days past finalize, or
 * paused PAUSED_AUDIO_DAYS ago.
 * The reaper may be about to claim such audio (claimAudio), so Retry and
 * finalize refuse it (refuseExpired): its clock, not the reaper's timing,
 * decides. */
const PAST_RETENTION = sql`r.deleted_at IS NULL AND (
  (r.status='failed' AND r.audio_retention='delete_after_stt' AND r.status_changed_at<now()-make_interval(days=>${FAILED_AUDIO_DAYS}))
  OR (r.status='failed' AND r.audio_retention='30d' AND r.finalized_at<now()-interval '30 days' AND r.status_changed_at<now()-make_interval(days=>${FAILED_AUDIO_DAYS}))
  OR (r.status='quota_paused' AND r.status_changed_at<now()-make_interval(days=>${PAUSED_AUDIO_DAYS})))`;

/** A stage the reaper takes up, for the recording aliased r: live, in a
 * stage, due over REAP_MARGIN_SECONDS ago, and with no live lease (none, or
 * one past its expiry). A try leases only once due, so an expired lease is
 * always overdue too, and voice_recordings_due serves the whole scan. A stage
 * scheduled for later, or running, is left alone. */
const DUE = sql`r.deleted_at IS NULL AND r.status IN ('transcribing','transcript_ready','summarizing')
  AND r.next_attempt_at<now()-make_interval(secs=>${REAP_MARGIN_SECONDS})
  AND (r.lease_id IS NULL OR r.lease_expires_at<now())`;

/** Records a stage's next try under a new version, its lease let go: due
 * `waitSeconds` from now, using a slot of the schedule when `counted`, with
 * the code of what failed (null when nothing did). The caller holds the
 * account and row locks. Nothing a sync shows changes. */
async function scheduleNext(
  tx: StoreSession,
  stage: "transcribe" | "summarize",
  row: RecordingRow,
  waitSeconds: number,
  counted: boolean,
  code: string | null,
): Promise<NextTry> {
  const version = row.stage_version + 1;
  const at = (
    await tx.query<{ at: Date | string }>(
      sql`UPDATE voice_recordings SET stage_version=${version},lease_id=NULL,lease_expires_at=NULL,attempts=attempts+${counted ? 1 : 0},next_attempt_at=now()+make_interval(secs=>${waitSeconds}),error_code=${code},updated_at=now() WHERE user_id=${row.user_id} AND id=${row.id} RETURNING next_attempt_at AS at`,
    )
  )[0]!.at;
  return {
    stage,
    task: {
      user_id: row.user_id,
      recording_id: row.id,
      stage_version: version,
    },
    ...(waitSeconds > 0 ? { at: new Date(at) } : {}),
    waitSeconds,
  };
}

/** Ends a stage failed: transcription with its reserved seconds back, or the
 * summary, the transcript staying readable. A summary that failed where one
 * is already stored (the person's re-summarize) ends `ready`, the stored one
 * still served, with the code recorded: it is replaced only when a new one
 * is published (publishSummary). The status it ends in. The caller holds the
 * locks. */
async function failStage(
  tx: StoreSession,
  stage: "transcribe" | "summarize",
  userId: string,
  recordingId: string,
  code: string,
): Promise<RecordingStatus> {
  if (stage === "transcribe") {
    await failTranscription(tx, userId, recordingId, code);
    return "failed";
  }
  const summarized = await tx.query(
    sql`SELECT 1 FROM voice_summaries WHERE user_id=${userId} AND recording_id=${recordingId} LIMIT 1`,
  );
  const status = summarized.length ? "ready" : "summary_failed";
  await touch(
    tx,
    userId,
    recordingId,
    sql`${setStatus(status)},lease_id=NULL,lease_expires_at=NULL,error_code=${code}`,
  );
  return status;
}

/** Adds provider audio seconds to the period the recording reserved
 * against, whatever has happened to the recording since. The caller holds
 * the account lock. */
async function addGeminiSeconds(
  tx: StoreSession,
  userId: string,
  recordingId: string,
  audioSeconds: number,
) {
  const seconds = Math.ceil(audioSeconds);
  if (!(seconds > 0)) return;
  const reservation = (
    await tx.query<{ period_key: string }>(
      sql`SELECT period_key FROM voice_usage_reservations WHERE recording_id=${recordingId} AND user_id=${userId}`,
    )
  )[0];
  if (!reservation) return;
  await tx.query(sql`INSERT INTO voice_usage_periods(user_id,period_key,gemini_seconds)
    VALUES(${userId},${reservation.period_key},${seconds})
    ON CONFLICT (user_id,period_key) DO UPDATE SET gemini_seconds=voice_usage_periods.gemini_seconds+EXCLUDED.gemini_seconds`);
}

/** Fails transcription and gives its reserved seconds back. */
async function failTranscription(
  tx: StoreSession,
  userId: string,
  recordingId: string,
  code: string,
) {
  await tx.query(
    sql`UPDATE voice_usage_reservations SET reserved_seconds=0,settled_at=now() WHERE recording_id=${recordingId} AND user_id=${userId} AND settled_at IS NULL`,
  );
  await touch(
    tx,
    userId,
    recordingId,
    sql`${setStatus("failed")},lease_id=NULL,lease_expires_at=NULL,error_code=${code}`,
  );
}
