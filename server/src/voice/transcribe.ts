// One recording's transcription (docs/voice.md): each track is checked against
// what finalize recorded, decoded, gated for speech (a silent track is never
// sent) and cut into windows of at most 10 minutes, transcribed a few at a
// time in one pool: a track of several windows is finished before the next
// track is read, and tracks of one window each run together. Each track's
// speakers are stitched across its windows. Then every track's utterances are split into turns at
// word-time silences (where another track spoke, or a long pause). The mic is
// always the person who recorded; on a dual-track call, mic turns the system
// track overlapped are tagged as bleed. Each window's transcript is kept under
// stt-raw/ as it returns, so a retry re-uses it instead of paying again.
import { createHash } from "node:crypto";
import { z } from "zod";
import { FlacError, parseFlac } from "@milton/voice/flac";
import { decodeFlac, encodeFlacVerbatim } from "@milton/voice/flac-codec";
import {
  detectSpeech,
  overlapsSpeech,
  overlapTags,
  planWindows,
  splitTurns,
  sentMs,
  stitchSpeakers,
  tagBleed,
  windowPieces,
  WINDOW_OVERLAP_MS,
  type TranscribeWindow,
} from "@milton/voice/stt/energy-gate";
import {
  replyArrived,
  TranscriptionError,
  type TranscribedUtterance,
  type TranscriptionProvider,
} from "@milton/voice/stt/provider";
import {
  SAMPLE_RATE_HZ,
  type CaptureMode,
  type TimeRange,
} from "@milton/voice/types";
import { sttRawObject, sttResultObject, type GcsClient } from "./gcs";
import { GoogleError } from "./google";
import { inPool } from "./pool";
import { logUnexpected } from "../error-log";
import { STT_WRITE_TIMEOUT_MS } from "./config";
import { type AudioTrack, type TranscriptResult } from "./store";

const SAMPLES_PER_MS = SAMPLE_RATE_HZ / 1000;
/** Windows transcribed at once in one pool (a track's own, or every track's
 * when each has one window; transcribeRecording). A 4-hour track is about
 * 26 windows when its cuts fall near the 10-minute bound (GEMINI_CHUNK_MAX_MS,
 * each owning 9.5 minutes past its 30 s of shared audio), and up to about 50
 * when every cut comes at the first pause past half a window, so a 4-hour
 * dual-track call is about 52 to 100 windows: 14 to 26 rounds of provider
 * calls, one track's after the other's. Whether that finishes inside one
 * stage try (worker.ts, STAGE_TIMEOUT_MS) has not been measured, and by the
 * estimate below (up to 180 s a round) it would not: a try that runs out of
 * time keeps what finished and the next try goes on from there at once
 * (DeadlineError). Four keeps memory bounded (each window in flight holds
 * about 19 MB, below) and Vertex AI's per-minute request rate low. */
export const WINDOW_CONCURRENCY = 4;

/** How long a window's provider call is allowed to need before the stage's
 * deadline when it starts: 30 s, plus 15 s for each minute of its audio (a
 * 10-minute window: 180 s, so one may start until 510 s into a 690 s stage). Not measured, as no long call has been run; it
 * comes from the reply's size: about 150 spoken words a minute, each word
 * returned with its two timestamps (about 15 output tokens), written at about
 * 150 to 250 tokens a second, so a minute of audio is about 9 to 15 s of
 * output, and the 30 s covers the request and Gemini reading the audio. A
 * window that would start later waits for the next try, which comes at once
 * (DeadlineError), rather than being cut off at the deadline and paid again. */
export const WINDOW_CALL_BASE_MS = 30_000;
export const WINDOW_CALL_MS_PER_AUDIO_MINUTE = 15_000;
const callMs = (audioMs: number) =>
  WINDOW_CALL_BASE_MS + (audioMs / 60_000) * WINDOW_CALL_MS_PER_AUDIO_MINUTE;

/** The kept form's version: a reader uses a kept window only if it wrote
 * this version, and ignores fields it does not know, so adding one (to the
 * window or an utterance) needs no new version; changing what a field means
 * does. */
const KEPT_VERSION = 1;
/** Paid replies a window (or piece) may return that cannot be read before it
 * fails, not retryable: each is a paid call, so a window unreadable every
 * time costs at most 5 paid calls for each Retry (a person's Retry starts
 * every window's count again: the count records the recording's
 * person_retries it was kept under) rather than one on every try of the
 * whole schedule. An unreadable
 * reply usually reads on the next call, so one costs its try nothing more.
 * Why 5: a try that ends with an unreadable reply waits by that window's own
 * count (store.ts, release: RETRY_SECONDS[count - 1]), whatever else the try
 * kept, so the window's calls fall at 0 s, 30 s, 2.5 min, 17.5 min and about
 * 77 min in a short call and a long one alike. Five ride out a provider
 * answering broken replies for over an hour, where 3 (2.5 min) failed every
 * call in flight during a few minutes of it; a 5xx outage still gets the
 * whole schedule. */
