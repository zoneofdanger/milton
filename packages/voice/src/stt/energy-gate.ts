// Deterministic signal checks around speech-to-text, all on 16-bit mono PCM:
// - the energy gate: a provider hallucinates words on pure digital silence (a
//   muted mic), so a track or window with no speech region is never sent, and
//   stray artifacts outside every region are dropped;
// - the window planner: gemini-3.5-transcribe diarizes at most 30 minutes per
//   request, so longer tracks are cut at silence into overlapping windows;
// - the speaker stitcher: labels restart in every window, so each window's
//   labels are matched to the track's through the words both heard;
// - the turn splitter: a provider's utterance can hold one speaker's whole run,
//   so it is broken at word-time silences, chiefly where another track spoke;
// - the bleed tagger: the mic picks up the call's own audio, so mic speech the
//   system track overlapped is tagged;
// - the echo separator: one mic turn can hold the call's audio and the person's
//   reply, so the words the system track also has are cut out of it.
// Thresholds are the ones Phase 0 measured (docs/voice.md), except the gate's
// noise floor and lower bound, measured later on synthetic speech and noise,
// the turn splitter's, which are chosen and not yet measured, and the echo
// separator's, measured on simulated calls; reasons are beside each.
import {
  GEMINI_CHUNK_MAX_MS,
  SAMPLE_RATE_HZ,
  type TimeRange,
} from "../types.ts";
import type { TranscribedUtterance, TranscribedWord } from "./provider.ts";

/** Gate: 30 ms frames; speech when 10 or more frames in a row (300 ms) are
 * above the threshold, which is GATE_MARGIN_DB over the noise floor, held
 * between the two bounds below. Letting a run cross short gaps would find a
 * few more clipped one-word replies, but typing in a quiet room would pass
 * four times as often. */
export const GATE_FRAME_MS = 30;
export const GATE_MIN_FRAMES = 10;
/** The noise floor is the level a tenth of a minute's frames are at or under.
 * Even unbroken speech falls far under its own level for a tenth of the time
 * (between words, in stop consonants); at a fifth, it raised its own floor and
 * up to a third of its sentences were lost. */
export const GATE_FLOOR_SHARE = 0.1;
/** Each minute has its own floor, so a fan that starts or stops mid-call is
 * judged against itself, and at most the minute it changes in is misjudged.
 * With one floor for the whole track, all of the fan passed as speech, or
 * quiet speech after it was lost. */
export const GATE_FLOOR_MS = 60_000;
/** Steady noise (hiss, hum, a pulsing fan) held 300 ms at most 6 dB over its
 * own floor. 9 leaves room above that; at 12, one short reply in five was lost
 * 17 dB above the room's noise, against one in thirty at 9. */
export const GATE_MARGIN_DB = 9;
/** The threshold's bounds. At most -40 dBFS, so loud speech is found whatever
 * is behind it. At least -70 dBFS, just above a quiet room through a
 * built-in mic at low input volume (-72 to -81), so a muted track or that
 * room's own noise is never sent. */
export const GATE_MAX_DBFS = -40;
export const GATE_MIN_DBFS = -70;
/** Overlap tagging: 20 ms frames; system audio above -50 dBFS tags the mic in
 * that frame and the next 200 ms (acoustic delay and reverb). */
export const BLEED_FRAME_MS = 20;
export const BLEED_THRESHOLD_DBFS = -50;
export const BLEED_LOOKBACK_MS = 200;
/** A mic segment is bleed when at least half its frames are tagged. */
export const BLEED_MIN_SHARE = 0.5;
/** Words both windows heard, used to match labels, come from this much audio
 * before each cut. */
export const WINDOW_OVERLAP_MS = 30_000;

/** Frame energies in dBFS: 10 log10 of the mean square of samples scaled to
 * [-1, 1), floored at -120 for digital silence. A typed array: a 4-hour
 * track has 720,000 frames of 20 ms. */
export function frameDbfs(
  pcm: Int16Array,
  frameMs: number,
  sampleRate = SAMPLE_RATE_HZ,
): Float64Array {
  const size = Math.round((frameMs / 1000) * sampleRate);
  const out = new Float64Array(Math.floor(pcm.length / size));
  for (let f = 0; f < out.length; f++) {
    let sum = 0;
    for (let k = f * size, end = k + size; k < end; k++)
      sum += (pcm[k]! / 32768) ** 2;
    out[f] = 10 * Math.log10(sum / size + 1e-12);
  }
  return out;
}

