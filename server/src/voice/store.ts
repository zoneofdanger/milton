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
  renderRecordingMarkdown,
} from "@milton/voice/markdown";
import {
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
  audio_tracks: AudioTrack[] | null;
  upload_sessions: UploadSession[] | null;
  duration_ms: number | null;
  recorded_at: Date;
  error_code: string | null;
  deleted_at: Date | null;
  updated_at: Date;
}
export interface Quota {
  allowed_seconds: number;
  used_seconds: number;
  reserved_seconds: number;
  remaining_seconds: number;
  period_key: string | null;
}

/** Transcription tried this many times (Cloud Tasks retries and reaped
 * leases together) before the recording is failed. */
export const MAX_TRANSCRIBE_ATTEMPTS = 3;
/** A stage's lease: Cloud Run's 900 s request timeout plus a margin, so a
 * lease outlives the request holding it. */
export const LEASE_SECONDS = 960;
/** Audio paused over quota is kept this long for a retry, then deleted. */
export const QUOTA_PAUSED_DAYS = 14;
/** Readable statuses: the transcript is stored and may be shown. */
export const READABLE: readonly RecordingStatus[] = [
  "transcript_ready",
  "summarizing",
  "ready",
  "summary_failed",
];

const RECORDING_COLUMNS = sql`id,user_id,sync_seq,title,title_source,capture_mode,space,audio_retention,status,stage_version,lease_id,summarize_attempts,audio_tracks,upload_sessions,duration_ms,recorded_at,error_code,deleted_at,updated_at`;
const asRecording = (row: Record<string, unknown>): RecordingRow => ({
  ...(row as unknown as RecordingRow),
  sync_seq: Number(row.sync_seq),
  stage_version: Number(row.stage_version),
  summarize_attempts: Number(row.summarize_attempts),
  duration_ms: row.duration_ms === null ? null : Number(row.duration_ms),
  recorded_at: new Date(row.recorded_at as string),
  updated_at: new Date(row.updated_at as string),
  deleted_at: row.deleted_at ? new Date(row.deleted_at as string) : null,
});

export const notFound = () =>
  new StoreError("not_found", "No such recording.", 404);
const conflict = (code: string, message: string) =>
  new StoreError(code, message, 409);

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

/** A recording's speakers, segments in order and current summary. */
export async function recordingContent(
  db: StoreSession,
  userId: string,
  recordingId: string,
) {
  const [speakers, segments, summaries] = [
    await db.query<SpeakerRow>(
      sql`SELECT id,raw_label,display_name,suggested_name,suggestion_evidence,role,person_id FROM voice_speakers WHERE user_id=${userId} AND recording_id=${recordingId} ORDER BY raw_label`,
    ),
    await db.query<SegmentRow>(
      sql`SELECT speaker_id,seq,start_ms,end_ms,text,bleed_suppressed FROM voice_segments WHERE user_id=${userId} AND recording_id=${recordingId} ORDER BY seq`,
    ),
    await db.query<SummaryRow>(
      sql`SELECT version,markdown,structured_json->>'tldr' AS tldr,model,created_at FROM voice_summaries WHERE user_id=${userId} AND recording_id=${recordingId} AND is_current`,
    ),
  ];
  return { speakers, segments, summary: summaries[0] };
}