export const UNREADABLE_TRIES = 5;

/** A window's kept transcript, as stored under stt-raw/ (sttResultObject);
 * or, for a window whose reply was cut off, that it was, so a retry goes
 * straight to its pieces instead of paying for the cut-off call again; or,
 * for a window (or piece) the model refused to transcribe (blocked), that it
 * did, so a retry fails it again without paying for it again; or how many of
 * its paid replies could not be read (UNREADABLE_TRIES) since the person's
 * Retry numbered `retries` (none: read as another Retry's; optional because
 * production holds markers written before the field for stt-raw/'s one day
 * after the release). Unknown keys are dropped as it is read (z.object),
 * never refused. */
const keptWindow = z.union([
  z.object({ v: z.literal(KEPT_VERSION), truncated: z.literal(true) }),
  z.object({ v: z.literal(KEPT_VERSION), blocked: z.literal(true) }),
  z.object({
    v: z.literal(KEPT_VERSION),
    unreadable: z.int().min(1),
    retries: z.int().min(0).optional(),
  }),
  z.object({
    v: z.literal(KEPT_VERSION),
    audioSeconds: z.number().min(0),
    utterances: z.array(
      z.object({
        speakerLabel: z.string(),
        startMs: z.number(),
        endMs: z.number(),
        text: z.string(),
        words: z.array(
          z.object({
            text: z.string(),
            startMs: z.number(),
            endMs: z.number(),
          }),
        ),
      }),
    ),
  }),
]);
type KeptWindow = z.infer<typeof keptWindow>;
const keptVersion = z.object({ v: z.unknown() });

/** A window's kept transcript; undefined when there is none (never kept, or
 * gone to the bucket's one-day rule meanwhile); or "unusable" when one is
 * there but cannot be used: another version (a revision rolled back past
 * the one that wrote it) or damaged (logged by class only; never its text).
 * Either way the window is transcribed again, paid again, and that is not
 * progress (call). Any other failure to read it (an outage, a deadline) is
 * thrown and ends the try as such, so a passing storage error never pays
 * for a window twice. */
async function readKept(
  gcs: GcsClient,
  object: string,
  signal: AbortSignal | undefined,
): Promise<KeptWindow | "unusable" | undefined> {
  let bytes;
  try {
    // One call: a window never kept answers 404.
    bytes = await gcs.read(object, { signal });
  } catch (error) {
    if (error instanceof GoogleError && error.status === 404) return undefined;
    throw error;
  }
  let json;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    logUnexpected("voice_read_window", error);
    return "unusable";
  }
  // Another version is expected after a rollback, so it is not logged.
  const version = keptVersion.safeParse(json);
  if (!version.success || version.data.v !== KEPT_VERSION) return "unusable";
  const parsed = keptWindow.safeParse(json);
  if (!parsed.success) {
    logUnexpected("voice_read_window", parsed.error);
    return "unusable";
  }
  return parsed.data;
}

/** How long a window's own copy may take to delete when the window ends: one
 * metadata call, which otherwise holds the window's place in the pool for
 * up to a storage call's 60 s (GCS_CALL_TIMEOUT_MS). A copy left behind goes
 * with stt-raw/ at publish, the bucket's one-day rule or the orphan sweep. */
const WINDOW_COPY_DELETE_MS = 10_000;

/** What a window sends and how its reply's times map back. A window
 * without a skip is one range of the track, sent with its offset, so the
 * provider returns track times. A spliced one (skip) is its pieces joined,
 * sent from 0 with its speech regions in that joined time, and every time
 * in its reply is mapped back to the track: one in the shared audio from the
 * window's start, one after it from the end of the skip. A time exactly on
 * the splice is before the skip when it ends a range begun before it, and
 * after it when it starts a range that goes on; a range of no length there
 * (a word missing a timestamp, placed at its neighbour's: gemini-transcribe,
 * timedWords; or an untimed part, at the end of the one before) stays on the
 * side of what came just before it in the reply. So no range is stretched
 * across the skip, and none is moved apart from the words beside it. */
