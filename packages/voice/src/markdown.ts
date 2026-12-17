// The Markdown file a recording syncs to (~/Transcripts/YYYY/MM/...) and the
// bounded search chunks stored in voice_chunks. Both are deterministic: the
// same recording renders byte for byte the same, so a sync can compare files.
import { MAX_CHUNK_CHARS, type CaptureMode, type Chunk } from "./types.ts";

/** HH:MM:SS from milliseconds, rounded down; hours may pass 99. */
export function timestamp(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

/** A YAML double-quoted scalar: JSON's escapes are YAML's, plus the two line
 * separators JSON leaves raw and YAML would break a line at. */
export function yamlString(value: string): string {
  return JSON.stringify(value)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")
    .replaceAll("\u0085", "\\u0085");
}

/** U+2060 WORD JOINER: invisible, and accepted by no GFM autolink rule. */
const JOINER = "\u2060";

/** Text in which no GitHub-flavored renderer finds a bare link: a word
 * joiner goes inside each `://` (so `https://…`, `ftp://…`), between a
 * `www` that starts a word and its `.`, and before each `@` (an email, and
 * `mailto:` or `xmpp:` addresses). A backslash escape is not enough: renderers
 * that look for these after parsing (remark-gfm and its kin) see the escaped
 * character again and link it. A joiner already there stops another, so a
 * second pass changes nothing. The text reads the same; a search for the
 * exact address in the rendered file no longer matches. */
export function unlinkable(value: string): string {
  return value
    .replace(/:(?=\\?\/\\?\/)/g, `:${JOINER}`)
    .replace(/(?<![\p{L}\p{N}_])(www)(?=\\?\.)/giu, `$1${JOINER}`)
    .replace(/(?<![\u2060\\])(\\?)@/g, `${JOINER}$1@`);
}

/** Inline Markdown with no markup of its own: one line, with the characters
 * that start emphasis, code, links or HTML escaped, and no bare link
 * (unlinkable). */
export function escapeInline(value: string): string {
  return unlinkable(
    value
      .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[\\`*_[\]<>#|]/g, (c) => `\\${c}`),
  );
}

/** An AI-written summary made inert: its headings, lists, emphasis, quotes
 * and code stay, but nothing in it can link, load or run once the file is
 * opened in another app (speech can put `![](https://…)` in a summary). Each
 * character that starts a link, image or reference definition (`[`, `]`) or
 * raw HTML or an `<autolink>` (`<`) is escaped with a backslash, which
 * renders as that character; bare URLs, `www.` hosts and emails get a word
 * joiner (unlinkable). A backslash pair already there is kept as it is, so a
 * second pass changes nothing: a summary stored inert renders the same.
 * Inside code a backslash shows, which costs only looks. */
export function inertMarkdown(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === "\\" && i + 1 < value.length) {
      out += c + value[i + 1];
      i++;
      continue;
    }
    out += c === "[" || c === "]" || c === "<" ? `\\${c}` : c;
  }
  return unlinkable(out);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function dateParts(at: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return parts as Record<"year" | "month" | "day" | "hour" | "minute", string>;
}

/** YYYY-MM-DD-HHmm-<shortid>.md in the given time zone. The short id is the
 * recording id's first 8 hex digits, which never change, so a retitled
 * recording keeps its file. */
export function recordingFilename(
  recordedAt: Date,
  recordingId: string,
  timeZone = "UTC",
): string {
  if (!UUID.test(recordingId)) throw new Error("invalid recording id");
  const p = dateParts(recordedAt, timeZone);
  return `${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}-${recordingId.slice(0, 8)}.md`;
}

/** YYYY/MM/<filename>, relative to the Transcripts folder. */
export function recordingPath(
  recordedAt: Date,
  recordingId: string,
  timeZone = "UTC",
): string {
  const p = dateParts(recordedAt, timeZone);
  return `${p.year}/${p.month}/${recordingFilename(recordedAt, recordingId, timeZone)}`;
}

export interface RenderSpeaker {
  id: string;
  name: string;
}

export interface RenderSegment {
  speakerId: string;
  startMs: number;
  endMs: number;
  text: string;
  bleedSuppressed?: boolean;
}

export interface RenderInput {
  recording: {
    id: string;
    title: string | null;
    recordedAt: Date;
    durationMs: number | null;
    captureMode: CaptureMode;
    space?: string | null;
  };
  speakers: readonly RenderSpeaker[];
  /** In time order. Bleed-suppressed segments are left out: the system track
   * holds the same words. */
  segments: readonly RenderSegment[];
  summary?: { tldr: string; markdown: string } | null;
}

const UNTITLED = "Untitled recording";

/** The recording as Markdown: YAML frontmatter, the title, the summary (when
 * there is one) and the full transcript, one [HH:MM:SS] line per utterance. */
export function renderRecordingMarkdown(input: RenderInput): string {
  const { recording } = input;
  const names = new Map(input.speakers.map((s) => [s.id, s.name]));
  const segments = input.segments.filter(
    (s) => !s.bleedSuppressed && names.has(s.speakerId),
  );
  const spoke = [...new Set(segments.map((s) => names.get(s.speakerId)!))];
  const title = recording.title?.trim() || UNTITLED;
  const front = [
    "---",
    `id: ${yamlString(recording.id)}`,
    `title: ${yamlString(title)}`,
    `recorded_at: ${yamlString(recording.recordedAt.toISOString())}`,
    `duration: ${yamlString(timestamp(recording.durationMs ?? 0))}`,
    `capture_mode: ${yamlString(recording.captureMode)}`,
    ...(recording.space ? [`space: ${yamlString(recording.space)}`] : []),
    spoke.length ? "speakers:" : "speakers: []",
    ...spoke.map((name) => `  - ${yamlString(name)}`),
    "---",
  ];
  const body = [`# ${escapeInline(title)}`];
  if (input.summary) {
    body.push(
      `> ${escapeInline(input.summary.tldr)}`,
      "## Summary",
      inertMarkdown(input.summary.markdown.trim()),
    );
  }
  body.push(
    "## Transcript",
    ...(segments.length
      ? segments.map(
          (s) =>
            `[${timestamp(s.startMs)}] **${escapeInline(names.get(s.speakerId)!)}:** ${escapeInline(s.text)}`,
        )
      : ["_No speech was transcribed._"]),
  );
  return `${front.join("\n")}\n\n${body.join("\n\n")}\n`;
}

export interface ChunkInput {
  speakers: readonly RenderSpeaker[];
  segments: readonly RenderSegment[];
  summaryMarkdown?: string | null;
}

/** Text made safe for Postgres text and jsonb: no NUL, and no lone surrogate
 * (a cut can split a pair; the lone half becomes U+FFFD, keeping the length). */
const clean = (text: string) => text.replaceAll("\u0000", "").toWellFormed();

/** Splits text at whitespace into pieces of at most max characters; a word
 * longer than max is cut. */
function pieces(text: string, max: number): string[] {
  const out: string[] = [];
  let current = "";
  for (const word of clean(text).split(/\s+/).filter(Boolean)) {
    for (let w = word; w;) {
      const room = current ? max - current.length - 1 : max;
      if (w.length <= room) {
        current = current ? `${current} ${w}` : w;
        w = "";
      } else if (current) {
        out.push(current);
        current = "";
      } else {
        out.push(clean(w.slice(0, max)));
        w = clean(w.slice(max));
      }
    }
  }
  if (current) out.push(current);
  return out;
}

/** Search chunks for voice_chunks: transcript lines ("Name: text", bleed left
 * out) packed up to maxChars each with their time span and speakers, then the
 * summary's paragraphs packed the same way, untimed. Each kind counts its
 * chunk_index from 0. */
export function buildSearchChunks(
  input: ChunkInput,
  { maxChars = 2_000 } = {},
): Chunk[] {
  // 200 leaves room for a 100-character name and the text after it.
  if (maxChars < 200 || maxChars > MAX_CHUNK_CHARS)
    throw new Error("chunk size out of bounds");
  const names = new Map(input.speakers.map((s) => [s.id, s.name]));
  const chunks: Chunk[] = [];
  let open: Chunk | undefined;
  // The open chunk's speakers by id, so two speakers sharing a name are
  // both listed.
  let openIds = new Set<string>();
  const close = () => {
    if (open) chunks.push(open);
    open = undefined;
    openIds = new Set();
  };
  let index = 0;
  for (const s of input.segments) {
    const name = names.get(s.speakerId);
    if (s.bleedSuppressed || name === undefined) continue;
    const prefix = `${clean(name).replace(/\s+/g, " ").trim()}: `;
    const text = clean(s.text).replace(/\s+/g, " ").trim();
    if (!text) continue;
    for (const piece of pieces(text, Math.max(20, maxChars - prefix.length))) {
      const line = clean((prefix + piece).slice(0, maxChars));
      if (open && open.content.length + 1 + line.length > maxChars) close();
      if (!open)
        open = {
          kind: "transcript",
          chunkIndex: index++,
          startMs: s.startMs,
          endMs: s.endMs,
          speakerNames: [],
          content: line,
        };
      else open.content += `\n${line}`;
      open.startMs = Math.min(open.startMs!, s.startMs);
      open.endMs = Math.max(open.endMs!, s.endMs);
      if (!openIds.has(s.speakerId)) {
        openIds.add(s.speakerId);
        open.speakerNames.push(name);
      }
    }
  }
  close();
  index = 0;
  const paragraphs = clean(input.summaryMarkdown ?? "")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((p) => (p.length <= maxChars ? [p] : pieces(p, maxChars)));
  for (const p of paragraphs) {
    if (open && open.content.length + 2 + p.length > maxChars) close();
    if (!open)
      open = {
        kind: "summary",
        chunkIndex: index++,
        startMs: null,
        endMs: null,
        speakerNames: [],
        content: p,
      };
    else open.content += `\n\n${p}`;
  }
  close();
  return chunks;
}
