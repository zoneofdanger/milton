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
  MAX_SUMMARIZE_ATTEMPTS,
  voiceAllowance,
  type AudioRetention,
  type CaptureMode,
  type RecordingStatus,
  type SpeakerRole,
  type TrackRole,
} from "@milton/voice/types";
import type { SealedKey } from "@milton/voice/crypto/byok";
import type { StoreDatabase, StoreSession } from "../store/database";
import { StoreError } from "../store/errors";
import { accountUnavailable } from "../store/accounts";
import { speakerName } from "./names";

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
  summarize_attempts: number;
  transcribe_attempts: number;
  retry_round: number;
  retry_at: Date | null;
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

/** Transcription tried this many times in a round (Cloud Tasks retries and
 * reaped leases together) before the round ends: in a slow round while the
 * error may pass (SLOW_RETRY_SECONDS), failed otherwise. */
export const MAX_TRANSCRIBE_ATTEMPTS = 3;
/** The waits before each slow round, once a stage's fast tries are used on
 * an error that may pass (an outage, a rate limit, a dropped connection):
 * 15 minutes, 1, 4 and 12 hours. Cloud Tasks' own backoff (30 to 300 s)
 * spans only minutes, while a provider outage or a spent daily quota lasts
 * hours; these reach about 17 hours, past a quota day's reset, before the
 * recording is failed for the person to retry. Each round runs the stage's
 * full tries again, so the total stays bounded. */
export const SLOW_RETRY_SECONDS = [900, 3600, 4 * 3600, 12 * 3600] as const;
/** Retries the person may make of one failed recording. Each runs a whole
 * transcription again, up to 15 provider tries a track (3 a round, 5
 * rounds), so 3 bounds one recording at four full runs; the fair-use cap
 * bounds the account. */
export const MAX_PERSON_RETRIES = 3;
/** Summaries the person may ask again for one recording. Each is a summarizer
 * call over the whole transcript, with its own automatic tries, counted
 * apart (summarize_attempts) so an outage never uses up the person's. */
export const MAX_RESUMMARIZE_REQUESTS = 3;
/** A failed recording's audio under delete_after_stt is kept this many days
 * after it failed: the window the person has to press Retry, which needs the
 * audio. Its updated_at is when it failed: nothing else changes a failed row
 * (a Retry moves it out of failed, and a new failure sets it again). */
export const FAILED_AUDIO_DAYS = 7;
/** Audio paused over quota is kept this many days after finalize: past the
 * start of the next monthly period (at most about 31 days away) with margin,
 * so a paused call gets a period with room. Then its audio is deleted and
 * the recording ends failed with quota_expired. */
export const PAUSED_AUDIO_DAYS = 60;
/** A stage's lease: Cloud Run's 900 s request timeout plus a margin, so a
 * lease outlives the request holding it. */
export const LEASE_SECONDS = 960;
/** A stage version whose enqueue is not on record this long after it was set
 * was never queued (the enqueue failed, or the process stopped between the
 * commit and the call): the enqueue runs right after the commit and gives up
 * after 10 s (tasks.ts), so two minutes leaves margin for a slow request. */
export const ENQUEUE_GRACE_SECONDS = 120;
/** A stage queued this long and never leased is presumed lost (Cloud Tasks
 * dropped it after its 5 attempts, or the queue was purged). The queue
 * dispatches 2 at once and a stage runs at most 15 minutes, so 6 hours clears
 * a backlog of 48 full-length stages ahead of it; a stage only waiting its
 * turn is never requeued, which would start a 4 GiB instance to do nothing. */
export const QUEUED_WAIT_SECONDS = 6 * 3600;
/** Open recordings an account may hold of each kind: waiting for uploads
 * (each may hold two resumable sessions) and paused over quota (each keeps
 * up to two 4-hour tracks). Bounds storage one account can claim. */
export const MAX_PENDING_RECORDINGS = 20;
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
  "id,user_id,sync_seq,title,title_source,capture_mode,space,audio_retention,status,stage_version,lease_id,summarize_attempts,transcribe_attempts,retry_round,retry_at,person_retries,resummarize_requests,audio_tracks,upload_sessions,duration_ms,recorded_at,error_code,deleted_at,finalized_at,storage_cleared_at,updated_at";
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
  summarize_attempts: Number(row.summarize_attempts),
  transcribe_attempts: Number(row.transcribe_attempts),
  retry_round: Number(row.retry_round),
  retry_at: row.retry_at ? new Date(row.retry_at as string) : null,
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
const TOMBSTONE = sql`deleted_at=now(),storage_cleared_at=NULL,title=NULL,title_source=NULL,space=NULL,time_anchors=NULL,lease_id=NULL,lease_expires_at=NULL,stage_version=stage_version+1,enqueued_at=NULL,retry_at=NULL`;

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
const audioGone = () =>
  conflict(
    "audio_gone",
    "This recording's audio is no longer stored, so it cannot be retried.",
  );

type AccountRow = {
  last_sync_seq: number;
  default_audio_retention: AudioRetention;
  byok_stt_provider: string | null;
  byok_stt_model: string | null;
  mcp_transcripts_enabled: boolean;
  voice_test_enabled: boolean;
  deleting: boolean;
};
type Locked = { testAccount: boolean; account: AccountRow };

/** The lock every voice writer takes first: the active account's users row,
 * then its voice_accounts row (made on first use). Refuses a closed account
 * or one whose deletion has begun. */