function splice(w: TranscribeWindow) {
  const pieces = windowPieces(w);
  const skip = w.skip;
  const lead = pieces[0]!.endMs - pieces[0]!.startMs;
  /** The range in track time, and whether its end is before the skip;
   * `prior`: whether what came just before it ended before the skip. */
  const mapRange = <R extends TimeRange>(r: R, prior: boolean) => {
    const startBefore =
      r.startMs < lead || (r.startMs === lead && r.endMs === lead && prior);
    const endBefore = r.endMs < lead || (r.endMs === lead && startBefore);
    const at = (t: number, before: boolean) =>
      before ? w.startMs + t : skip!.endMs + (t - lead);
    return {
      range: {
        ...r,
        startMs: at(r.startMs, startBefore),
        endMs: at(r.endMs, endBefore),
      },
      endBefore,
    };
  };
  return {
    offsetMs: skip ? 0 : w.startMs,
    /** The window's samples, from samples holding the track from baseMs. */
    pcm({ pcm: track, baseMs }: Samples) {
      const index = (ms: number) => (ms - baseMs) * SAMPLES_PER_MS;
      if (!skip) return track.subarray(index(w.startMs), index(w.endMs));
      const parts = pieces.map((p) =>
        track.subarray(index(p.startMs), index(p.endMs)),
      );
      const joined = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const part of parts) {
        joined.set(part, at);
        at += part.length;
      }
      return joined;
    },
    regions(regions: readonly TimeRange[]): readonly TimeRange[] {
      if (!skip) return regions;
      let local = 0;
      return pieces.flatMap((p) => {
        const base = local;
        local += p.endMs - p.startMs;
        return regions
          .filter((r) => r.endMs > p.startMs && r.startMs < p.endMs)
          .map((r) => ({
            startMs: base + Math.max(r.startMs, p.startMs) - p.startMs,
            endMs: base + Math.min(r.endMs, p.endMs) - p.startMs,
          }));
      });
    },
    toTrack(utterances: TranscribedUtterance[]): TranscribedUtterance[] {
      if (!skip) return utterances;
      let prior = false;
      return utterances.map((u) => {
        const { range, endBefore } = mapRange(u, prior);
        prior = endBefore;
        // A word's neighbour before it is the word before, or for the first
        // the utterance's start.
        let before = range.startMs < skip.endMs;
        return {
          ...range,
          words: u.words.map((word) => {
            const mapped = mapRange(word, before);
            before = mapped.endBefore;
            return mapped.range;
          }),
        };
      });
    },
  };
}

/** The samples a track's windows are cut from while they run: the whole
 * track (baseMs 0), or, for a track waiting with its one window, a copy of
 * that window's range starting at baseMs. */
type Samples = { pcm: Int16Array; baseMs: number };

/** Frees a buffer this stage owns (a track's file from GcsClient.read, its
 * decoded samples, a window's copy) at once, by detaching it, instead of
 * whenever the collector next runs: measured, a track's 460 MB of samples
 * let go only by reference were still held while the next track decoded
 * (docs/voice.md, "Long calls"). Only a buffer the view spans whole. */
const free = (view: ArrayBufferView) => {
  const buffer = view.buffer;
  if (
    buffer instanceof ArrayBuffer &&
    !buffer.detached &&
    view.byteOffset === 0 &&
    view.byteLength === buffer.byteLength
  )
    buffer.transfer(0);
};

/** The share of what a window sends that lies in `owns`: the audio it
 * transcribes for its own transcript rather than shared with the window
 * before for stitching. The person's recorded seconds count only that, so
 * the 30 s sent twice at each cut is not charged to their allowance twice;
 * the provider's own usage (onProviderUsage) counts everything sent. */
const owned = (w: TranscribeWindow, owns: TimeRange) => {
  const sent = sentMs(w);
  if (!(sent > 0)) return 0;
  return (
    windowPieces(w).reduce(
      (sum, p) =>
        sum +
        Math.max(
          0,
          Math.min(p.endMs, owns.endMs) - Math.max(p.startMs, owns.startMs),
        ),
      0,
    ) / sent
  );
};

/** A window covering its whole track with nothing skipped: sent as the
 * uploaded file, never sliced. */
const isWhole = (w: TranscribeWindow, durationMs: number) =>
  w.startMs === 0 && w.endMs >= durationMs && !w.skip;

/** The stage's lease stopped holding (the recording was deleted, the account
 * began closing, or another stage took over): nothing more is spent. */
export class LeaseLostError extends Error {
  constructor() {
    super("lease_lost");
    this.name = "LeaseLostError";
  }
}

/** The stage's time ran out: windows left unstarted (too little time for
 * them) or stopped at the deadline. What finished is kept; the next try goes
 * on from there. */