export interface GateResult {
  /** Speech regions, in milliseconds from the start of the PCM. */
  regions: TimeRange[];
  peakDbfs: number;
  hasSpeech: boolean;
}

/** The gate's threshold for the minute of frames starting at `from`. A last
 * part-minute is judged on the whole minute before the end, since a few
 * seconds may be all speech. */
function gateThreshold(db: Float64Array, from: number): number {
  const minute = GATE_FLOOR_MS / GATE_FRAME_MS;
  const start = Math.max(0, Math.min(from, db.length - minute));
  const sorted = db.slice(start, start + minute).sort();
  const floor = sorted[Math.floor(GATE_FLOOR_SHARE * (sorted.length - 1))]!;
  return Math.min(
    GATE_MAX_DBFS,
    Math.max(GATE_MIN_DBFS, floor + GATE_MARGIN_DB),
  );
}

/** The energy gate over a track or window. */
export function detectSpeech(
  pcm: Int16Array,
  { sampleRate = SAMPLE_RATE_HZ, minFrames = GATE_MIN_FRAMES } = {},
): GateResult {
  const db = frameDbfs(pcm, GATE_FRAME_MS, sampleRate);
  const regions: TimeRange[] = [];
  let run = 0;
  let threshold = GATE_MAX_DBFS;
  for (let i = 0; i <= db.length; i++) {
    if (i < db.length && i % (GATE_FLOOR_MS / GATE_FRAME_MS) === 0)
      threshold = gateThreshold(db, i);
    if (i < db.length && db[i]! > threshold) {
      run++;
      continue;
    }
    if (run >= minFrames)
      regions.push({
        startMs: (i - run) * GATE_FRAME_MS,
        endMs: i * GATE_FRAME_MS,
      });
    run = 0;
  }
  // A loop, not Math.max(...db): a 4-hour track has 480,000 frames.
  const peakDbfs = db.reduce((peak, d) => (d > peak ? d : peak), -120);
  return { regions, peakDbfs, hasSpeech: regions.length > 0 };
}

/** Whether a range touches a speech region, allowing tolerance for
 * timestamp error at either side. */
export function overlapsSpeech(
  range: TimeRange,
  regions: readonly TimeRange[],
  toleranceMs = 500,
): boolean {
  return regions.some(
    (r) =>
      range.startMs <= r.endMs + toleranceMs &&
      range.endMs >= r.startMs - toleranceMs,
  );
}

/** One request's audio: [startMs, endMs), less `skip` when it has one. It
 * owns the utterances that start in [ownedStartMs, ownedEndMs); the audio
 * before ownedStartMs is shared with the previous window, for stitching. */
export interface TranscribeWindow extends TimeRange {
  ownedStartMs: number;
  ownedEndMs: number;
  hasSpeech: boolean;
  /** A long pause right after the window's shared audio, not sent: the
   * shared audio (the 30 s before the cut, which end in speech) is spliced
   * to the speech after the pause. */
  skip?: TimeRange;
}

/** The track-time ranges a window sends, in order. */
export const windowPieces = (w: TranscribeWindow): TimeRange[] =>
  w.skip
    ? [
        { startMs: w.startMs, endMs: w.skip.startMs },
        { startMs: w.skip.endMs, endMs: w.endMs },
      ]
    : [{ startMs: w.startMs, endMs: w.endMs }];

/** How much audio a window sends. */
export const sentMs = (w: TranscribeWindow) =>
  windowPieces(w).reduce((sum, p) => sum + p.endMs - p.startMs, 0);

/** How far into a pause a cut falls after the speech before it (or the
 * pause's middle, when that is sooner). The next window's shared audio is the
 * overlap before the cut, and labels are matched on the words both windows
 * heard there, so the cut must sit just after speech: in the middle of a
 * pause of a minute or more, the shared audio would be silent, no label would
 * be matched, and every speaker after the pause would read as new. A second
 * keeps a word whose quiet end falls under the gate's threshold, or whose
 * timestamp runs late (the stitcher allows 250 ms), before the cut; a word
 * across the cut is split there by word start, so nothing is lost either
 * way. The same second is kept before speech where a window's audio starts
 * after a pause, for a quiet first word. */
