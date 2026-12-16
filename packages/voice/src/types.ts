// Shared voice domain types and limits. The enums mirror the CHECK constraints
// of Drizzle 0019 (server/src/store/schema.ts); a value outside them is refused
// by the database too.

export const RECORDING_STATUSES = [
  "uploading",
  "quota_paused",
  "byok_key_error",
  "transcribing",
  "transcript_ready",
  "summarizing",
  "ready",
  "summary_failed",
  "failed",
] as const;
export type RecordingStatus = (typeof RECORDING_STATUSES)[number];

export const STT_JOB_STATUSES = [
  "queued",
  "submitting",
  "ambiguous",
  "processing",
  "completed",
  "deleted",
  "failed",
] as const;
export type SttJobStatus = (typeof STT_JOB_STATUSES)[number];

export const CAPTURE_MODES = ["dual_track", "mic_only"] as const;
export type CaptureMode = (typeof CAPTURE_MODES)[number];

export const AUDIO_RETENTIONS = ["keep", "30d", "delete_after_stt"] as const;
export type AudioRetention = (typeof AUDIO_RETENTIONS)[number];

/** mic is the person (always self); system is everyone else on the call. */
export const TRACK_ROLES = ["mic", "system"] as const;
export type TrackRole = (typeof TRACK_ROLES)[number];

export const SPEAKER_ROLES = ["self", "remote", "unknown"] as const;
export type SpeakerRole = (typeof SPEAKER_ROLES)[number];

export const CHUNK_KINDS = ["transcript", "summary"] as const;
export type ChunkKind = (typeof CHUNK_KINDS)[number];

export const TITLE_SOURCES = ["ai", "user"] as const;
export type TitleSource = (typeof TITLE_SOURCES)[number];

/** A provider id, as voice_byok_keys.provider and voice_stt_jobs.provider check it. */
export const PROVIDER_ID_PATTERN = /^[a-z0-9_-]{2,32}$/;

// Audio format the Mac app uploads (Core Audio FLAC): 16 kHz, mono, 16-bit.
export const SAMPLE_RATE_HZ = 16_000;
export const CHANNELS = 1;
export const BITS_PER_SAMPLE = 16;

// Quotas, in recorded seconds (docs/voice.md). A recording's seconds count
// once, whatever its number of tracks.
/** Paid plan: 5.0 recorded hours per Stripe billing period. */
export const PAID_VOICE_SECONDS = 18_000;
/** Cardless trial: 1.0 recorded hour for the trial's lifetime. */
export const TRIAL_VOICE_SECONDS = 3_600;
/** Fictional test accounts get none unless the owner sets voice_test_enabled. */
export const TEST_ACCOUNT_VOICE_SECONDS = 0;
/** past_due keeps the paid allowance this long after the period starts. */
export const PAST_DUE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

// Fair-use bounds, each tied to the constraint it protects.
/** The Mac app's recording cap (4 hours); longer uploads are refused. */
export const MAX_RECORDING_MS = 4 * 60 * 60 * 1000;
/** The most samples a 4-hour track holds at 16 kHz; decodeFlac refuses a
 * STREAMINFO claiming more before it allocates the PCM buffer. */
export const MAX_TRACK_SAMPLES = (MAX_RECORDING_MS / 1000) * SAMPLE_RATE_HZ;
/** The largest track a 4-hour recording can need: FLAC never exceeds 16 kHz
 * 16-bit mono PCM (32,000 bytes a second) by more than its frame headers
 * (verbatim frames add under 1%), so 1.05 times the PCM size (about 483.84 MB)
 * bounds storage per track. */
export const MAX_TRACK_BYTES = Math.ceil(
  (MAX_RECORDING_MS / 1000) * SAMPLE_RATE_HZ * (BITS_PER_SAMPLE / 8) * 1.05,
);
/** gemini-3.5-transcribe diarizes at most 30 minutes per request; windows stay
 * at 25 minutes or less, overlap included, to keep a margin. */
export const GEMINI_DIARIZATION_LIMIT_MS = 30 * 60 * 1000;
export const GEMINI_CHUNK_MAX_MS = 25 * 60 * 1000;
/** Gemini audio input tokens per second (measured: 60 s of audio billed 1,500
 * AUDIO tokens), used to settle reservations on what the provider counted. */
export const GEMINI_AUDIO_TOKENS_PER_SECOND = 25;
/** The provider audio seconds a period may use beside its recorded allowance
 * (54,000 paid, 10,800 trial, 0 otherwise). Three times, not two: Gemini
 * transcribes each track, so a period of dual-track calls legitimately costs
 * twice its recorded seconds (a little more with the 30 s window overlaps),
 * and a cap at exactly that would pause a heavy user on their first retry.
 * The third share is headroom for retries and the person's Retry. At the cap
 * a recording waits in quota_paused, its audio kept, and no transcription try
 * starts (checked before every try, not only at finalize), so retries never
 * spend Gemini without bound. */