export class DeadlineError extends Error {
  constructor() {
    super("deadline");
    this.name = "DeadlineError";
  }
}

/** A window or piece cut off is split again only while it sends at least
 * this much audio. By the estimate behind WINDOW_CALL_MS_PER_AUDIO_MINUTE
 * (about 150 words a minute at about 15 output tokens a word), two minutes
 * is about 4,500 output tokens, a fifth of a full 10-minute window's; a
 * reply that short still cut off is unlikely to be too much speech (a reply
 * that loops, say), and splitting further would only pay for more calls.
 * The model's output limit is not documented (docs/voice.md, "Long calls"),
 * so this is a judgement, not a measurement. It also bounds the splits: a
 * 10-minute window passes under it within four. */
export const SPLIT_FLOOR_MS = 2 * 60_000;

/** A cut-off window split into pieces, planned like a track's windows (cut
 * at pauses, sharing WINDOW_OVERLAP_MS for stitching) over the audio it
 * sends after any skip, each piece sending at most about half of that: two
 * when a pause falls near the middle, more when the planner cuts at earlier
 * pauses (stitching takes any number). A spliced window's shared audio and
 * skip stay on its first piece, which so sends that 30 s more than the
 * others (about half the window and 45 s) and still less than the window,
 * as the audio after the skip is over 60 s; so the pieces together send what
 * the window sent (and their own overlaps) and never the skipped pause, and
 * each split makes progress. The pieces' owned ranges divide the window's exactly; one
 * whose owned range holds no speech is marked, so it is not sent. Undefined
 * when the window is too short to share that overlap and still be split. */
function pieces(w: TranscribeWindow, regions: readonly TimeRange[]) {
  const from = w.skip ? w.skip.endMs : w.startMs;
  const length = w.endMs - from;
  const maxWindowMs = Math.ceil(length / 2) + WINDOW_OVERLAP_MS;
  if (WINDOW_OVERLAP_MS * 2 >= maxWindowMs) return undefined;
  const planned = planWindows(
    length,
    regions
      .filter((r) => r.endMs > from && r.startMs < w.endMs)
      .map((r) => ({
        startMs: Math.max(0, r.startMs - from),
        endMs: Math.min(length, r.endMs - from),
      })),
    { maxWindowMs },
  );
  if (planned.length < 2) return undefined;
  const within = (t: number) =>
    Math.min(Math.max(t + from, w.ownedStartMs), w.ownedEndMs);
  return planned.map((p, k): TranscribeWindow => {
    const ownedStartMs = k === 0 ? w.ownedStartMs : within(p.ownedStartMs);
    const ownedEndMs =
      k === planned.length - 1 ? w.ownedEndMs : within(p.ownedEndMs);
    const skip =
      k === 0 && w.skip
        ? { startMs: w.skip.startMs, endMs: p.startMs + from }
        : p.skip && {
            startMs: p.skip.startMs + from,
            endMs: p.skip.endMs + from,
          };
    return {
      startMs: k === 0 && w.skip ? w.startMs : p.startMs + from,
      endMs: p.endMs + from,
      ownedStartMs,
      ownedEndMs,
      hasSpeech:
        ownedEndMs > ownedStartMs &&
        overlapsSpeech(
          { startMs: ownedStartMs, endMs: ownedEndMs },
          regions,
          0,
        ),
      ...(skip ? { skip } : {}),
    };
  });
}