export const CUT_AFTER_SPEECH_MS = 1_000;

/** A pause at least this long is not sent where a window's audio would
 * start or end in it: before the track's first speech, after its last, and
 * after a cut, where the next window splices its shared audio to the speech
 * after the pause. A shorter one is sent: skipping it saves less audio than
 * the 30 s of shared audio the next window sends again anyway. A pause
 * inside a window that is not cut there is still sent. */
export const SKIP_PAUSE_MS = WINDOW_OVERLAP_MS;

/** Cuts a track into windows that send at most maxWindowMs (shared audio
 * included). Each cut falls just after the speech before a pause
 * (CUT_AFTER_SPEECH_MS): at the last pause before the bound when no speech
 * follows it before the bound, else at the latest pause in the window's
 * second half, else at the bound when speech never pauses. A long pause
 * (SKIP_PAUSE_MS) is never sent at a window's edge: the first window starts
 * at the first speech, the last ends after the last, and a window after a
 * cut at a pause starts its own audio at the next speech, its shared audio
 * the 30 s before the cut spliced in front (skip). A window with no speech
 * region in the time it owns is marked, so it is never sent: speech in its
 * shared audio belongs to the window before. */
export function planWindows(
  durationMs: number,
  regions: readonly TimeRange[],
  { maxWindowMs = GEMINI_CHUNK_MAX_MS, overlapMs = WINDOW_OVERLAP_MS } = {},
): TranscribeWindow[] {
  if (overlapMs * 2 >= maxWindowMs)
    throw new Error("overlap must be under half the window");
  const sorted = [...regions].sort((a, b) => a.startMs - b.startMs);
  if (!sorted.length)
    return [window(0, durationMs, 0, durationMs, undefined, sorted)];
  const gaps: number[] = [];
  const cutIn = (from: number, to: number) =>
    Math.min(Math.floor((from + to) / 2), from + CUT_AFTER_SPEECH_MS);
  let speechEnd = 0;
  for (const r of sorted) {
    if (r.startMs > speechEnd) gaps.push(cutIn(speechEnd, r.startMs));
    speechEnd = Math.max(speechEnd, r.endMs);
  }
  if (durationMs > speechEnd) gaps.push(cutIn(speechEnd, durationMs));
  /** Where audio worth sending resumes at or after t: a second before the
   * next speech, or t itself when speech runs through it. */
  const resumeAt = (t: number) => {
    const next = sorted.find((r) => r.endMs > t);
    return next ? Math.max(t, next.startMs - CUT_AFTER_SPEECH_MS) : durationMs;
  };
  // A long silence before the first speech or after the last is not sent.
  const first = resumeAt(0);
  const tail = Math.min(durationMs, speechEnd + CUT_AFTER_SPEECH_MS);
  const end = durationMs - tail >= SKIP_PAUSE_MS ? tail : durationMs;
  let start = first >= SKIP_PAUSE_MS ? first : 0;
  let skip: TimeRange | undefined;
  const windows: TranscribeWindow[] = [];
  let owned = 0;
  while (true) {
    // The window's own audio starts at `from`, after any shared audio
    // spliced in front of it, which counts against the bound.
    const lead = skip ? skip.startMs - start : 0;
    const from = skip ? skip.endMs : start;
    const limit = from + maxWindowMs - lead;
    if (end <= limit) {
      windows.push(window(start, end, owned, durationMs, skip, sorted));
      return windows;
    }
    const before = gaps.filter((g) => g > owned && g <= limit);
    const last = before.at(-1);
    // Silence from the last pause to the bound: cut there, wherever it falls.
    const quiet =
      last !== undefined &&
      !sorted.some((r) => r.startMs > last && r.startMs < limit);
    const half =
      from > owned ? from + (limit - from) / 2 : owned + maxWindowMs / 2;
    const cut = quiet ? last : (before.filter((g) => g > half).at(-1) ?? limit);
    windows.push(window(start, cut, owned, cut, skip, sorted));
    owned = cut;
    const resume = resumeAt(cut);
    skip =
      resume - cut >= SKIP_PAUSE_MS
        ? { startMs: cut, endMs: resume }
        : undefined;
    start = Math.max(0, cut - overlapMs);
  }
}