export function fairUseGeminiSeconds(allowanceSeconds: number): number {
  return 3 * allowanceSeconds;
}
/** Summary output cap (gemini-4-hydrogen maxOutputTokens). */
export const SUMMARY_MAX_OUTPUT_TOKENS = 8_192;
/** Summaries tried per recording before it is summary_failed; the transcript
 * stays readable meanwhile. */
export const MAX_SUMMARIZE_ATTEMPTS = 3;
/** Database bounds (0019 checks). */
export const MAX_TITLE_CHARS = 200;
export const MAX_NAME_CHARS = 100;
export const MAX_SUGGESTION_EVIDENCE_CHARS = 500;
export const MAX_CHUNK_CHARS = 8_000;
export const MAX_SUMMARY_MARKDOWN_BYTES = 262_144;

export interface Recording {
  id: string;
  title: string | null;
  titleSource: TitleSource | null;
  captureMode: CaptureMode;
  audioRetention: AudioRetention;
  status: RecordingStatus;
  syncSeq: number;
  recordedAt: Date;
  durationMs: number | null;
  space: string | null;
  deletedAt: Date | null;
}

export interface Speaker {
  id: string;
  recordingId: string;
  rawLabel: string;
  displayName: string | null;
  role: SpeakerRole;
  personId: string | null;
}

export interface Segment {
  speakerId: string;
  seq: number;
  startMs: number;
  endMs: number;
  text: string;
  bleedSuppressed: boolean;
}

export interface Chunk {
  kind: ChunkKind;
  chunkIndex: number;
  startMs: number | null;
  endMs: number | null;
  speakerIds: string[];
  speakerNames: string[];
  content: string;
}

export interface SpeakerSuggestion {
  speakerId: string;
  name: string;
  evidence: string;
}

export interface Summary {
  title: string;
  tldr: string;
  markdown: string;
  speakerSuggestions: SpeakerSuggestion[];
}

/** One change a sync reports: the recording as it is now, or its tombstone. */
export interface SyncChange {
  recordingId: string;
  syncSeq: number;
  deleted: boolean;
}

/** A time range in milliseconds from the start of a track. */
export interface TimeRange {
  startMs: number;
  endMs: number;
}

export interface VoiceAllowanceInput {
  /** Stripe's subscription status as stored; null means no subscription yet. */
  subscriptionStatus: string | null;
  currentPeriodStart: Date | null;
  /** store_config.trials_enabled: off, every account has early access. */
  trialsEnabled: boolean;
  /** Whether the account has a trial_accounts row. Sign-up writes one only
   * while trials are on, so an account without one is grandfathered early
   * access (server/src/store/trials.ts reads it the same way). */
  hasTrialRow: boolean;
  testAccount: boolean;
  voiceTestEnabled: boolean;
  now: Date;
}

export interface VoiceAllowance {
  seconds: number;
  /** voice_usage_periods.period_key: "trial", "p:" and the Stripe period
   * start, or "early:" and the UTC month; null when nothing is allowed. */
  periodKey: string | null;
}

/** The recorded seconds an account may use now and the period they count
 * against, aligned with trialStatus (server/src/store/trials.ts):
 * - a test account: none unless the owner set voice_test_enabled;
 * - trials off: early access, the paid hours per UTC month;
 * - paid (active, or past_due within the grace after the period starts): the
 *   paid hours per Stripe period (per UTC month if the period start is
 *   missing);
 * - trialing, or a trial row with no status yet: one hour for the trial;
 * - no trial row and no status (early access from before trials): the paid
 *   hours per UTC month;
 * - anything else (ended or unknown): none. */
export function voiceAllowance(input: VoiceAllowanceInput): VoiceAllowance {
  if (input.testAccount && !input.voiceTestEnabled)
    return { seconds: TEST_ACCOUNT_VOICE_SECONDS, periodKey: null };
  const early = { seconds: PAID_VOICE_SECONDS, periodKey: earlyKey(input.now) };
  if (!input.trialsEnabled) return early;
  const status = input.subscriptionStatus;
  const start = input.currentPeriodStart;
  if (status === "active")
    return start
      ? { seconds: PAID_VOICE_SECONDS, periodKey: periodKey(start) }
      : early;
  if (
    status === "past_due" &&
    start !== null &&
    input.now.getTime() - start.getTime() <= PAST_DUE_GRACE_MS
  )
    return { seconds: PAID_VOICE_SECONDS, periodKey: periodKey(start) };
  if (status === "trialing" || (status === null && input.hasTrialRow))
    return { seconds: TRIAL_VOICE_SECONDS, periodKey: "trial" };
  if (status === null) return early;
  return { seconds: 0, periodKey: null };
}

/** The usage period key for a Stripe period start. */
export function periodKey(currentPeriodStart: Date): string {
  return `p:${currentPeriodStart.toISOString()}`;
}

/** The usage period key for early access: the UTC month. */
export function earlyKey(now: Date): string {
  return `early:${now.toISOString().slice(0, 7)}`;
}