export async function transcribeRecording(
  deps: {
    gcs: GcsClient;
    provider: TranscriptionProvider;
    /** The stage's own deadline: it aborts every call still running. */
    signal?: AbortSignal;
    /** When that deadline falls (epoch ms): no window starts that could not
     * finish by then (callMs). */
    deadlineAt?: number;
    /** The clock deadlineAt is read against; tests set it. */
    now?: () => number;
    /** Called as each newly paid window's transcript, or a cut-off window's
     * marker, is kept over nothing or over an earlier unreadable count
     * (never over a kept form this revision cannot use): the try's progress,
     * which a retry does not pay for again. */
    onWindowKept?: () => void;
    /** Called with a window's count of unreadable replies (UNREADABLE_TRIES)
     * each time one arrives, this one included: the try's wait follows the
     * highest (store.ts, release). */
    onUnreadable?: (count: number) => void;
    /** Whether the stage's lease still holds; asked before every window
     * written and every provider call. */
    verifyActive?: () => Promise<boolean>;
    /** Called with each paid provider call's audio seconds once its reply
     * has been kept (or the keep failed), so the period counts what was
     * spent even if the stage later fails. A throw here fails the window
     * (what it kept stays), so the worker's retries a failed write and never
     * throws (USAGE_WRITE_TRIES). */
    onProviderUsage?: (audioSeconds: number) => Promise<void>;
    concurrency?: number;
  },
  recording: {
    userId: string;
    recordingId: string;
    captureMode: CaptureMode;
    tracks: AudioTrack[];
    /** The person's Retries so far (person_retries): an unreadable count
     * kept under another number is not this Retry's. */
    personRetries: number;
  },
): Promise<TranscriptResult> {
  const result: TranscriptResult = {
    speakers: [],
    segments: [],
    billed_seconds: 0,
  };
  const ensureActive = async () => {
    if (deps.verifyActive && !(await deps.verifyActive()))
      throw new LeaseLostError();
  };
  /** A call stopped by the stage's own deadline: its time running out. */
  const stopped = (error: unknown) =>
    deps.signal?.aborted === true &&
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError");
  // Each track is read, checked and decoded in turn, the system track first
  // (its bleed tags come from its samples). Memory, against the worker's
  // 4 GiB: a 4-hour track is 230.4 million 16-bit samples, about 460 MB, and
  // its file (at most about 484 MB) is held beside them only while it
  // decodes, then freed (free). A track with more than one window to send is
  // finished (every window cut, sent and kept, a cut-off window split, from
  // the samples at hand) before the next track is read, and its samples
  // freed, so one track's samples are live at a time and nothing is read or
  // decoded twice; what bleed tagging needs of the system track is its tags
  // (one byte per 20 ms frame, about 720 KB for 4 hours). A track with one
  // window and no skip waits with a copy of that window's range (at most a
  // window's length, about 19 MB) and runs beside the next track's windows,
  // so a short dual-track call still sends both tracks at once. Each window
  // in flight holds its verbatim FLAC (about 19 MB) while it uploads.
  // docs/voice.md, "Long calls", has the measured peak.
  const order = [...recording.tracks].sort((a, b) =>
    a.role === b.role ? 0 : a.role === "system" ? -1 : 1,
  );
  let bleedTags: Uint8Array | undefined;
  type Track = {
    role: AudioTrack["role"];
    object: string;
    /** SHA-256 of the file as read: a kept window matches these bytes only. */
    hash: string;
    durationMs: number;
    regions: TimeRange[];
    windows: TranscribeWindow[];
    /** Each window's utterances once transcribed (none for a window not
     * sent). */
    heard: TranscribedUtterance[][];
    /** The samples windows are cut from while this track's windows run;
     * undefined before and after. */
    samples: Samples | undefined;
    /** Provider seconds of the audio each window owns, kept ones included:
     * what the recording's reservation settles on. */
    seconds: number;
  };
  const tracks: Track[] = [];
  // Every call takes the stage's own signal: a failed sibling window stops
  // new windows from starting (inPool) but never aborts one in flight, so a
  // call already paid for finishes and is kept. Only the deadline aborts it.
  const signal = deps.signal;
  const now = deps.now ?? Date.now;
  /** Whether a call on this much audio may still start (callMs). */
  const timeFor = (audioMs: number) =>
    deps.deadlineAt === undefined || now() + callMs(audioMs) <= deps.deadlineAt;
  /** Every stt-raw/ write: the lease checked immediately before it, and the
   * write given STT_WRITE_TIMEOUT_MS from before that check (store.ts), so
   * one that passed the check lands, if at all, within the time a deletion
   * waits for before it confirms the storage gone (ACCOUNT_SETTLE_SECONDS,
   * RECORDING_SETTLE_SECONDS). `stage`: the stage's deadline, which also
   * stops it; a kept reply passes none (keep). */
  const guardedWrite = async (
    object: string,
    bytes: Uint8Array,
    stage: AbortSignal | undefined,
    options: { contentType?: string } = {},
  ) => {
    const limit = AbortSignal.timeout(STT_WRITE_TIMEOUT_MS);
    const bounded = stage ? AbortSignal.any([stage, limit]) : limit;
    await ensureActive();
    bounded.throwIfAborted();
    await deps.gcs.write(object, bytes, { ...options, signal: bounded });
  };
  /** One provider call on a window (or a piece of one, numbered from 1), or
   * its kept reply; `owns` is the track time its transcript owns (owned). */
  const call = async (
    track: Track,
    n: number,
    w: TranscribeWindow,
    owns: TimeRange,
    part?: number,
  ): Promise<TranscribedUtterance[]> => {
    // The same file, provider and window bounds: nothing else may match.
    const key = createHash("sha256")
      .update(
        `${track.hash}\n${deps.provider.id}\n${w.startMs}\n${w.endMs}${w.skip ? `\n${w.skip.startMs}\n${w.skip.endMs}` : ""}`,
      )
      .digest("hex")
      .slice(0, 32);
    const kept = sttResultObject(
      recording.userId,
      recording.recordingId,
      track.role,
      n,
      key,
      part,
    );
    const reused = await readKept(deps.gcs, kept, signal);
    // Cut off or refused on an earlier try: it would be again.
    if (typeof reused === "object" && "truncated" in reused)
      throw new TranscriptionError("cut_off", false);
    if (typeof reused === "object" && "blocked" in reused)
      throw new TranscriptionError("blocked", false);
    if (typeof reused === "object" && "utterances" in reused) {
      // Paid and counted on an earlier try: no provider call, no usage.
      track.seconds += reused.audioSeconds * owned(w, owns);
      return reused.utterances;
    }
    const unreadable =
      typeof reused === "object" && reused.retries === recording.personRetries
        ? reused.unreadable
        : 0;
    // Its last allowed reply kept while a sibling's error that may pass
    // ended the try: it fails now, paying for nothing more.
    if (unreadable >= UNREADABLE_TRIES)
      throw new TranscriptionError("malformed_response", false);
    if (part && !timeFor(sentMs(w))) throw new DeadlineError();
    // A whole track in one window is sent as uploaded; a window of a
    // longer one is written as its own file for the provider to read.
    const whole = isWhole(w, track.durationMs);
    const sent = splice(w);
    const object = whole
      ? track.object
      : sttRawObject(
          recording.userId,
          recording.recordingId,
          track.role,
          n,
          key,
          part,
        );
    /** A kept reply, written as a guarded write. A lost lease (the
     * recording or account going) is thrown; any other failure only means
     * a retry pays for the window again, so it is logged (class and code).
     * The reply has arrived and was paid for, so the stage's deadline does
     * not stop its keep: only the write's own bound does (worker.ts,
     * STAGE_TAIL_MS). */
    const keep = (body: KeptWindow) =>
      guardedWrite(
        kept,
        new TextEncoder().encode(JSON.stringify(body)),
        undefined,
        { contentType: "application/json" },
      ).then(
        () => true,
        (error: unknown) => {
          if (error instanceof LeaseLostError) throw error;
          logUnexpected("voice_keep_window", error);
          return false;
        },
      );
    try {
      if (!whole) {
        await guardedWrite(
          object,
          encodeFlacVerbatim(sent.pcm(track.samples!)),
          signal,
        );
      }
      await ensureActive();
      // The time left checked again right before the call: the kept read,
      // the window's write and the lease check since the pool's (or a
      // piece's) check may have spent what the call needs.
      if (!timeFor(sentMs(w))) throw new DeadlineError();
      let transcript;
      try {
        transcript = await deps.provider.transcribeTrack({
          audio: { uri: deps.gcs.uri(object) },
          mimeType: "audio/flac",
          trackRole: track.role,
          durationMs: sentMs(w),
          offsetMs: sent.offsetMs,
          speechRegions: sent.regions(track.regions),
          signal,
        });
      } catch (error) {
        // A reply that arrived was paid for, whatever was wrong with it (cut
        // off, blocked, unreadable, or stopped while its body was read): its
        // audio counts as sent, as the provider billed it. A window or piece
        // cut off remembers it was, so a retry goes straight to its pieces;
        // one refused (blocked) remembers that, so the person's Retry within
        // the bucket's one day fails it again without paying (docs/voice.md,
        // known limit).
        // A known gap: a call stopped before its reply arrived (the stage's
        // deadline, a dropped connection) counts nothing, though the
        // provider may have billed the audio it read. The count is the
        // fair-use cap's soft guard on cost, not billing; WINDOW_CALL_BASE_MS
        // and its per-minute allowance keep a call from starting that the
        // deadline would cut off, which bounds how often that happens.
        if (replyArrived(error)) {
          const seconds = sentMs(w) / 1000;
          // Its marker kept first, as a transcript is (below). A cut-off
          // marker is progress, as a kept transcript is: no try pays for
          // that call again. An unreadable count is not: a window
          // unreadable every time would then waive slots until it ran out.
          // Its count sets the try's wait (onUnreadable).
          try {
            if (error instanceof TranscriptionError && error.code === "blocked")
              await keep({ v: KEPT_VERSION, blocked: true });
            else if (
              error instanceof TranscriptionError &&
              error.code === "malformed_response"
            ) {
              deps.onUnreadable?.(unreadable + 1);
              await keep({
                v: KEPT_VERSION,
                unreadable: unreadable + 1,
                retries: recording.personRetries,
              });
              if (unreadable + 1 >= UNREADABLE_TRIES)
                throw new TranscriptionError(
                  "malformed_response",
                  false,
                  undefined,
                  true,
                );
            } else if (
              error instanceof TranscriptionError &&
              error.code === "cut_off" &&
              (await keep({ v: KEPT_VERSION, truncated: true })) &&
              reused !== "unusable"
            )
              deps.onWindowKept?.();
          } finally {
            await deps.onProviderUsage?.(seconds);
          }
        }
        throw error;
      }
      track.seconds += transcript.audioSeconds * owned(w, owns);
      const utterances = sent.toTrack(transcript.utterances);
      // Kept first, before anything else can fail or wait, so a later
      // failure (another window, the publish) does not throw it away, and the
      // usage write's retries (USAGE_WRITE_TRIES) cannot push it past the
      // stage's deadline. Then counted, whatever the keep did (it throws only
      // for a lost lease), so the paid seconds count even if the recording
      // went away meanwhile; the count never throws.
      let windowKept;
      try {
        windowKept = await keep({
          v: KEPT_VERSION,
          audioSeconds: transcript.audioSeconds,
          utterances,
        });
      } finally {
        await deps.onProviderUsage?.(transcript.audioSeconds);
      }
      // Not progress over a kept window this revision cannot use: that is
      // paid for again on every try, and were each counted as progress the
      // retries would never use a slot (store.ts, release).
      if (windowKept && reused !== "unusable") deps.onWindowKept?.();
      return utterances;
    } finally {
      // Bounded by the stage and WINDOW_COPY_DELETE_MS; a copy left behind is
      // cleared with stt-raw/ at publish, by the bucket's one-day rule, or by
      // the orphan sweep.
      if (!whole)
        await deps.gcs
          .deleteObject(object, {
            signal: AbortSignal.any([
              ...(signal ? [signal] : []),
              AbortSignal.timeout(WINDOW_COPY_DELETE_MS),
            ]),
          })
          .catch(() => {});
    }
  };
  /** One planned window (n), or a piece of it (part, numbered from 1 within
   * the piece split). A reply cut off at the provider's output limit would
   * be cut off again: the window is split into pieces (pieces), each
   * transcribed (one after the other, in this window's place in the pool)
   * from the samples still at hand, and stitched like a track's windows; a
   * piece cut off again is split the same way, while it sends at least
   * SPLIT_FLOOR_MS. One shorter that is cut off fails. */
  const one = async (
    track: Track,
    n: number,
    w: TranscribeWindow,
    owns: TimeRange,
    part?: number,
  ): Promise<TranscribedUtterance[]> => {
    try {
      return await call(track, n, w, owns, part);
    } catch (error) {
      const split =
        error instanceof TranscriptionError &&
        error.code === "cut_off" &&
        sentMs(w) >= SPLIT_FLOOR_MS
          ? pieces(w, track.regions)
          : undefined;
      if (!split) throw error;
      const heard = [];
      for (const [k, piece] of split.entries())
        heard.push({
          window: piece,
          // A piece whose own time is silent is not sent, as a window's.
          utterances: piece.hasSpeech
            ? await one(
                track,
                n,
                piece,
                // What the piece owns of what its window owns.
                {
                  startMs: Math.max(owns.startMs, piece.ownedStartMs),
                  endMs: Math.min(owns.endMs, piece.ownedEndMs),
                },
                k + 1,
              )
            : [],
        });
      return stitchSpeakers(heard);
    }
  };
  /** Runs these windows a few at a time in one pool, each window's
   * transcript stored on its track; the tracks' samples go once it ends. */
  const run = async (jobs: { track: Track; n: number }[]) => {
    try {
      const pooled = await inPool(
        jobs.length,
        deps.concurrency ?? WINDOW_CONCURRENCY,
        async (j) => {
          const { track, n } = jobs[j]!;
          const w = track.windows[n]!;
          track.heard[n] = await one(track, n, w, {
            startMs: w.ownedStartMs,
            endMs: w.ownedEndMs,
          });
        },
        {
          canStart: (j) => {
            const { track, n } = jobs[j]!;
            return timeFor(sentMs(track.windows[n]!));
          },
        },
      );
      if (!pooled.complete) throw new DeadlineError();
    } catch (error) {
      // Calls stopped by the stage's deadline are its time running out, not
      // a failure: what finished is kept.
      if (stopped(error)) throw new DeadlineError();
      throw error;
    } finally {
      for (const { track } of jobs) {
        if (track.samples) free(track.samples.pcm);
        track.samples = undefined;
      }
    }
  };
  /** Windows of tracks waiting with one window, run with the next pool. */
  let waiting: { track: Track; n: number }[] = [];
  for (const file of order) {
    // A recording deleted meanwhile has no audio left to read.
    await ensureActive();
    // The bytes finalize verified, or nothing: checked before decoding. The
    // file is let go once decoded.
    let flac: Uint8Array | undefined;
    try {
      flac = await deps.gcs.read(file.object, { signal });
    } catch (error) {
      // The stage's time running out while a track is read: not a failure.
      if (stopped(error)) throw new DeadlineError();
      throw error;
    }
    if (flac.byteLength !== file.bytes) throw new FlacError("truncated");
    if (parseFlac(flac).durationMs !== file.duration_ms)
      throw new FlacError("unsupported_format");
    const hash = createHash("sha256").update(flac).digest("hex");
    const pcm = decodeFlac(flac);
    free(flac);
    flac = undefined;
    const durationMs = Math.floor(pcm.length / SAMPLES_PER_MS);
    if (file.role === "system" && recording.captureMode === "dual_track")
      bleedTags = overlapTags(pcm);
    const gate = detectSpeech(pcm);
    // A silent track is never sent; its samples are let go here.
    if (!gate.hasSpeech) {
      free(pcm);
      continue;
    }
    const windows = planWindows(durationMs, gate.regions);
    const track: Track = {
      role: file.role,
      object: file.object,
      hash,
      durationMs,
      regions: gate.regions,
      windows,
      heard: windows.map(() => []),
      samples: { pcm, baseMs: 0 },
      seconds: 0,
    };
    tracks.push(track);
    const jobs = windows.flatMap((w, n) => (w.hasSpeech ? [{ track, n }] : []));
    const only = jobs.length === 1 ? windows[jobs[0]!.n]! : undefined;
    if (only && !only.skip) {
      // One window to send: it waits, holding only its own range (a copy,
      // so the track's samples can go), and runs with the next pool.
      const range = pcm.subarray(
        only.startMs * SAMPLES_PER_MS,
        only.endMs * SAMPLES_PER_MS,
      );
      if (range.length !== pcm.length) {
        track.samples = { pcm: range.slice(), baseMs: only.startMs };
        free(pcm);
      }
      waiting.push(...jobs);
      continue;
    }
    // Finished, with its samples at hand, before the next track is read.
    const batch = [...waiting, ...jobs];
    waiting = [];
    await run(batch);
  }
  if (waiting.length) await run(waiting);
  const heardByTrack = tracks.map((track) => {
    result.billed_seconds = Math.max(result.billed_seconds, track.seconds);
    return {
      role: track.role,
      utterances: stitchSpeakers(
        track.heard.map((utterances, n) => ({
          window: track.windows[n]!,
          utterances,
        })),
      ).filter((u) => u.text.trim()),
    };
  });
  // Turns are split once every track is stitched, since a split on one track
  // depends on when the others spoke. Bleed is tagged after, on each piece:
  // tagging asks whether half a range lies under system audio, and a 52 s
  // mic block spanning both parties' turns would be judged as a whole, its
  // own speech and any picked-up remote speech averaged together. Tagged
  // per turn, a piece the person said while the system was quiet is kept
  // and a piece the mic heard from the system is suppressed. The split reads
  // only words, so the order never changes where a split falls.
  const turns = splitTurns(heardByTrack.map((t) => t.utterances));
  heardByTrack.forEach(({ role }, k) => {
    const utterances = turns[k]!.filter((u) => u.text.trim());
    if (role === "mic") {
      if (!utterances.length) return;
      result.speakers.push({ key: "mic", raw_label: "self", role: "self" });
      const bleed = bleedTags
        ? tagBleed(utterances, bleedTags)
        : utterances.map(() => false);
      utterances.forEach((u, i) =>
        result.segments.push({
          speaker: "mic",
          start_ms: u.startMs,
          end_ms: u.endMs,
          text: u.text,
          bleed_suppressed: bleed[i]!,
        }),
      );
    } else {
      for (const label of new Set(utterances.map((u) => u.speakerLabel)))
        result.speakers.push({
          key: `system:${label}`,
          raw_label: label,
          role: "remote",
        });
      for (const u of utterances)
        result.segments.push({
          speaker: `system:${u.speakerLabel}`,
          start_ms: u.startMs,
          end_ms: u.endMs,
          text: u.text,
          bleed_suppressed: false,
        });
    }
  });
  // Both tracks' turns, interleaved by when they began.
  result.segments.sort(
    (a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms,
  );
  return result;
}