export async function lockVoiceAccount(
  tx: StoreSession,
  userId: string,
): Promise<Locked> {
  const user = (
    await tx.query<{ status: string; test_account: boolean }>(
      sql`SELECT status,test_account FROM users WHERE id=${userId} FOR NO KEY UPDATE`,
    )
  )[0];
  if (!user || user.status !== "active") throw accountUnavailable();
  await tx.query(
    sql`INSERT INTO voice_accounts(user_id) VALUES(${userId}) ON CONFLICT DO NOTHING`,
  );
  const account = (
    await tx.query<AccountRow>(
      sql`SELECT last_sync_seq,default_audio_retention,byok_stt_provider,byok_stt_model,mcp_transcripts_enabled,voice_test_enabled,deleting FROM voice_accounts WHERE user_id=${userId} FOR UPDATE`,
    )
  )[0];
  if (!account || account.deleting) throw accountUnavailable();
  return { testAccount: user.test_account, account };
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
 * the period's provider audio (retries and deleted recordings included) has
 * reached the fair-use cap. Asked at finalize, at the person's Retry and
 * before every transcription try, so retries never run past it. */
async function atFairUseCap(tx: StoreSession, userId: string, quota: Quota) {
  if (!quota.period_key) return true;
  const spent = Number(
    (
      await tx.query<{ s: number | string }>(
        sql`SELECT coalesce((SELECT gemini_seconds FROM voice_usage_periods WHERE user_id=${userId} AND period_key=${quota.period_key}),0) AS s`,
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
  const { speakers, segments, summary } = await recordingContent(
    tx,
    userId,
    recordingId,
  );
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
      bleedSuppressed: s.bleed_suppressed,
    })),
    summaryMarkdown: summary?.markdown ?? null,
  });
  if (!chunks.length) return;
  await tx.query(sql`INSERT INTO voice_chunks(user_id,recording_id,chunk_index,kind,start_ms,end_ms,speaker_ids,speaker_names,content)
    SELECT ${userId},${recordingId}::uuid,x.chunk_index,x.kind,x.start_ms,x.end_ms,x.speaker_ids,x.speaker_names,x.content
    FROM jsonb_to_recordset(${JSON.stringify(
      chunks.map((c) => ({
        chunk_index: c.chunkIndex,
        kind: c.kind,
        start_ms: c.startMs,
        end_ms: c.endMs,
        speaker_ids: c.speakerIds,
        speaker_names: c.speakerNames,
        content: c.content,
      })),
    )}::jsonb) AS x(chunk_index int,kind text,start_ms int,end_ms int,speaker_ids uuid[],speaker_names text[],content text)`);
}

export type SpeakerRow = {
  id: string;
  raw_label: string;
  display_name: string | null;
  suggested_name: string | null;
  suggestion_evidence: string | null;
  role: SpeakerRole;
  person_id: string | null;
};
export type SegmentRow = {
  speaker_id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
  bleed_suppressed: boolean;
};
export type SummaryRow = {
  version: number;
  markdown: string;
  tldr: string | null;
  model: string | null;
  created_at: Date;
};

export type RecordingContent = {
  speakers: SpeakerRow[];
  segments: SegmentRow[];
  summary: SummaryRow | undefined;
};

/** Several recordings' speakers, segments in order and current summaries,
 * in three queries whatever their number. */