function window(
  startMs: number,
  endMs: number,
  ownedStartMs: number,
  ownedEndMs: number,
  skip: TimeRange | undefined,
  regions: readonly TimeRange[],
): TranscribeWindow {
  return {
    startMs,
    endMs,
    ownedStartMs,
    ownedEndMs,
    hasSpeech: overlapsSpeech(
      { startMs: ownedStartMs, endMs: ownedEndMs },
      regions,
      0,
    ),
    ...(skip ? { skip } : {}),
  };
}

const normalize = (word: string) =>
  word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");

/** Joins per-window transcripts into one, with labels that hold across the
 * track. Window 0's labels become speaker_1, speaker_2, ... in order of first
 * appearance. Each later window's label takes the track label whose words it
 * matched most often in the shared audio (same word, starts within
 * toleranceMs; at least minVotes, one to one); an unmatched label is a new
 * speaker. Each window keeps only the utterances it owns; one crossing a cut
 * is split at it by word start, so no speech is lost or doubled. */
export function stitchSpeakers(
  windows: readonly {
    window: TranscribeWindow;
    utterances: readonly TranscribedUtterance[];
  }[],
  { toleranceMs = 250, minVotes = 2 } = {},
): TranscribedUtterance[] {
  const out: TranscribedUtterance[] = [];
  let next = 1;
  for (const [k, { window: w, utterances }] of windows.entries()) {
    const map = new Map<string, string>();
    if (k > 0) {
      const shared = (u: { startMs: number }) =>
        u.startMs >= w.startMs && u.startMs < w.ownedStartMs;
      const heard = out.flatMap((u) =>
        u.words
          .filter(shared)
          .map((word) => ({ ...word, label: u.speakerLabel })),
      );
      const votes = new Map<string, number>();
      for (const u of utterances)
        for (const word of u.words.filter(shared)) {
          const text = normalize(word.text);
          if (!text) continue;
          let best: (typeof heard)[number] | undefined;
          for (const h of heard)
            if (
              normalize(h.text) === text &&
              Math.abs(h.startMs - word.startMs) <= toleranceMs &&
              (!best ||
                Math.abs(h.startMs - word.startMs) <
                  Math.abs(best.startMs - word.startMs))
            )
              best = h;
          if (!best) continue;
          const key = `${u.speakerLabel}\u0000${best.label}`;
          votes.set(key, (votes.get(key) ?? 0) + 1);
        }
      const taken = new Set<string>();
      for (const [key, n] of [...votes].sort(
        (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
      )) {
        const [local, global] = key.split("\u0000") as [string, string];
        if (n < minVotes || map.has(local) || taken.has(global)) continue;
        map.set(local, global);
        taken.add(global);
      }
    }
    const last = k === windows.length - 1;
    for (const u of utterances) {
      let kept: TranscribedUtterance | undefined = u;
      if (k > 0 && u.startMs < w.ownedStartMs) {
        // Begun in the shared audio: the previous window kept only its words
        // before the cut, so this window keeps the rest; without words, the
        // side holding its midpoint keeps it whole.
        if (u.endMs <= w.ownedStartMs) continue;
        kept =
          u.words.length > 0
            ? suffix(
                u,
                (word) =>
                  word.startMs >= w.ownedStartMs &&
                  (last || word.startMs < w.ownedEndMs),
              )
            : (u.startMs + u.endMs) / 2 >= w.ownedStartMs
              ? u
              : undefined;
      } else if (u.startMs >= w.ownedEndMs && !last) continue;
      // Running past the cut: the next window owns the words after it.
      if (
        kept &&
        !last &&
        kept.startMs < w.ownedEndMs &&
        kept.endMs > w.ownedEndMs
      )
        kept =
          kept.words.length > 0
            ? suffix(kept, (word) => word.startMs < w.ownedEndMs)
            : (kept.startMs + kept.endMs) / 2 < w.ownedEndMs
              ? kept
              : undefined;
      if (!kept) continue;
      if (!map.has(u.speakerLabel))
        map.set(u.speakerLabel, `speaker_${next++}`);
      out.push({ ...kept, speakerLabel: map.get(u.speakerLabel)! });
    }
  }
  return out;
}

/** The utterance cut to the words that pass, its text and times rebuilt from
 * them; undefined when none pass. */
function suffix(
  u: TranscribedUtterance,
  keep: (word: TranscribedWord) => boolean,
): TranscribedUtterance | undefined {
  const words = u.words.filter(keep);
  return words.length ? withWords(u, words) : undefined;
}

/** The utterance holding only these words (at least one), its text and times
 * rebuilt from them. */
function withWords(
  u: TranscribedUtterance,
  words: TranscribedWord[],
): TranscribedUtterance {
  return {
    ...u,
    words,
    text: words.map((word) => word.text).join(" "),
    startMs: words[0]!.startMs,
    endMs: words.at(-1)!.endMs,
  };
}

/** No turn break in a silence shorter than this, even when another track
 * spoke in it: gaps between words of one fluent phrase are mostly under
 * 300 ms, so a shorter gap is cross-talk or a back-channel ("mm-hmm") over
 * the middle of a phrase, and breaking there would shred the sentence. */
export const TURN_MIN_GAP_MS = 300;
/** A silence this long between two words is a new turn even when no other
 * track spoke in it: a breath or a hesitation inside a sentence rarely
 * lasts a second, so 2 s marks a new thought, and a monologue or a
 * one-track recording still reads as paragraphs, not one block. */
export const TURN_PAUSE_MS = 2_000;

/** Breaks each track's utterances into turns at their word timestamps. A
 * provider may return one utterance per diarized speaker run, and a track
 * with one speaker is one run even across the other party's turns, so a
 * call would read as two blocks. An utterance is split between two
 * consecutive words when the silence between them is at least pauseMs, or
 * at least minGapMs and a word of another track (another utterance list
 * here) starts inside it. An utterance that is not split is returned as it
 * was; each piece of one that is keeps its speaker, its text is rebuilt
 * from its words as a cut is, and its times are its first and last word's.
 * An utterance without words is left whole. The pieces' words, in order,
 * are exactly the original's. Tracks come back in the order given. */
export function splitTurns(
  tracks: readonly (readonly TranscribedUtterance[])[],
  { minGapMs = TURN_MIN_GAP_MS, pauseMs = TURN_PAUSE_MS } = {},
): TranscribedUtterance[][] {
  const starts = tracks.map((track) =>
    track.flatMap((u) => u.words.map((word) => word.startMs)),
  );
  return tracks.map((track, t) => {
    const others = starts
      .filter((_, k) => k !== t)
      .flat()
      .sort((a, b) => a - b);
    // Whether another track has a word starting in (fromMs, toMs).
    const spokeIn = (fromMs: number, toMs: number) => {
      let lo = 0;
      let hi = others.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (others[mid]! <= fromMs) lo = mid + 1;
        else hi = mid;
      }
      return lo < others.length && others[lo]! < toMs;
    };
    return track.flatMap((u) => {
      const pieces: TranscribedWord[][] = [];
      let run: TranscribedWord[] = [];
      for (const word of u.words) {
        const prev = run.at(-1);
        if (prev) {
          const gap = word.startMs - prev.endMs;
          if (
            gap >= pauseMs ||
            (gap >= minGapMs && spokeIn(prev.endMs, word.startMs))
          ) {
            pieces.push(run);
            run = [];
          }
        }
        run.push(word);
      }
      if (!pieces.length) return [u];
      pieces.push(run);
      return pieces.map((words) => withWords(u, words));
    });
  });
}

