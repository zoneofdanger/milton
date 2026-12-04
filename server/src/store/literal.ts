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
