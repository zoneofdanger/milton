// Stored text that TPS.md shows literally in a Markdown viewer
// (docs/tps-page.md, "TPS.md"). No imports, so a test can run it under Node,
// production's runtime.

/** The longest match of `run` in `text`, in one pass: a final can hold over
 * 100,000 runs, too many to spread into Math.max's arguments on Node. */
const longestRun = (text: string, run: RegExp) =>
  (text.match(run) ?? []).reduce((n, r) => Math.max(n, r.length), 0);

/** Text Markdown shows literally: a fenced block whose fence is longer than
 * any run of tildes inside it, so no heading, list, quote or inline HTML can
 * come from it. Its line endings are written as \n, so a final lone \r
 * cannot join the fence's own line ending. */
export const fenced = (text: string) => {
  const fence = "~".repeat(Math.max(3, longestRun(text, /~+/g) + 1));
  return `${fence}text\n${text.replace(/\r\n?/g, "\n")}\n${fence}`;
};
/** One line Markdown shows literally inside a heading: a code span whose
 * backtick run is longer than any inside the line, so only its own closes
 * it, padded with one space each side, which CommonMark strips, so a line
 * that starts or ends with a backtick cannot join the delimiter. Nothing in
 * a code span is read as Markdown, by CommonMark or by GitHub's autolinks
 * and emoji. The line has no line break and no leading or trailing space by
 * its column's check. */
export const codeSpan = (line: string) => {
  const tick = "`".repeat(longestRun(line, /`+/g) + 1);
  return `${tick} ${line} ${tick}`;
};