/** Per 20 ms frame of the system track, 1 where mic audio in that frame may
 * be the call's own sound: system audio above the threshold in that frame or
 * in the lookback before it; else 0. One byte a frame, held for the whole
 * stage. */
export function overlapTags(
  systemPcm: Int16Array,
  {
    sampleRate = SAMPLE_RATE_HZ,
    thresholdDbfs = BLEED_THRESHOLD_DBFS,
    lookbackMs = BLEED_LOOKBACK_MS,
  } = {},
): Uint8Array {
  const db = frameDbfs(systemPcm, BLEED_FRAME_MS, sampleRate);
  const lookback = Math.floor(lookbackMs / BLEED_FRAME_MS);
  const tags = new Uint8Array(db.length);
  let lastActive = -Infinity;
  for (let k = 0; k < db.length; k++) {
    if (db[k]! > thresholdDbfs) lastActive = k;
    tags[k] = k - lastActive <= lookback ? 1 : 0;
  }
  return tags;
}

/** For each mic segment, whether it is bleed: at least minShare of its 20 ms
 * frames are tagged. Frames past the system track's end are untagged. */
export function tagBleed(
  segments: readonly TimeRange[],
  tags: Uint8Array,
  { minShare = BLEED_MIN_SHARE } = {},
): boolean[] {
  return segments.map(({ startMs, endMs }) => {
    const first = Math.floor(startMs / BLEED_FRAME_MS);
    const end = Math.max(first + 1, Math.ceil(endMs / BLEED_FRAME_MS));
    let tagged = 0;
    for (let k = first; k < end; k++) if (tags[k]) tagged++;
    return tagged / (end - first) >= minShare;
  });
}