/** The recording's synced Markdown file. */
export async function renderRecording(
  db: StoreSession,
  recording: RecordingRow,
) {
  const { speakers, segments, summary } = await recordingContent(
    db,
    recording.user_id,
    recording.id,
  );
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
          if (existing.status !== "uploading" || existing.deleted_at)
            throw conflict(
              "recording_exists",
              "This recording was already uploaded.",
            );
          return { recording: existing, created: false, quota };
        }
        const seq = await nextSyncSeq(tx, userId);
        const inserted =
          await tx.query(sql`INSERT INTO voice_recordings(id,user_id,sync_seq,title,title_source,capture_mode,space,audio_retention,status,recorded_at,time_anchors,upload_sessions)
          VALUES(${input.id},${userId},${seq},${input.title ?? null},${input.title ? "user" : null},${input.capture_mode},${input.space ?? null},
            ${input.audio_retention ?? account.default_audio_retention},'uploading',${input.recorded_at.toISOString()},
            ${input.time_anchors === undefined ? null : JSON.stringify(input.time_anchors)}::jsonb,${JSON.stringify(input.tracks)}::jsonb)
          ON CONFLICT (id) DO NOTHING RETURNING id`);
        // Another account holds this id: the same answer as a used one.
        if (!inserted.length)
          throw conflict(
            "recording_exists",
            "This recording was already uploaded.",
          );
        return {
          recording: (await mine(tx, input.id))!,
          created: true,
          quota,
        };
      });
    },

    /** Records the upload sessions made for a waiting recording. */
    async saveUploadSessions(id: string, sessions: UploadSession[]) {
      await db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        await tx.query(
          sql`UPDATE voice_recordings SET upload_sessions=${JSON.stringify(sessions)}::jsonb,updated_at=now() WHERE user_id=${userId} AND id=${id} AND status='uploading' AND deleted_at IS NULL`,
        );
      });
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
        const audio = tracks ?? row.audio_tracks;
        if (!audio?.length)
          throw conflict("upload_incomplete", "The upload is not complete.");
        const durationMs = Math.max(...audio.map((t) => t.duration_ms));
        const seconds = Math.ceil(durationMs / 1000);
        if (!quota.period_key || quota.remaining_seconds < seconds) {
          await touch(
            tx,
            userId,
            id,
            sql`status='quota_paused',audio_tracks=${JSON.stringify(audio)}::jsonb,upload_sessions=NULL,duration_ms=${durationMs},error_code=NULL`,
          );
          return {
            status: "quota_paused" as const,
            stage_version: row.stage_version,
            remaining_seconds: quota.remaining_seconds,
            queued: false,
          };
        }
        await tx.query(sql`INSERT INTO voice_usage_reservations(recording_id,user_id,period_key,reserved_seconds)
          VALUES(${id},${userId},${quota.period_key},${seconds}) ON CONFLICT (recording_id) DO NOTHING`);
        for (const track of audio)
          await tx.query(sql`INSERT INTO voice_stt_jobs(user_id,recording_id,track_role,provider,status)
            VALUES(${userId},${id},${track.role},'gemini','queued') ON CONFLICT (user_id,recording_id,track_role) DO NOTHING`);
        const stage = row.stage_version + 1;
        await touch(
          tx,
          userId,
          id,
          sql`status='transcribing',stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,audio_tracks=${JSON.stringify(audio)}::jsonb,upload_sessions=NULL,duration_ms=${durationMs},error_code=NULL`,
        );
        return {
          status: "transcribing" as const,
          stage_version: stage,
          remaining_seconds: quota.remaining_seconds - seconds,
          queued: true,
        };
      });
    },

    /** Tombstones a recording and removes its words, keeping only what a
     * sync needs to delete it too. Returns the recording as it was, for its
     * storage to be cleared; undefined when it was already gone. With
     * `uploading`, only a recording not yet transcribed (a cancel). */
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
        await touch(
          tx,
          userId,
          id,
          sql`deleted_at=now(),title=NULL,title_source=NULL,space=NULL,time_anchors=NULL,audio_tracks=NULL,upload_sessions=NULL,lease_id=NULL,lease_expires_at=NULL,stage_version=stage_version+1`,
        );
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

    /** Queues another summary, within MAX_SUMMARIZE_ATTEMPTS per recording. */
    async resummarize(id: string) {
      return db.transaction(async (tx) => {
        await lockVoiceAccount(tx, userId);
        const row = await live(tx, id, true);
        if (row.status !== "ready" && row.status !== "summary_failed")
          throw conflict(
            "not_ready",
            "This recording is still being transcribed or summarized.",
          );
        if (row.summarize_attempts >= MAX_SUMMARIZE_ATTEMPTS)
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
          sql`status='summarizing',stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,error_code=NULL`,
        );
        return { stage_version: stage };
      });
    },

    /** Changes since `afterSeq`, oldest first: each recording as it is now
     * (with its Markdown once its transcript is readable) or its tombstone. */
    async sync(afterSeq: number, limit: number, maxBytes = 8 * 1024 * 1024) {
      const rows = (
        await db.query(
          sql`SELECT ${RECORDING_COLUMNS} FROM voice_recordings WHERE user_id=${userId} AND sync_seq>${afterSeq} ORDER BY sync_seq LIMIT ${limit + 1}`,
        )
      ).map(asRecording);
      const items: SyncItem[] = [];
      let bytes = 0;
      for (const row of rows.slice(0, limit)) {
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
                ? { markdown: await renderRecording(db, row) }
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
    async detail(id: string) {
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
              markdown: content.summary.markdown,
            }
          : null,
        segments: content.segments.map((s) => ({
          seq: s.seq,
          speaker_id: s.speaker_id,
          start_ms: s.start_ms,
          end_ms: s.end_ms,
          text: s.text,
          bleed_suppressed: s.bleed_suppressed,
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
  /** All Gemini audio seconds, both tracks and window overlaps included. */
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
     * failed here and answered as such. */
    async acquire(
      stage: "transcribe" | "summarize",
      task: { user_id: string; recording_id: string; stage_version: number },
    ): Promise<{ lease: Lease } | { skip: string }> {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, task.user_id)))
          return { skip: "account_unavailable" };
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
        let attempts: number;
        if (stage === "transcribe") {
          const jobs = await tx.query<{ attempts: number }>(
            sql`UPDATE voice_stt_jobs SET attempts=attempts+1,status='processing',updated_at=now() WHERE user_id=${task.user_id} AND recording_id=${task.recording_id} RETURNING attempts`,
          );
          attempts = Math.max(0, ...jobs.map((j) => Number(j.attempts)));
          if (attempts > MAX_TRANSCRIBE_ATTEMPTS) {
            await failTranscription(tx, task.user_id, task.recording_id);
            return { skip: "failed" };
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
            return { skip: "failed" };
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
          sql`UPDATE voice_recordings SET lease_id=${leaseId},lease_expires_at=now()+make_interval(secs=>${LEASE_SECONDS}),updated_at=now()${stage === "summarize" ? sql`,summarize_attempts=summarize_attempts+1` : sql``} WHERE user_id=${task.user_id} AND id=${task.recording_id}`,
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
          const gemini = Math.ceil(result.gemini_seconds);
          await tx.query(
            sql`UPDATE voice_usage_reservations SET reserved_seconds=${billed},settled_at=now() WHERE recording_id=${lease.recordingId} AND user_id=${lease.userId}`,
          );
          await tx.query(sql`INSERT INTO voice_usage_periods(user_id,period_key,billed_seconds,gemini_seconds)
            VALUES(${lease.userId},${reservation.period_key},${billed},${gemini})
            ON CONFLICT (user_id,period_key) DO UPDATE SET billed_seconds=voice_usage_periods.billed_seconds+EXCLUDED.billed_seconds,
              gemini_seconds=voice_usage_periods.gemini_seconds+EXCLUDED.gemini_seconds`);
        }
        await tx.query(
          sql`UPDATE voice_stt_jobs SET status='completed',lease_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE user_id=${lease.userId} AND recording_id=${lease.recordingId}`,
        );
        const stage = lease.stageVersion + 1;
        await touch(
          tx,
          lease.userId,
          lease.recordingId,
          sql`status='transcript_ready',stage_version=${stage},lease_id=NULL,lease_expires_at=NULL,error_code=NULL`,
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
     * Cloud Tasks to try again. Otherwise transcription fails (its seconds
     * go back) or the summary fails once its attempts are used, the
     * transcript staying readable. */
    async release(
      lease: Lease,
      stage: "transcribe" | "summarize",
      outcome: "retry" | "failed",
      code: string,
    ) {
      await db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, lease.userId))) return;
        if (!(await fenced(tx, lease))) return;
        if (outcome === "retry") {
          await tx.query(
            sql`UPDATE voice_recordings SET lease_id=NULL,lease_expires_at=NULL,error_code=${code},updated_at=now() WHERE user_id=${lease.userId} AND id=${lease.recordingId}`,
          );
          return;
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
      });
    },

    /** Forgets a recording's audio after it was deleted from storage. */
    async clearAudio(userId: string, recordingId: string) {
      await db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, userId))) return;
        await tx.query(
          sql`UPDATE voice_recordings SET audio_tracks=NULL,updated_at=now() WHERE user_id=${userId} AND id=${recordingId}`,
        );
      });
    },

    /** The purge's first step: marks the account deleting, so no stage
     * publishes and no request writes from here on, and returns the upload
     * sessions still open. Works on a closed account; nothing when the
     * account is already gone. */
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
          sql`UPDATE voice_recordings SET upload_sessions=NULL,lease_id=NULL,lease_expires_at=NULL,stage_version=stage_version+1,updated_at=now() WHERE user_id=${userId}`,
        );
        return {
          sessions: rows.flatMap((r) =>
            (r.upload_sessions ?? []).flatMap((s) =>
              s.session_uri ? [s.session_uri] : [],
            ),
          ),
        };
      });
    },

    /** Recordings a stage lost: a lease past its expiry, or a stage queued
     * and never leased (its enqueue failed) for over LEASE_SECONDS. */
    async stalled(limit: number) {
      return db.query<{
        user_id: string;
        id: string;
        status: RecordingStatus;
        stage_version: number;
      }>(sql`SELECT user_id,id,status,stage_version FROM voice_recordings
        WHERE deleted_at IS NULL AND status IN ('transcribing','transcript_ready','summarizing')
        AND ((lease_id IS NOT NULL AND lease_expires_at<now())
          OR (lease_id IS NULL AND updated_at<now()-make_interval(secs=>${LEASE_SECONDS})))
        ORDER BY updated_at LIMIT ${limit}`);
    },

    /** Requeues one stalled stage under a new version, or fails it once its
     * attempts are used. Answers what to enqueue, if anything. */
    async reap(row: { user_id: string; id: string; stage_version: number }) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, row.user_id))) return null;
        const current = (
          await tx.query(
            sql`SELECT ${RECORDING_COLUMNS} FROM voice_recordings WHERE user_id=${row.user_id} AND id=${row.id} AND stage_version=${row.stage_version} AND deleted_at IS NULL FOR UPDATE`,
          )
        )[0];
        if (!current) return null;
        const recording = asRecording(current);
        const stage =
          recording.status === "transcribing" ? "transcribe" : "summarize";
        if (stage === "transcribe") {
          const jobs = await tx.query<{ attempts: number }>(
            sql`SELECT attempts FROM voice_stt_jobs WHERE user_id=${row.user_id} AND recording_id=${row.id}`,
          );
          if (
            Math.max(0, ...jobs.map((j) => Number(j.attempts))) >=
            MAX_TRANSCRIBE_ATTEMPTS
          ) {
            await failTranscription(tx, row.user_id, row.id, "stalled");
            return null;
          }
        } else if (recording.summarize_attempts >= MAX_SUMMARIZE_ATTEMPTS) {
          await touch(
            tx,
            row.user_id,
            row.id,
            sql`status='summary_failed',lease_id=NULL,lease_expires_at=NULL,error_code='stalled'`,
          );
          return null;
        }
        const version = recording.stage_version + 1;
        await tx.query(
          sql`UPDATE voice_recordings SET stage_version=${version},lease_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE user_id=${row.user_id} AND id=${row.id}`,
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

    /** Recordings paused over quota longer than QUOTA_PAUSED_DAYS. */
    async expiredPauses(limit: number) {
      return db.query<{ user_id: string; id: string }>(
        sql`SELECT user_id,id FROM voice_recordings WHERE deleted_at IS NULL AND status='quota_paused' AND updated_at<now()-make_interval(days=>${QUOTA_PAUSED_DAYS}) ORDER BY updated_at LIMIT ${limit}`,
      );
    },

    /** Fails a recording paused past its keep, before its audio is deleted. */
    async expirePause(row: { user_id: string; id: string }) {
      return db.transaction(async (tx) => {
        if (!(await lockIfLive(tx, row.user_id))) return false;
        const current = await tx.query(
          sql`SELECT 1 FROM voice_recordings WHERE user_id=${row.user_id} AND id=${row.id} AND status='quota_paused' AND deleted_at IS NULL FOR UPDATE`,
        );
        if (!current.length) return false;
        await touch(
          tx,
          row.user_id,
          row.id,
          sql`status='failed',error_code='quota_paused_expired',audio_tracks=NULL`,
        );
        return true;
      });
    },
  };
}
export type VoiceWorkerStore = ReturnType<typeof voiceWorkerStore>;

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
