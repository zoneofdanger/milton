// One recording's transcription (docs/voice.md): each track is checked against
// what finalize recorded, decoded, gated for speech (a silent track is never
// sent) and cut into windows of at most 25 minutes; both tracks' windows are
// transcribed a few at a time in one pool, and each track's speakers stitched
// across its windows. Then every track's utterances are split into turns at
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
import {
  STT_WRITE_TIMEOUT_MS,
  type AudioTrack,
  type TranscriptResult,
} from "./store";

const SAMPLES_PER_MS = SAMPLE_RATE_HZ / 1000;
/** Windows transcribed at once, both tracks' windows in one pool. A 4-hour
 * track is about 10 windows when its cuts fall near the 25-minute bound, and
 * up to about 20 when every cut comes at the first pause past half a window,
 * so a 4-hour dual-track call is 20 to 40 windows: 5 to 10 rounds of provider
 * calls. Whether that finishes inside one stage try (worker.ts,
 * STAGE_TIMEOUT_MS) has not been measured: no call that long has been run;
 * a try that runs out of time keeps what finished and the next try goes on
 * from there (DeadlineError). Four keeps memory bounded (each
 * window in flight holds about 48 MB, below) and Vertex AI's per-minute
 * request rate low. */
export const WINDOW_CONCURRENCY = 4;

/** How long a window's provider call is allowed to need before the stage's
 * deadline when it starts: 30 s, plus 15 s for each minute of its audio (a
 * 25-minute window: 405 s). Not measured, as no long call has been run; it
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

/** A window's kept transcript, as stored under stt-raw/ (sttResultObject);
 * or, for a window whose reply was cut off, that it was, so a retry goes
 * straight to its pieces instead of paying for the cut-off call again. */