/** Fewest words in a row, the same on both tracks, that are an echo. People
 * do say one or two words in unison ("thank you", "bye bye"), and any two
 * people talking at once share a "the" now and then. A phrase of three takes
 * longer to say than ECHO_LATE_MS, so the person repeating it after the
 * remote comes too late to match. */
export const ECHO_MIN_WORDS = 3;
/** How much later than the system track the mic may have a word: speakers and
 * room add up to about 200 ms (BLEED_LOOKBACK_MS), and each track's word
 * times are off by 60 to 120 ms. */
export const ECHO_LATE_MS = 500;
/** How much earlier: an echo never comes first, so this is timestamp error
 * alone, on both tracks. A person's own voice can come back on the system
 * track (a colleague's laptop in the same room), and there the mic is first
 * by the call's delay: those words are the person's. */
export const ECHO_EARLY_MS = 250;
/** How much earlier a whole run may be on average, where timestamp errors
 * mostly cancel: keeps the person's words from a call that returns them
 * sooner than ECHO_EARLY_MS. At 50, errors of 120 ms hid many echoes. */
export const ECHO_MEAN_EARLY_MS = 100;
/** A word between two echoed words is the remote's word there, misheard, when
 * at least this share of its letters agree ("Donna" for "Dana" is 0.6). Any
 * other is kept: it may be the person's "yeah" over the remote's word. */
export const ECHO_MIN_SIMILARITY = 0.5;

/** 1 less the edit distance over the longer word's length. */
function similarity(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next.push(
        Math.min(
          row[j]! + 1,
          next[j - 1]! + 1,
          row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    row = next;
  }
  return 1 - row[b.length]! / Math.max(a.length, b.length, 1);
}

/** Finds, among words, the one with this text that starts nearest a time. */
function nearestWord(words: readonly TranscribedWord[], texts: string[]) {
  const byText = new Map<string, number[]>();
  texts.forEach((text, i) => {
    if (!text) return;
    const at = byText.get(text);
    if (at) at.push(i);
    else byText.set(text, [i]);
  });
  const start = (i: number) => words[i]!.startMs;
  for (const at of byText.values()) at.sort((a, b) => start(a) - start(b));
  return (text: string, ms: number): number | undefined => {
    const at = byText.get(text);
    if (!at) return undefined;
    let lo = 0;
    let hi = at.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (start(at[mid]!) < ms) lo = mid + 1;
      else hi = mid;
    }
    const before = at[lo - 1];
    const after = at[lo];
    if (before === undefined || after === undefined) return before ?? after;
    return ms - start(before) <= start(after) - ms ? before : after;
  };
}

/** For each turn, which of its words are an echo of the system track: runs of
 * ECHO_MIN_WORDS or more that the system track has too, in the same order and
 * at nearly the same time. Two words match when each is the other's nearest
 * of that text, so when the remote says "Friday" once and the mic has it
 * twice, only the nearer is the echo and the person's repeat is not. */