export async function recordingContents(
  db: StoreSession,
  userId: string,
  recordingIds: string[],
) {
  const out = new Map<string, RecordingContent>(
    recordingIds.map((id) => [
      id,
      { speakers: [], segments: [], summary: undefined },
    ]),
  );
  if (!recordingIds.length) return out;
  const ids = sql`ANY(${sql.param(recordingIds)}::uuid[])`;
  const [speakers, segments, summaries] = [
    await db.query<SpeakerRow & { recording_id: string }>(
      sql`SELECT recording_id,id,raw_label,display_name,suggested_name,suggestion_evidence,role,person_id FROM voice_speakers WHERE user_id=${userId} AND recording_id=${ids} ORDER BY recording_id,raw_label`,
    ),
    await db.query<SegmentRow & { recording_id: string }>(
      sql`SELECT recording_id,speaker_id,seq,start_ms,end_ms,text,bleed_suppressed FROM voice_segments WHERE user_id=${userId} AND recording_id=${ids} ORDER BY recording_id,seq`,
    ),
    await db.query<SummaryRow & { recording_id: string }>(
      sql`SELECT recording_id,version,markdown,structured_json->>'tldr' AS tldr,model,created_at FROM voice_summaries WHERE user_id=${userId} AND recording_id=${ids} AND is_current`,
    ),
  ];
  for (const { recording_id, ...row } of speakers)
    out.get(recording_id)?.speakers.push(row);
  for (const { recording_id, ...row } of segments)
    out.get(recording_id)?.segments.push(row);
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
      bleedSuppressed: s.bleed_suppressed,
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
  time_anchors?: unknown;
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
export type ByokKeyInfo = {
  provider: string;
  key_version: number;
  last4: string;
  created_at: string;
};
export type Settings = {
  default_audio_retention: AudioRetention;
  mcp_transcripts_enabled: boolean;
  byok_stt_provider: string | null;
  byok_stt_model: string | null;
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
  /** Refuses a recording paused past PAUSED_AUDIO_DAYS: the reaper is
   * deleting its audio, so nothing may queue it meanwhile. */
  const refuseExpired = async (tx: StoreSession, row: RecordingRow) => {
    if (row.status !== "quota_paused") return;
    const expired = await tx.query(
      sql`SELECT 1 FROM voice_recordings WHERE user_id=${userId} AND id=${row.id} AND finalized_at<now()-make_interval(days=>${PAUSED_AUDIO_DAYS})`,
    );
    if (expired.length) throw audioGone();
  };
  /** Finalize's quota decision, on a recording's verified audio: over the
   * allowance or the fair-use cap it waits in quota_paused, its audio kept;
   * otherwise its seconds are reserved and it is queued for transcription
   * under a new stage version, every automatic count afresh. A failed one
   * (the person's Retry) that starts again counts against person_retries;
   * one that pauses instead starts its paused time (finalized_at) anew, as
   * it was never paused before. The caller holds the account lock. */
  const admit = async (
    tx: StoreSession,
    row: RecordingRow,
    audio: AudioTrack[],
    quota: Quota,
  ) => {
    const id = row.id;
    const retried = row.status === "failed";
    const durationMs = Math.max(...audio.map((t) => t.duration_ms));
    const seconds = Math.ceil(durationMs / 1000);
    if (
      quota.remaining_seconds < seconds ||
      (await atFairUseCap(tx, userId, quota))
    ) {
      await touch(
        tx,
        userId,
        id,
        sql`status='quota_paused',audio_tracks=${JSON.stringify(audio)}::jsonb,upload_sessions=NULL,duration_ms=${durationMs},error_code=NULL,finalized_at=${retried ? sql`now()` : sql`coalesce(finalized_at,now())`}`,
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
    for (const track of audio)
      await tx.query(sql`INSERT INTO voice_stt_jobs(user_id,recording_id,track_role,provider,status)
        VALUES(${userId},${id},${track.role},'gemini','queued') ON CONFLICT (user_id,recording_id,track_role) DO NOTHING`);
    const stage = row.stage_version + 1;
    await touch(
      tx,
      userId,
      id,
      sql`status='transcribing',stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,enqueued_at=NULL,audio_tracks=${JSON.stringify(audio)}::jsonb,upload_sessions=NULL,duration_ms=${durationMs},error_code=NULL,finalized_at=coalesce(finalized_at,now()),transcribe_attempts=0,summarize_attempts=0,retry_round=0,retry_at=NULL${retried ? sql`,person_retries=person_retries+1` : sql``}`,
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
          throw testAccount && !account.voice_test_enabled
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
        const pending = (
          await tx.query<{ uploading: number; paused: number }>(
            sql`SELECT count(*) FILTER (WHERE status='uploading')::int AS uploading,count(*) FILTER (WHERE status='quota_paused')::int AS paused
              FROM voice_recordings WHERE user_id=${userId} AND deleted_at IS NULL AND status IN ('uploading','quota_paused')`,
          )
        )[0]!;
        if (
          Number(pending.uploading) >= MAX_PENDING_RECORDINGS ||
          Number(pending.paused) >= MAX_PENDING_RECORDINGS
        )
          throw new StoreError(
            "too_many_pending",
            "Too many recordings are waiting. Finish or cancel some first.",
            429,
          );
        const seq = await nextSyncSeq(tx, userId);
        const inserted =
          await tx.query(sql`INSERT INTO voice_recordings(id,user_id,sync_seq,title,title_source,capture_mode,space,audio_retention,status,recorded_at,time_anchors,upload_sessions)
          VALUES(${input.id},${userId},${seq},${input.title ?? null},${input.title ? "user" : null},${input.capture_mode},${input.space ?? null},
            ${input.audio_retention ?? account.default_audio_retention},'uploading',${input.recorded_at.toISOString()},
            ${input.time_anchors === undefined ? null : JSON.stringify(input.time_anchors)}::jsonb,${JSON.stringify(input.tracks)}::jsonb)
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
          sql`SELECT ${R_COLUMNS},(u.status='active' AND NOT coalesce(a.deleting,false)) AS open
            FROM voice_recordings r JOIN users u ON u.id=r.user_id LEFT JOIN voice_accounts a ON a.user_id=r.user_id
            WHERE r.user_id=${userId} AND r.id=${id}`,
        )
      )[0];
      if (!row || row.deleted_at) throw notFound();
      if (row.open !== true) throw accountUnavailable();
      return asRecording(row);
    },

    /** Notes that a removed recording's storage is gone: its sessions ended
     * and every object under its prefixes deleted. */
    async markStorageCleared(id: string) {
      await db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        await tx.query(
          sql`UPDATE voice_recordings SET upload_sessions=NULL,audio_tracks=NULL,storage_cleared_at=now(),updated_at=now() WHERE user_id=${userId} AND id=${id} AND deleted_at IS NOT NULL`,
        );
      });
    },

    /** Notes that the enqueue of this stage version succeeded, so the
     * reaper leaves it to Cloud Tasks (enqueued_at). One row's own lock and
     * nothing else: no sync change, no account lock. */
    markEnqueued: (id: string, stageVersion: number) =>
      markEnqueued(db, userId, id, stageVersion),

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
          throw conflict("upload_incomplete", "The upload is not complete.");
        return admit(tx, row, audio, quota);
      });
    },

    /** The person's Retry (POST …/retry). A failed recording whose audio is
     * still stored is admitted again as at finalize, its automatic counts
     * afresh: a failure gave its reserved seconds back, so the quota is
     * decided again and it may wait in quota_paused. Within
     * MAX_PERSON_RETRIES of those that start a transcription. A paused one
     * has its quota checked again, as a repeated finalize would. */
    async retry(id: string) {
      return db.transaction(async (tx) => {
        const { account, testAccount } = await lockVoiceAccount(tx, userId);
        const row = await live(tx, id, true);
        if (row.status !== "failed" && row.status !== "quota_paused")
          throw conflict(
            "not_retryable",
            "Only a failed or paused recording can be retried.",
          );
        if (!row.audio_tracks?.length) throw audioGone();
        await refuseExpired(tx, row);
        if (row.status === "failed" && row.person_retries >= MAX_PERSON_RETRIES)
          throw new StoreError(
            "retry_limit",
            "This recording has been retried as many times as allowed.",
            429,
          );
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
     * sessions and tracks), until markStorageCleared or the reaper clears
     * it. Returns the recording as it was; undefined when it was already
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
          sql`voice_stt_jobs`,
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

    /** Names a speaker (and optionally links a person), re-indexes the
     * recording's search chunks with the new name in the same transaction,
     * and shows the change to sync. */
    async renameSpeaker(
      id: string,
      speakerId: string,
      change: { display_name: string | null; person_id?: string | null },
    ) {
      return db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const row = await live(tx, id, true);
        if (!READABLE.includes(row.status)) throw notFound();
        if (change.person_id) {
          const person = await tx.query(
            sql`SELECT 1 FROM voice_people WHERE user_id=${userId} AND id=${change.person_id}`,
          );
          if (!person.length)
            throw new StoreError("not_found", "No such person.", 404);
        }
        const updated = await tx.query(
          sql`UPDATE voice_speakers SET display_name=${change.display_name}${change.person_id === undefined ? sql`` : sql`,person_id=${change.person_id}`} WHERE user_id=${userId} AND recording_id=${id} AND id=${speakerId} RETURNING id`,
        );
        if (!updated.length)
          throw new StoreError("not_found", "No such speaker.", 404);
        await rebuildChunks(tx, userId, id);
        return { sync_seq: await touch(tx, userId, id, sql`status=status`) };
      });
    },

    /** Queues another summary at the person's request, within
     * MAX_RESUMMARIZE_REQUESTS per recording; its automatic tries start
     * afresh. */
    async resummarize(id: string) {
      return db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const row = await live(tx, id, true);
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
          sql`status='summarizing',stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,enqueued_at=NULL,error_code=NULL,resummarize_requests=resummarize_requests+1,summarize_attempts=0,retry_round=0,retry_at=NULL`,
        );
        return { stage_version: stage };
      });
    },

    /** Checks that the account is active and not being deleted, and that a
     * read-only connection is allowed to read transcripts. */
    async assertReadable(readOnly: boolean) {
      const row = (
        await db.query<{ active: boolean; enabled: boolean }>(
          sql`SELECT u.status='active' AND NOT coalesce(a.deleting,false) AS active,
            coalesce(a.mcp_transcripts_enabled,true) AS enabled
            FROM users u LEFT JOIN voice_accounts a ON a.user_id=u.id WHERE u.id=${userId}`,
        )
      )[0];
      if (!row?.active) throw accountUnavailable();
      if (readOnly && !row.enabled)
        throw new StoreError(
          "transcripts_off",
          "The person turned off AI access to their call transcripts in Milton Voice.",
          403,
        );
    },

    /** Changes since `afterSeq`, oldest first: each recording as it is now
     * (with its Markdown once its transcript is readable) or its tombstone. */
    async sync(
      afterSeq: number,
      limit: number,
      {
        maxBytes = 8 * 1024 * 1024,
        readOnly = false,
      }: { maxBytes?: number; readOnly?: boolean } = {},
    ) {
      await store.assertReadable(readOnly);
      const rows = (
        await db.query(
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
            db,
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
                ? { markdown: renderRecordingWith(row, contents.get(row.id)!) }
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
    },

    /** One recording with its speakers, current summary and segments. */
    async detail(
      id: string,
      { readOnly = false }: { readOnly?: boolean } = {},
    ) {
      await store.assertReadable(readOnly);
      const row = await live(db, id);
      const content = await recordingContent(db, userId, id);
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
          person_id: s.person_id,
          suggested_name: s.suggested_name,
          suggestion_evidence: s.suggestion_evidence,
        })),
        summary: content.summary
          ? {
              version: content.summary.version,
              tldr: content.summary.tldr,
              // Stored inert by the summary's checks; one stored before
              // that is made inert here (a second pass changes nothing).
              markdown: inertMarkdown(content.summary.markdown),
            }
          : null,
        // Mic echoes of the system track are left out: the Mac app hides
        // them, and they only add size. What is left is bounded by the
        // 4-hour recording cap (MAX_RECORDING_MS): even a turn every 2 s is
        // 7,200 segments, about 1 to 2 MB, by arithmetic. The field stays,
        // always false, for clients that read it.
        segments: content.segments
          .filter((s) => !s.bleed_suppressed)
          .map((s) => ({
            seq: s.seq,
            speaker_id: s.speaker_id,
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            text: s.text,
            bleed_suppressed: false,
          })),
      };
    },

    async settings(): Promise<Settings> {
      const row = (
        await db.query<{
          test: boolean;
          default_audio_retention: AudioRetention | null;
          mcp_transcripts_enabled: boolean | null;
          byok_stt_provider: string | null;
          byok_stt_model: string | null;
          voice_test_enabled: boolean | null;
        }>(sql`SELECT u.test_account AS test,a.default_audio_retention,a.mcp_transcripts_enabled,a.byok_stt_provider,a.byok_stt_model,a.voice_test_enabled
          FROM users u LEFT JOIN voice_accounts a ON a.user_id=u.id WHERE u.id=${userId} AND u.status='active'`)
      )[0];
      if (!row) throw accountUnavailable();
      return {
        default_audio_retention: row.default_audio_retention ?? "keep",
        mcp_transcripts_enabled: row.mcp_transcripts_enabled ?? true,
        byok_stt_provider: row.byok_stt_provider,
        byok_stt_model: row.byok_stt_model,
        quota: await readQuota(
          db,
          userId,
          row.test,
          row.voice_test_enabled ?? false,
        ),
      };
    },

    async updateSettings(change: {
      default_audio_retention?: AudioRetention;
      mcp_transcripts_enabled?: boolean;
      byok_stt_provider?: string | null;
      byok_stt_model?: string | null;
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
        if (change.byok_stt_provider !== undefined)
          sets.push(sql`byok_stt_provider=${change.byok_stt_provider}`);
        if (change.byok_stt_model !== undefined)
          sets.push(sql`byok_stt_model=${change.byok_stt_model}`);
        await tx.query(
          sql`UPDATE voice_accounts SET ${sql.join(sets, sql`,`)} WHERE user_id=${userId}`,
        );
      });
      return store.settings();
    },

    /** The account's active provider keys: never a key or its ciphertext. */
    async byokKeys(): Promise<ByokKeyInfo[]> {
      return (
        await db.query<{
          provider: string;
          key_version: number;
          last4: string;
          created_at: Date | string;
        }>(
          sql`SELECT provider,key_version,last4,created_at FROM voice_byok_keys WHERE user_id=${userId} AND revoked_at IS NULL ORDER BY provider,key_version`,
        )
      ).map((k) => ({
        provider: k.provider,
        key_version: Number(k.key_version),
        last4: k.last4,
        created_at: new Date(k.created_at).toISOString(),
      }));
    },

    /** Stores a new version of the provider's key, sealed by `seal` for that
     * version, and revokes the older ones. Only its last 4 come back. */
    async saveByokKey(
      provider: string,
      seal: (keyVersion: number) => Promise<SealedKey>,
    ): Promise<ByokKeyInfo> {
      const current = (
        await db.query<{ v: number | null }>(
          sql`SELECT max(key_version) AS v FROM voice_byok_keys WHERE user_id=${userId} AND provider=${provider}`,
        )
      )[0];
      const version = Number(current?.v ?? 0) + 1;
      // Sealed before the lock is taken: Cloud KMS is a network call.
      const sealed = await seal(version);
      return db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const row = (
          await tx.query<{
            created_at: Date | string;
          }>(sql`INSERT INTO voice_byok_keys(user_id,provider,key_version,wrapped_dek,ciphertext,nonce,last4)
            VALUES(${userId},${provider},${version},${Buffer.from(sealed.wrappedDek)},${Buffer.from(sealed.ciphertext)},${Buffer.from(sealed.nonce)},${sealed.last4})
            ON CONFLICT DO NOTHING RETURNING created_at`)
        )[0];
        if (!row)
          throw conflict(
            "key_changed",
            "The key changed meanwhile. Try again.",
          );
        await tx.query(
          sql`UPDATE voice_byok_keys SET revoked_at=now() WHERE user_id=${userId} AND provider=${provider} AND key_version<${version} AND revoked_at IS NULL`,
        );
        return {
          provider,
          key_version: version,
          last4: sealed.last4,
          created_at: new Date(row.created_at).toISOString(),
        };
      });
    },

    /** Revokes every version of the provider's key; true when one was active. */
    async revokeByokKey(provider: string) {
      return db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const revoked = await tx.query(
          sql`UPDATE voice_byok_keys SET revoked_at=now() WHERE user_id=${userId} AND provider=${provider} AND revoked_at IS NULL RETURNING key_version`,
        );
        await tx.query(
          sql`UPDATE voice_accounts SET byok_stt_provider=NULL,byok_stt_model=NULL,updated_at=now() WHERE user_id=${userId} AND byok_stt_provider=${provider}`,
        );
        return revoked.length > 0;
      });
    },
  };
  return store;
}
export type VoiceStore = ReturnType<typeof voiceStore>;

/** A stage the worker holds: the recording as leased and the fence that
 * every write of the stage's result must still match. */
export interface Lease {
  userId: string;
  recordingId: string;
  leaseId: string;
  stageVersion: number;
  recording: RecordingRow;
  attempts: number;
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
  /** The longest track's provider-counted seconds; recorded seconds settle
   * on it, at most what was reserved. */
  billed_seconds: number;
  /** Gemini audio seconds this run paid for, both tracks and window overlaps
   * included; a window kept from an earlier try costs none. */
  gemini_seconds: number;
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
     * version moved on), the recording or account is gone or closing, or
     * another worker holds an unexpired lease; a stage past its attempts is
     * failed here and answered as such, with the code it records. */
    async acquire(
      stage: "transcribe" | "summarize",
      task: { user_id: string; recording_id: string; stage_version: number },
    ): Promise<{ lease: Lease } | { skip: string; failed?: string }> {
      return db.transaction(async (tx) => {
        const locked = await lockIfLive(tx, task.user_id);
        if (!locked) return { skip: "account_unavailable" };
        const row = (
          await tx.query(
            sql`SELECT ${RECORDING_COLUMNS},(lease_expires_at IS NULL OR lease_expires_at<now()) AS free FROM voice_recordings WHERE user_id=${task.user_id} AND id=${task.recording_id} FOR UPDATE`,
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
        // Waiting for a slow round: the reaper requeues it when due.
        if (recording.retry_at !== null) return { skip: "waiting" };
        let attempts: number;
        if (stage === "transcribe") {
          // At the fair-use cap (or with no allowance left) no try starts:
          // the recording waits in quota_paused, its audio kept, as finalize
          // and the person's Retry decide, and they admit it again. Its
          // reservation goes back (admitting reserves anew) and its paused
          // time starts now.
          const quota = await readQuota(
            tx,
            task.user_id,
            locked.testAccount,
            locked.account.voice_test_enabled,
          );
          if (await atFairUseCap(tx, task.user_id, quota)) {
            await tx.query(
              sql`UPDATE voice_usage_reservations SET reserved_seconds=0,settled_at=now() WHERE recording_id=${task.recording_id} AND user_id=${task.user_id} AND settled_at IS NULL`,
            );
            await touch(
              tx,
              task.user_id,
              task.recording_id,
              sql`status='quota_paused',lease_id=NULL,lease_expires_at=NULL,enqueued_at=NULL,retry_at=NULL,retry_round=0,transcribe_attempts=0,error_code=NULL,finalized_at=now()`,
            );
            return { skip: "quota_paused" };
          }
          // voice_stt_jobs.attempts keeps the lifetime count; the round's
          // tries are the recording's.
          await tx.query(
            sql`UPDATE voice_stt_jobs SET attempts=attempts+1,status='processing',updated_at=now() WHERE user_id=${task.user_id} AND recording_id=${task.recording_id}`,
          );
          attempts = recording.transcribe_attempts + 1;
          if (attempts > MAX_TRANSCRIBE_ATTEMPTS) {
            await failTranscription(tx, task.user_id, task.recording_id);
            return { skip: "failed", failed: "transcribe_attempts" };
          }
        } else {
          attempts = recording.summarize_attempts + 1;
          if (attempts > MAX_SUMMARIZE_ATTEMPTS) {
            await touch(
              tx,
              task.user_id,
              task.recording_id,
              sql`status='summary_failed',lease_id=NULL,lease_expires_at=NULL,error_code='summary_attempts'`,
            );
            return { skip: "failed", failed: "summary_attempts" };
          }
        }
        const leaseId = crypto.randomUUID();
        if (stage === "summarize" && recording.status !== "summarizing")
          await touch(
            tx,
            task.user_id,
            task.recording_id,
            sql`status='summarizing'`,
          );
        await tx.query(
          sql`UPDATE voice_recordings SET lease_id=${leaseId},lease_expires_at=now()+make_interval(secs=>${LEASE_SECONDS}),updated_at=now(),${stage === "summarize" ? sql`summarize_attempts=summarize_attempts+1` : sql`transcribe_attempts=transcribe_attempts+1`} WHERE user_id=${task.user_id} AND id=${task.recording_id}`,
        );
        return {
          lease: {
            userId: task.user_id,
            recordingId: task.recording_id,
            leaseId,
            stageVersion: task.stage_version,
            recording,
            attempts,
          },
        };
      });
    },

    /** Stores a transcript under its lease: speakers, segments and chunks,
     * the reservation settled on the provider's count, the recording
     * transcript_ready with a new stage version for its summary. Null, with
     * nothing written, when the lease no longer holds (deleted, account
     * closing or erased, or a newer stage). */
    async publishTranscript(
      lease: Lease,
      result: TranscriptResult,
      uncountedSeconds = 0,
    ) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, lease.userId))) return null;
        // Paid seconds whose usage write failed are counted here, before
        // the fence, so they count even when the publish is discarded.
        await addGeminiSeconds(
          tx,
          lease.userId,
          lease.recordingId,
          uncountedSeconds,
        );
        const row = await fenced(tx, lease);
        if (!row) return null;
        const ids = new Map(
          result.speakers.map((s) => [s.key, crypto.randomUUID()]),
        );
        await tx.query(
          sql`DELETE FROM voice_speakers WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId}`,
        );
        if (result.speakers.length)
          await tx.query(sql`INSERT INTO voice_speakers(id,user_id,recording_id,raw_label,role)
            SELECT x.id,${lease.userId},${lease.recordingId}::uuid,x.raw_label,x.role
            FROM jsonb_to_recordset(${JSON.stringify(result.speakers.map((s) => ({ id: ids.get(s.key), raw_label: s.raw_label, role: s.role })))}::jsonb) AS x(id uuid,raw_label text,role text)`);
        const segments = result.segments.filter((s) => s.text.trim());
        if (segments.length)
          await tx.query(sql`INSERT INTO voice_segments(user_id,recording_id,speaker_id,seq,start_ms,end_ms,text,bleed_suppressed)
            SELECT ${lease.userId},${lease.recordingId}::uuid,x.speaker_id,x.seq,x.start_ms,x.end_ms,x.text,x.bleed_suppressed
            FROM jsonb_to_recordset(${JSON.stringify(
              segments.map((s, seq) => ({
                speaker_id: ids.get(s.speaker),
                seq,
                start_ms: Math.max(0, Math.round(s.start_ms)),
                end_ms: Math.max(Math.round(s.start_ms), Math.round(s.end_ms)),
                text: s.text,
                bleed_suppressed: s.bleed_suppressed,
              })),
            )}::jsonb) AS x(speaker_id uuid,seq int,start_ms int,end_ms int,text text,bleed_suppressed boolean)`);
        await rebuildChunks(tx, lease.userId, lease.recordingId);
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
        await tx.query(
          sql`UPDATE voice_stt_jobs SET status='completed',lease_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId}`,
        );
        const stage = lease.stageVersion + 1;
        await touch(
          tx,
          lease.userId,
          lease.recordingId,
          sql`status='transcript_ready',stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,enqueued_at=NULL,error_code=NULL,retry_round=0,retry_at=NULL,summarize_attempts=0`,
        );
        return { stage_version: stage, recording: row };
      });
    },

    /** The leased recording's speakers and segments, for its summary. */
    content: (lease: Lease) =>
      recordingContent(db, lease.userId, lease.recordingId),

    /** Stores a summary under its lease as the current one, retitles the
     * recording unless the person titled it, keeps speaker suggestions,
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
        await tx.query(
          sql`UPDATE voice_summaries SET is_current=false WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId} AND is_current`,
        );
        await tx.query(sql`INSERT INTO voice_summaries(user_id,recording_id,version,model,is_current,markdown,structured_json)
          VALUES(${lease.userId},${lease.recordingId},${Number(next.v)},${model},true,${summary.markdown},
            ${JSON.stringify({ title: summary.title, tldr: summary.tldr, speaker_suggestions: summary.speakerSuggestions })}::jsonb)`);
        for (const s of summary.speakerSuggestions)
          await tx.query(
            sql`UPDATE voice_speakers SET suggested_name=${s.name},suggestion_evidence=${s.evidence} WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId} AND id=${s.speakerId}`,
          );
        await rebuildChunks(tx, lease.userId, lease.recordingId);
        await touch(
          tx,
          lease.userId,
          lease.recordingId,
          sql`status='ready',lease_id=NULL,lease_expires_at=NULL,error_code=NULL${row.title_source === "user" ? sql`` : sql`,title=${summary.title},title_source='ai'`}`,
        );
        return true;
      });
    },

    /** Ends a stage that did not finish. `retry`: the lease is let go for
     * Cloud Tasks to try again, so the stage counts as queued from now.
     * Otherwise transcription fails (its seconds go back) or the summary
     * fails once its attempts are used, the transcript staying readable.
     * Paid seconds whose usage write failed are counted first, whatever the
     * outcome. Answers whether it wrote: not when the lease no longer holds
     * or the account is gone or closing. */
    async release(
      lease: Lease,
      stage: "transcribe" | "summarize",
      outcome: "retry" | "exhausted" | "failed",
      code: string,
      uncountedSeconds = 0,
    ): Promise<"retry" | "waiting" | "failed" | null> {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, lease.userId))) return null;
        await addGeminiSeconds(
          tx,
          lease.userId,
          lease.recordingId,
          uncountedSeconds,
        );
        const row = await fenced(tx, lease);
        if (!row) return null;
        if (outcome === "retry") {
          await tx.query(
            sql`UPDATE voice_recordings SET lease_id=NULL,lease_expires_at=NULL,enqueued_at=now(),error_code=${code},updated_at=now() WHERE user_id=${lease.userId} AND id=${lease.recordingId}`,
          );
          return "retry";
        }
        // Fast tries used on an error that may pass: wait for the next slow
        // round, status unchanged (nothing for a sync to show), its tries
        // counted afresh.
        const wait = SLOW_RETRY_SECONDS[row.retry_round];
        if (outcome === "exhausted" && wait !== undefined) {
          await tx.query(
            sql`UPDATE voice_recordings SET lease_id=NULL,lease_expires_at=NULL,enqueued_at=NULL,retry_round=retry_round+1,retry_at=now()+make_interval(secs=>${wait}),${stage === "transcribe" ? sql`transcribe_attempts=0` : sql`summarize_attempts=0`},error_code=${code},updated_at=now() WHERE user_id=${lease.userId} AND id=${lease.recordingId}`,
          );
          return "waiting";
        }
        if (stage === "transcribe")
          await failTranscription(tx, lease.userId, lease.recordingId, code);
        else
          await touch(
            tx,
            lease.userId,
            lease.recordingId,
            sql`status='summary_failed',lease_id=NULL,lease_expires_at=NULL,error_code=${code}`,
          );
        return "failed";
      });
    },

    /** Whether the lease still holds: the recording live on this lease and
     * version, the lease unexpired, the account active and not deleting.
     * Checked before every provider call and window write. */
    async leaseActive(lease: Lease) {
      const rows = await db.query(
        sql`SELECT 1 FROM voice_recordings r JOIN users u ON u.id=r.user_id JOIN voice_accounts a ON a.user_id=r.user_id
          WHERE r.user_id=${lease.userId} AND r.id=${lease.recordingId} AND r.lease_id=${lease.leaseId} AND r.stage_version=${lease.stageVersion}
          AND r.deleted_at IS NULL AND r.lease_expires_at>now() AND u.status='active' AND NOT a.deleting`,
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

    /** Forgets a live recording's audio once every object under its
     * prefixes was confirmed deleted. */
    async clearAudio(userId: string, recordingId: string) {
      await db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, userId))) return;
        await tx.query(
          sql`UPDATE voice_recordings SET audio_tracks=NULL,storage_cleared_at=now(),updated_at=now() WHERE user_id=${userId} AND id=${recordingId} AND deleted_at IS NULL`,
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
     * publishes and no request writes from here on, and returns the upload
     * sessions still open. The sessions stay recorded until
     * clearUploadSessions, after every abort succeeded, so a failed abort is
     * retried. Works on a closed account; nothing when the account is
     * already gone. */
    async markDeleting(userId: string) {
      return db.transaction(async (tx) => {
        const user = await tx.query(
          sql`SELECT 1 FROM users WHERE id=${userId} FOR NO KEY UPDATE`,
        );
        if (!user.length) return { sessions: [] as string[] };
        await tx.query(
          sql`INSERT INTO voice_accounts(user_id,deleting) VALUES(${userId},true) ON CONFLICT DO NOTHING`,
        );
        await tx.query(
          sql`SELECT 1 FROM voice_accounts WHERE user_id=${userId} FOR UPDATE`,
        );
        await tx.query(
          sql`UPDATE voice_accounts SET deleting=true,updated_at=now() WHERE user_id=${userId}`,
        );
        const rows = await tx.query<{
          upload_sessions: UploadSession[] | null;
        }>(
          sql`SELECT upload_sessions FROM voice_recordings WHERE user_id=${userId} AND upload_sessions IS NOT NULL`,
        );
        await tx.query(
          sql`UPDATE voice_recordings SET lease_id=NULL,lease_expires_at=NULL,stage_version=stage_version+1,updated_at=now() WHERE user_id=${userId}`,
        );
        return {
          sessions: rows.flatMap((r) => sessionUris(r.upload_sessions)),
        };
      });
    },

    /** Forgets a deleting account's upload sessions once all were ended. */
    async clearUploadSessions(userId: string) {
      await db.query(
        sql`UPDATE voice_recordings SET upload_sessions=NULL,updated_at=now() WHERE user_id=${userId} AND upload_sessions IS NOT NULL`,
      );
    },

    /** Recordings a stage lost (STALLED): a lease past its expiry, an
     * enqueue not on record after ENQUEUE_GRACE_SECONDS, or a stage queued
     * and never leased for QUEUED_WAIT_SECONDS. Only active accounts not
     * being deleted, so closed ones never fill the batch. */
    async stalled(limit: number) {
      return db.query<{
        user_id: string;
        id: string;
        status: RecordingStatus;
        stage_version: number;
      }>(sql`SELECT r.user_id,r.id,r.status,r.stage_version FROM voice_recordings r
        JOIN users u ON u.id=r.user_id JOIN voice_accounts a ON a.user_id=r.user_id
        WHERE ${STALLED} AND u.status='active' AND NOT coalesce(a.deleting,false)
        ORDER BY r.updated_at LIMIT ${limit}`);
    },

    /** Requeues one stalled stage under a new version (a slow round now due
     * among them), or fails it once its round's tries are used. Answers what to enqueue, or which stage it failed
     * and the code recorded, or null when it left the row alone. */
    async reap(row: { user_id: string; id: string; stage_version: number }) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, row.user_id))) return null;
        // Every stalled condition again, under the row lock: a stage that
        // leased or finished meanwhile is left alone.
        const current = (
          await tx.query(
            sql`SELECT ${RECORDING_COLUMNS} FROM voice_recordings r WHERE user_id=${row.user_id} AND id=${row.id} AND stage_version=${row.stage_version} AND ${STALLED} FOR UPDATE`,
          )
        )[0];
        if (!current) return null;
        const recording = asRecording(current);
        const stage =
          recording.status === "transcribing" ? "transcribe" : "summarize";
        // A lease or task lost after the round's last try fails the stage:
        // a stage that keeps dying (a file that runs the worker out of
        // memory) is not given slow rounds, which only errors that may
        // pass earn. A slow round now due had its tries reset when it began
        // to wait, so it is requeued.
        const used =
          stage === "transcribe"
            ? recording.transcribe_attempts >= MAX_TRANSCRIBE_ATTEMPTS
            : recording.summarize_attempts >= MAX_SUMMARIZE_ATTEMPTS;
        if (used && stage === "transcribe") {
          await failTranscription(tx, row.user_id, row.id, "stalled");
          return { failed: "transcribe" as const, reason: "stalled" };
        }
        if (used) {
          await touch(
            tx,
            row.user_id,
            row.id,
            sql`status='summary_failed',lease_id=NULL,lease_expires_at=NULL,error_code='stalled'`,
          );
          return { failed: "summarize" as const, reason: "stalled" };
        }
        const version = recording.stage_version + 1;
        await tx.query(
          sql`UPDATE voice_recordings SET stage_version=${version},lease_id=NULL,lease_expires_at=NULL,enqueued_at=NULL,retry_at=NULL,updated_at=now() WHERE user_id=${row.user_id} AND id=${row.id}`,
        );
        return {
          stage: stage as "transcribe" | "summarize",
          task: {
            user_id: row.user_id,
            recording_id: row.id,
            stage_version: version,
          },
        };
      });
    },

    /** Notes that a stage task was enqueued (enqueued_at). */
    markEnqueued: (task: {
      user_id: string;
      recording_id: string;
      stage_version: number;
    }) => markEnqueued(db, task.user_id, task.recording_id, task.stage_version),

    /** Uploads left unfinished over STALE_UPLOAD_HOURS, of active
     * accounts not being deleted. */
    async staleUploads(limit: number) {
      return db.query<{ user_id: string; id: string }>(
        sql`SELECT r.user_id,r.id FROM voice_recordings r
          JOIN users u ON u.id=r.user_id JOIN voice_accounts a ON a.user_id=r.user_id
          WHERE r.deleted_at IS NULL AND r.status='uploading' AND r.updated_at<now()-make_interval(hours=>${STALE_UPLOAD_HOURS})
          AND u.status='active' AND NOT coalesce(a.deleting,false)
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
     * accounts not being deleted (a deletion's purge clears the rest). */
    async pendingClears(limit: number) {
      return (
        await db.query<{
          user_id: string;
          id: string;
          upload_sessions: UploadSession[] | null;
        }>(
          sql`SELECT r.user_id,r.id,r.upload_sessions FROM voice_recordings r
            JOIN users u ON u.id=r.user_id JOIN voice_accounts a ON a.user_id=r.user_id
            WHERE r.deleted_at IS NOT NULL AND r.storage_cleared_at IS NULL
            AND u.status='active' AND NOT coalesce(a.deleting,false)
            ORDER BY r.deleted_at LIMIT ${limit}`,
        )
      ).map((r) => ({ ...r, sessions: sessionUris(r.upload_sessions) }));
    },

    /** Recordings whose audio is due to go under its retention, each mode
     * its own query so each walks its partial index in order and stops at
     * the limit: delete_after_stt audio a transcribe could not clear
     * (readable) or of a recording failed FAILED_AUDIO_DAYS ago, then 30d
     * audio of a readable or failed recording 30 days past finalize. */
    async retentionDue(limit: number) {
      const afterStt = await db.query<{ user_id: string; id: string }>(
        sql`SELECT r.user_id,r.id FROM voice_recordings r
          JOIN users u ON u.id=r.user_id JOIN voice_accounts a ON a.user_id=r.user_id
          WHERE r.deleted_at IS NULL AND r.audio_tracks IS NOT NULL AND r.storage_cleared_at IS NULL
          AND r.audio_retention='delete_after_stt'
          AND (r.status IN ('transcript_ready','summarizing','ready','summary_failed')
            OR (r.status='failed' AND r.updated_at<now()-make_interval(days=>${FAILED_AUDIO_DAYS})))
          AND u.status='active' AND NOT coalesce(a.deleting,false)
          ORDER BY r.updated_at LIMIT ${limit}`,
      );
      const thirtyDays = await db.query<{ user_id: string; id: string }>(
        sql`SELECT r.user_id,r.id FROM voice_recordings r
          JOIN users u ON u.id=r.user_id JOIN voice_accounts a ON a.user_id=r.user_id
          WHERE r.deleted_at IS NULL AND r.audio_tracks IS NOT NULL AND r.storage_cleared_at IS NULL
          AND r.audio_retention='30d'
          AND r.status IN ('transcript_ready','summarizing','ready','summary_failed','failed')
          AND r.finalized_at<now()-interval '30 days'
          AND u.status='active' AND NOT coalesce(a.deleting,false)
          ORDER BY r.finalized_at LIMIT ${limit - afterStt.length}`,
      );
      return [...afterStt, ...thirtyDays];
    },

    /** Recordings paused over quota PAUSED_AUDIO_DAYS past finalize, of
     * active accounts not being deleted: their audio goes, then expirePaused
     * ends them. */
    async pausedExpired(limit: number) {
      return db.query<{ user_id: string; id: string }>(
        sql`SELECT r.user_id,r.id FROM voice_recordings r
          JOIN users u ON u.id=r.user_id JOIN voice_accounts a ON a.user_id=r.user_id
          WHERE r.deleted_at IS NULL AND r.status='quota_paused'
          AND r.finalized_at<now()-make_interval(days=>${PAUSED_AUDIO_DAYS})
          AND u.status='active' AND NOT coalesce(a.deleting,false)
          ORDER BY r.finalized_at LIMIT ${limit}`,
      );
    },

    /** Ends a recording paused past PAUSED_AUDIO_DAYS whose audio is gone:
     * failed with quota_expired, as a sync shows it. False when it moved on
     * or its audio is still recorded. */
    async expirePaused(row: { user_id: string; id: string }) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, row.user_id))) return false;
        const current = await tx.query(
          sql`SELECT 1 FROM voice_recordings WHERE user_id=${row.user_id} AND id=${row.id} AND deleted_at IS NULL
            AND status='quota_paused' AND audio_tracks IS NULL
            AND finalized_at<now()-make_interval(days=>${PAUSED_AUDIO_DAYS}) FOR UPDATE`,
        );
        if (!current.length) return false;
        await touch(
          tx,
          row.user_id,
          row.id,
          sql`status='failed',error_code='quota_expired'`,
        );
        return true;
      });
    },

    /** Where the orphan sweep resumes: the last audio/ object name a pass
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
     * not being deleted: their audio/ objects are not orphans. */
    async liveRecordings(pairs: { user_id: string; id: string }[]) {
      if (!pairs.length) return new Set<string>();
      const rows = await db.query<{ user_id: string; id: string }>(
        sql`SELECT r.user_id,r.id FROM voice_recordings r
          JOIN users u ON u.id=r.user_id JOIN voice_accounts a ON a.user_id=r.user_id
          JOIN jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS x(user_id text,id uuid) ON x.user_id=r.user_id AND x.id=r.id
          WHERE r.deleted_at IS NULL AND u.status='active' AND NOT coalesce(a.deleting,false)`,
      );
      return new Set(rows.map((r) => `${r.user_id}/${r.id}`));
    },
  };
}