const keptWindow = z.union([
  z.strictObject({ v: z.literal(1), truncated: z.literal(true) }),
  z.strictObject({
    v: z.literal(1),
    audioSeconds: z.number().min(0),
    utterances: z.array(
      z.strictObject({
        speakerLabel: z.string(),
        startMs: z.number(),
        endMs: z.number(),
        text: z.string(),
        words: z.array(
          z.strictObject({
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

/** A window's kept transcript, or undefined when there is none: not found
 * (never kept, or gone to the bucket's one-day rule meanwhile), or found
 * damaged, which a retry would find again (logged by class only; never its
 * text). Then the window is transcribed again, paid again. Any other
 * failure to read it (an outage, a deadline) is thrown and ends the try as
 * such, so a passing storage error never pays for a window twice. */
async function readKept(
  gcs: GcsClient,
  object: string,
  signal: AbortSignal | undefined,
) {
  let bytes;
  try {
    if (!(await gcs.head(object, { signal }))) return undefined;
    bytes = await gcs.read(object, { signal });
  } catch (error) {
    if (error instanceof GoogleError && error.status === 404) return undefined;
    throw error;
  }
  let parsed;
  try {
    parsed = keptWindow.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch (error) {
    logUnexpected("voice_read_window", error);
    return undefined;
  }
  if (!parsed.success) logUnexpected("voice_read_window", parsed.error);
  return parsed.success ? parsed.data : undefined;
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
 * window's start, one after it from the end of the skip. */
function splice(w: TranscribeWindow) {
  const pieces = windowPieces(w);
  const skip = w.skip;
  const lead = pieces[0]!.endMs - pieces[0]!.startMs;
  const toTrack = (t: number) =>
    !skip ? t : t < lead ? w.startMs + t : skip.endMs + (t - lead);
  return {
    offsetMs: skip ? 0 : w.startMs,
    pcm(track: Int16Array) {
      if (!skip)
        return track.subarray(
          w.startMs * SAMPLES_PER_MS,
          w.endMs * SAMPLES_PER_MS,
        );
      const parts = pieces.map((p) =>
        track.subarray(p.startMs * SAMPLES_PER_MS, p.endMs * SAMPLES_PER_MS),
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
      return utterances.map((u) => ({
        ...u,
        startMs: toTrack(u.startMs),
        endMs: toTrack(u.endMs),
        words: u.words.map((word) => ({
          ...word,
          startMs: toTrack(word.startMs),
          endMs: toTrack(word.endMs),
        })),
      }));
    },
  };
}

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

/** A cut-off window split into pieces of at most about half its audio,
 * planned like a track's windows (cut at pauses, sharing WINDOW_OVERLAP_MS
 * for stitching), each owning its share of the window: two when a pause
 * falls near the middle, more when the planner cuts at earlier pauses
 * (stitching takes any number). Undefined when the window is too short to
 * share that overlap and still be split. */
function pieces(w: TranscribeWindow, regions: readonly TimeRange[]) {
  const length = w.endMs - w.startMs;
  const maxWindowMs = Math.ceil(sentMs(w) / 2) + WINDOW_OVERLAP_MS;
  if (WINDOW_OVERLAP_MS * 2 >= maxWindowMs) return undefined;
  const planned = planWindows(
    length,
    regions
      .filter((r) => r.endMs > w.startMs && r.startMs < w.endMs)
      .map((r) => ({
        startMs: Math.max(0, r.startMs - w.startMs),
        endMs: Math.min(length, r.endMs - w.startMs),
      })),
    { maxWindowMs },
  ).map((p) => ({
    ...p,
    startMs: p.startMs + w.startMs,
    endMs: p.endMs + w.startMs,
    ownedStartMs: p.ownedStartMs + w.startMs,
    ownedEndMs: p.ownedEndMs + w.startMs,
    ...(p.skip
      ? {
          skip: {
            startMs: p.skip.startMs + w.startMs,
            endMs: p.skip.endMs + w.startMs,
          },
        }
      : {}),
  }));
  return planned.length >= 2 ? planned : undefined;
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
    /** Called as each newly paid window's transcript is kept: the try's
     * progress, which a retry does not pay for again. */
    onWindowKept?: () => void;
    /** Whether the stage's lease still holds; asked before every window
     * written and every provider call. */
    verifyActive?: () => Promise<boolean>;
    /** Called with each provider call's audio seconds as it returns, so the
     * period counts what was spent even if the stage later fails. A throw
     * here fails the window and throws its paid transcript away, so the
     * worker's retries a failed write and never throws (USAGE_WRITE_TRIES). */
    onProviderUsage?: (audioSeconds: number) => Promise<void>;
    concurrency?: number;
  },
  recording: {
    userId: string;
    recordingId: string;
    captureMode: CaptureMode;
    tracks: AudioTrack[];
  },
): Promise<TranscriptResult> {
  const result: TranscriptResult = {
    speakers: [],
    segments: [],
    billed_seconds: 0,
    gemini_seconds: 0,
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
  // (its bleed tags come from its samples), and then every window of both
  // tracks goes through one pool. Memory, against the worker's 4 GiB: a
  // 4-hour track is 230.4 million 16-bit samples, about 460 MB. A track's
  // file (at most about 484 MB) is held beside its samples only while it
  // decodes, and its read may hold the bytes twice for a moment as the body
  // is joined; so the peak is reading and decoding the second track beside
  // the first's samples, about 1.4 GB. A track's samples are let go once its
  // last window is encoded (sliced), and at once for a track sent whole as
  // uploaded, which is never sliced; the system track's windows come first
  // in the pool, so its samples go soon after its last window starts. Each window
  // in flight holds its verbatim FLAC (25 minutes, about 48 MB) while it
  // uploads, so four add about 200 MB. A window cut off after its track's
  // samples went reads and decodes the track again for its pieces (samples),
  // one copy a track however many of its windows need it. Arithmetic from the
  // formats; the process measured 2.3 to 2.8 GB at its peak for two 4-hour
  // tracks, garbage not yet collected included (docs/voice.md, "Long calls").
  const order = [...recording.tracks].sort((a, b) =>
    a.role === b.role ? 0 : a.role === "system" ? -1 : 1,
  );
  let bleedTags: Uint8Array | undefined;
  const planned: {
    role: AudioTrack["role"];
    object: string;
    /** The file's size as finalize recorded it. */
    bytes: number;
    /** The track's samples while a window still needs slicing from them;
     * undefined once none does (see the memory note above). */
    pcm: Int16Array | undefined;
    /** Windows not yet sliced from pcm: when none is left, pcm goes. */
    unsliced: number;
    /** The track decoded again for cut-off windows' pieces, shared by every
     * window needing it, and how many still do. */
    reread: Promise<Int16Array> | undefined;
    rereaders: number;
    /** SHA-256 of the file as read: a kept window matches these bytes only. */
    hash: string;
    durationMs: number;
    regions: TimeRange[];
    windows: TranscribeWindow[];
    /** Provider seconds of every window, kept ones included: what the
     * recording's reservation settles on. */
    seconds: number;
    /** Provider seconds paid in this run: kept windows cost nothing. */
    spent: number;
  }[] = [];
  for (const track of order) {
    // A recording deleted meanwhile has no audio left to read.
    await ensureActive();
    // The bytes finalize verified, or nothing: checked before decoding. The
    // file is let go once decoded, before the next track is read.
    let flac: Uint8Array | undefined;
    try {
      flac = await deps.gcs.read(track.object, { signal: deps.signal });
    } catch (error) {
      // The stage's time running out while a track is read: not a failure.
      if (stopped(error)) throw new DeadlineError();
      throw error;
    }
    if (flac.byteLength !== track.bytes) throw new FlacError("truncated");
    if (parseFlac(flac).durationMs !== track.duration_ms)
      throw new FlacError("unsupported_format");
    const hash = createHash("sha256").update(flac).digest("hex");
    const pcm = decodeFlac(flac);
    flac = undefined;
    const durationMs = Math.floor(pcm.length / SAMPLES_PER_MS);
    if (track.role === "system" && recording.captureMode === "dual_track")
      bleedTags = overlapTags(pcm);
    const gate = detectSpeech(pcm);
    // A silent track is never sent; its samples are let go here.
    if (!gate.hasSpeech) continue;
    const windows = planWindows(durationMs, gate.regions);
    const unsliced = windows.filter(
      (w) => w.hasSpeech && !isWhole(w, durationMs),
    ).length;
    planned.push({
      role: track.role,
      object: track.object,
      bytes: track.bytes,
      // A track sent whole is never sliced: its samples go before the next
      // track is decoded.
      pcm: unsliced ? pcm : undefined,
      unsliced,
      reread: undefined,
      rereaders: 0,
      hash,
      durationMs,
      regions: gate.regions,
      windows,
      seconds: 0,
      spent: 0,
    });
  }
  const jobs = planned.flatMap((p, t) =>
    p.windows.flatMap((w, n) => (w.hasSpeech ? [{ t, n }] : [])),
  );
  // Every call takes the stage's own signal: a failed sibling window stops
  // new windows from starting (inPool) but never aborts one in flight, so a
  // call already paid for finishes and is kept. Only the deadline aborts it.
  const signal = deps.signal;
  const now = deps.now ?? Date.now;
  /** Whether a call on this much audio may still start (callMs). */
  const timeFor = (audioMs: number) =>
    deps.deadlineAt === undefined || now() + callMs(audioMs) <= deps.deadlineAt;
  type Track = (typeof planned)[number];
  /** The samples a cut-off window's pieces are sliced from, asked for only
   * when a piece is sent (kept pieces need none): the track's own while a
   * window still needs them, else the track read, checked against the hash
   * its windows were planned from, and decoded again. Shared by every window
   * of the track being split (rereaders) and let go when the last is done. */
  const reread = (track: Track) =>
    (track.reread ??= track.pcm
      ? Promise.resolve(track.pcm)
      : (async () => {
          await ensureActive();
          const flac = await deps.gcs.read(track.object, { signal });
          if (
            flac.byteLength !== track.bytes ||
            createHash("sha256").update(flac).digest("hex") !== track.hash
          )
            throw new FlacError("truncated");
          return decodeFlac(flac);
        })());
  /** Every stt-raw/ write: the lease checked immediately before it, and the
   * write given STT_WRITE_TIMEOUT_MS from before that check (store.ts), so
   * one that passed the check lands, if at all, within the time a deletion
   * waits for before it confirms the storage gone (ACCOUNT_SETTLE_SECONDS,
   * RECORDING_SETTLE_SECONDS). */
  const guardedWrite = async (
    object: string,
    bytes: Uint8Array,
    options: { contentType?: string } = {},
  ) => {
    const limit = AbortSignal.timeout(STT_WRITE_TIMEOUT_MS);
    const bounded = signal ? AbortSignal.any([signal, limit]) : limit;
    await ensureActive();
    bounded.throwIfAborted();
    await deps.gcs.write(object, bytes, { ...options, signal: bounded });
  };
  /** One provider call on a window (or a piece of one, numbered from 1), or
   * its kept reply. */
  const call = async (
    track: Track,
    n: number,
    w: TranscribeWindow,
    /** The samples to slice from (undefined for a window sent whole), read
     * only when slicing so the call holds no reference to them after. */
    pcm: () => Int16Array | undefined | Promise<Int16Array>,
    /** Called once the window no longer needs pcm. */
    sliced: () => void,
    part?: number,
  ): Promise<TranscribedUtterance[]> => {
    // The same file, provider and window bounds: nothing else may match.
    const kept = sttResultObject(
      recording.userId,
      recording.recordingId,
      track.role,
      n,
      createHash("sha256")
        .update(
          `${track.hash}\n${deps.provider.id}\n${w.startMs}\n${w.endMs}${w.skip ? `\n${w.skip.startMs}\n${w.skip.endMs}` : ""}`,
        )
        .digest("hex")
        .slice(0, 32),
      part,
    );
    const reused = await readKept(deps.gcs, kept, signal);
    // Cut off on an earlier try: it would be again.
    if (reused && "truncated" in reused) {
      sliced();
      throw new TranscriptionError("truncated", false);
    }
    if (reused) {
      sliced();
      // Paid and counted on an earlier try: no provider call, no usage.
      track.seconds += reused.audioSeconds;
      return reused.utterances;
    }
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
          part,
        );
    /** A kept reply, written as a guarded write. A lost lease (the
     * recording or account going) is thrown; any other failure only means
     * a retry pays for the window again, so it is logged (class and code). */
    const keep = (body: KeptWindow) =>
      guardedWrite(kept, new TextEncoder().encode(JSON.stringify(body)), {
        contentType: "application/json",
      }).then(
        () => true,
        (error: unknown) => {
          if (error instanceof LeaseLostError) throw error;
          logUnexpected("voice_keep_window", error);
          return false;
        },
      );
    try {
      if (!whole) {
        const flac = encodeFlacVerbatim(sent.pcm((await pcm())!));
        sliced();
        await guardedWrite(object, flac);
      }
      await ensureActive();
      let transcript;
      try {
        transcript = await deps.provider.transcribeTrack({
          audio: { kind: "gcs", uri: deps.gcs.uri(object) },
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
        // audio counts as sent, as the provider billed it. A whole window
        // cut off remembers it was.
        if (replyArrived(error)) {
          const seconds = sentMs(w) / 1000;
          track.spent += seconds;
          await deps.onProviderUsage?.(seconds);
          if (
            !part &&
            error instanceof TranscriptionError &&
            error.code === "truncated"
          )
            await keep({ v: 1, truncated: true });
        }
        throw error;
      }
      track.seconds += transcript.audioSeconds;
      track.spent += transcript.audioSeconds;
      const utterances = sent.toTrack(transcript.utterances);
      // Counted first (it never throws), so the paid seconds count even if
      // the recording went away meanwhile. Then kept, before anything else
      // can fail, so a later failure (another window, the publish) does not
      // throw it away.
      await deps.onProviderUsage?.(transcript.audioSeconds);
      if (
        await keep({
          v: 1,
          audioSeconds: transcript.audioSeconds,
          utterances,
        })
      )
        deps.onWindowKept?.();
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
  /** One planned window. A reply cut off at the provider's output limit
   * would be cut off again: the window is split once into pieces (pieces),
   * each transcribed (one after the other, in this window's place in the
   * pool) and stitched like a track's windows. A piece cut off again fails. */
  const one = async (j: number): Promise<TranscribedUtterance[]> => {
    const { t, n } = jobs[j]!;
    const track = planned[t]!;
    const w = track.windows[n]!;
    // The track's last window to be sliced lets its samples go, whichever
    // way the window ends (sliced, kept, failed).
    let done = isWhole(w, track.durationMs);
    const sliced = () => {
      if (done) return;
      done = true;
      if (--track.unsliced === 0) track.pcm = undefined;
    };
    try {
      return await call(track, n, w, () => track.pcm, sliced);
    } catch (error) {
      sliced();
      const split =
        error instanceof TranscriptionError && error.code === "truncated"
          ? pieces(w, track.regions)
          : undefined;
      if (!split) throw error;
      track.rereaders++;
      try {
        const heard = [];
        for (const [k, piece] of split.entries())
          heard.push({
            window: piece,
            // A piece whose own time is silent is not sent, as a window's.
            utterances: piece.hasSpeech
              ? await call(
                  track,
                  n,
                  piece,
                  () => reread(track),
                  () => {},
                  k + 1,
                )
              : [],
          });
        return stitchSpeakers(heard);
      } finally {
        if (--track.rereaders === 0) track.reread = undefined;
      }
    } finally {
      sliced();
    }
  };
  let pooled;
  try {
    pooled = await inPool(
      jobs.length,
      deps.concurrency ?? WINDOW_CONCURRENCY,
      one,
      {
        canStart: (j) => {
          const w = planned[jobs[j]!.t]!.windows[jobs[j]!.n]!;
          return timeFor(sentMs(w));
        },
      },
    );
  } catch (error) {
    // Calls stopped by the stage's deadline are its time running out, not a
    // failure: what finished is kept.
    if (stopped(error)) throw new DeadlineError();
    throw error;
  }
  if (!pooled.complete) throw new DeadlineError();
  const heard = pooled.out as TranscribedUtterance[][];
  const byWindow = planned.map((p) =>
    p.windows.map((): TranscribedUtterance[] => []),
  );
  jobs.forEach(({ t, n }, j) => (byWindow[t]![n] = heard[j]!));
  const heardByTrack = planned.map((track, t) => {
    result.gemini_seconds += track.spent;
    result.billed_seconds = Math.max(result.billed_seconds, track.seconds);
    return {
      role: track.role,
      utterances: stitchSpeakers(
        byWindow[t]!.map((utterances, n) => ({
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