function echoedWords(
  turns: readonly TranscribedUtterance[],
  system: readonly TranscribedUtterance[],
): boolean[][] {
  const said = system
    .flatMap((u) => u.words)
    .sort((a, b) => a.startMs - b.startMs);
  const heard = turns.flatMap((u) => u.words);
  const saidTexts = said.map((word) => normalize(word.text));
  const heardTexts = heard.map((word) => normalize(word.text));
  const nearestSaid = nearestWord(said, saidTexts);
  const nearestHeard = nearestWord(heard, heardTexts);
  /** How much later the mic has its word i than the system has its word s. */
  const lateBy = (i: number, s: number) => heard[i]!.startMs - said[s]!.startMs;
  let first = 0;
  return turns.map(({ words }) => {
    const from = first;
    first += words.length;
    const match = words.map((word, k) => {
      const text = heardTexts[from + k]!;
      const s = nearestSaid(text, word.startMs);
      if (s === undefined) return undefined;
      const late = lateBy(from + k, s);
      return late <= ECHO_LATE_MS &&
        late >= -ECHO_EARLY_MS &&
        nearestHeard(text, said[s]!.startMs) === from + k
        ? s
        : undefined;
    });
    for (let k = 1; k < words.length - 1; k++) {
      const before = match[k - 1];
      if (match[k] !== undefined || before === undefined) continue;
      if (
        match[k + 1] === before + 2 &&
        similarity(heardTexts[from + k]!, saidTexts[before + 1]!) >=
          ECHO_MIN_SIMILARITY
      )
        match[k] = before + 1;
    }
    const echoed = words.map(() => false);
    for (let k = 0; k < words.length;) {
      let end = k;
      let late = 0;
      while (
        match[end] !== undefined &&
        (end === k || match[end]! > match[end - 1]!)
      ) {
        late += lateBy(from + end, match[end]!);
        end++;
      }
      const run = end - k;
      if (run >= ECHO_MIN_WORDS && late / run >= -ECHO_MEAN_EARLY_MS)
        echoed.fill(true, k, end);
      k = Math.max(end, k + 1);
    }
    return echoed;
  });
}

/** Tells the person's words from the call's own sound on the mic, turn by
 * turn (as splitTurns leaves them), and cuts a turn that holds both. Words
 * the system track also has are bleed whatever the level (echoedWords). For
 * the rest, tagBleed's verdict on the whole turn is where it starts: in a
 * turn it keeps, they are kept, so nothing but an echoed word is ever dropped
 * that the whole-turn rule kept. In a turn it drops, each stretch between
 * echoes is judged again on its own, and then each phrase of it (parted by
 * TURN_MIN_GAP_MS), so a reply is not lost to the echo before it. Losing the
 * person's words is the worse mistake: the audio may be gone, so what is in
 * doubt is kept. A turn without words is judged whole. The pieces' words, in
 * order, are exactly the original's. */
export function separateEcho(
  turns: readonly TranscribedUtterance[],
  system: readonly TranscribedUtterance[],
  tags: Uint8Array,
): { turn: TranscribedUtterance; bleed: boolean }[] {
  const isBleed = (range: TimeRange) => tagBleed([range], tags)[0]!;
  const echoed = echoedWords(turns, system);
  return turns.flatMap((turn, t) => {
    const whole = isBleed(turn);
    const { words } = turn;
    if (!words.length) return [{ turn, bleed: whole }];
    const span = (from: number, to: number) => ({
      startMs: words[from]!.startMs,
      endMs: words[to - 1]!.endMs,
    });
    const bleed = [...echoed[t]!];
    for (let from = 0; whole && from < words.length;) {
      let to = from + 1;
      while (to < words.length && echoed[t]![to] === echoed[t]![from]) to++;
      if (!echoed[t]![from] && isBleed(span(from, to)))
        for (let a = from, b = from + 1; b <= to; b++)
          if (
            b === to ||
            words[b]!.startMs - words[b - 1]!.endMs >= TURN_MIN_GAP_MS
          ) {
            bleed.fill(isBleed(span(a, b)), a, b);
            a = b;
          }
      from = to;
    }
    const pieces: { turn: TranscribedUtterance; bleed: boolean }[] = [];
    for (let from = 0, to = 1; to <= words.length; to++)
      if (to === words.length || bleed[to] !== bleed[from]) {
        pieces.push({
          turn:
            to - from === words.length
              ? turn
              : withWords(turn, words.slice(from, to)),
          bleed: bleed[from]!,
        });
        from = to;
      }
    return pieces;
  });
}