/** A stage the reaper may requeue, for the recording aliased r: live, in a
 * stage, and either leased past its expiry (its worker died), or not leased
 * and either due for its slow round (retry_at), or, not waiting for one,
 * never known to be queued for ENQUEUE_GRACE_SECONDS (the enqueue was lost)
 * or queued for QUEUED_WAIT_SECONDS (the task was). A stage only waiting its
 * turn in the queue, or its slow round, is left alone. */
const STALLED = sql`r.deleted_at IS NULL AND r.status IN ('transcribing','transcript_ready','summarizing')
  AND ((r.lease_id IS NOT NULL AND r.lease_expires_at<now())
    OR (r.lease_id IS NULL AND r.retry_at<=now())
    OR (r.lease_id IS NULL AND r.retry_at IS NULL AND r.enqueued_at IS NULL AND r.updated_at<now()-make_interval(secs=>${ENQUEUE_GRACE_SECONDS}))
    OR (r.lease_id IS NULL AND r.retry_at IS NULL AND r.enqueued_at<now()-make_interval(secs=>${QUEUED_WAIT_SECONDS})))`;
export type VoiceWorkerStore = ReturnType<typeof voiceWorkerStore>;

/** Records that the enqueue of a recording's stage version succeeded, if
 * that version is still current. */
async function markEnqueued(
  db: StoreSession,
  userId: string,
  recordingId: string,
  stageVersion: number,
) {
  await db.query(
    sql`UPDATE voice_recordings SET enqueued_at=now() WHERE user_id=${userId} AND id=${recordingId} AND stage_version=${stageVersion} AND deleted_at IS NULL`,
  );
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
  code = "transcribe_attempts",
) {
  await tx.query(
    sql`UPDATE voice_usage_reservations SET reserved_seconds=0,settled_at=now() WHERE recording_id=${recordingId} AND user_id=${userId} AND settled_at IS NULL`,
  );
  await tx.query(
    sql`UPDATE voice_stt_jobs SET status='failed',lease_id=NULL,lease_expires_at=NULL,error_code=${code},updated_at=now() WHERE user_id=${userId} AND recording_id=${recordingId}`,
  );
  await touch(
    tx,
    userId,
    recordingId,
    sql`status='failed',lease_id=NULL,lease_expires_at=NULL,error_code=${code}`,
  );
}
