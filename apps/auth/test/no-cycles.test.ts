import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Glob } from "bun";

const srcRoot = fileURLToPath(new URL("../src", import.meta.url));

type Token = { kind: "ident" | "string" | "punct"; value: string };

const REGEX_PRECEDING_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "&",
  "|",
  "?",
  "+",
  "-",
  "*",
  "%",
  "^",
  "~",
  "<",
  ">",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
  "do",
]);

/** Tokenize TypeScript/TSX source enough to extract static, dynamic, and
 * type-level module specifiers while ignoring comments and string contents. */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const templateBraceDepth: number[] = [];
  let i = 0;

  const canStartRegex = () => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.kind === "punct") return REGEX_PRECEDING_PUNCT.has(prev.value);
    if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    return false;
  };

  const skipTemplateTail = () => {
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === "\\") {
        i += 2;
      } else if (ch === "`") {
        i++;
        return;
      } else if (ch === "$" && source[i + 1] === "{") {
        i += 2;
        templateBraceDepth.push(1);
        return;
      } else {
        i++;
      }
    }
  };

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/"))
        i++;
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex()) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < source.length && source[j] !== "\n") {
        const rc = source[j]!;
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          j++;
          while (j < source.length && /[a-z]/i.test(source[j]!)) j++;
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        i = j;
        tokens.push({ kind: "punct", value: "/" });
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let value = "";
      let closed = false;
      while (j < source.length && source[j] !== "\n") {
        const sc = source[j]!;
        if (sc === "\\") {
          if (j + 1 < source.length) value += source[j + 1]!;
          j += 2;
          continue;
        }
        if (sc === ch) {
          j++;
          closed = true;
          break;
        }
        value += sc;
        j++;
      }
      if (closed) {
        tokens.push({ kind: "string", value });
        i = j;
        continue;
      }
      // Unterminated quote on a line (e.g. an apostrophe in JSX text): treat as text.
      i++;
      continue;
    }
    if (ch === "`") {
      i++;
      skipTemplateTail();
      continue;
    }
    if (templateBraceDepth.length > 0) {
      if (ch === "{") {
        templateBraceDepth[templateBraceDepth.length - 1]!++;
      } else if (ch === "}") {
        const remaining = --templateBraceDepth[templateBraceDepth.length - 1]!;
        if (remaining === 0) {
          templateBraceDepth.pop();
          i++;
          skipTemplateTail();
          continue;
        }
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_$]/.test(source[j]!)) j++;
      tokens.push({ kind: "ident", value: source.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i++;
  }
  return tokens;
}

/** Extract all relative module specifiers from a TS/TSX file: static
 * import/export (value and type-only), dynamic import(...), and inline TS
 * import("...") type queries. */
function extractRelativeSpecifiers(source: string, isTsx: boolean): string[] {
  const specifiers = new Set<string>();
  const transpiler = new Bun.Transpiler({ loader: isTsx ? "tsx" : "ts" });
  for (const imp of transpiler.scanImports(source)) {
    if (imp.path.startsWith(".")) specifiers.add(imp.path);
  }

  const tokens = tokenize(source);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const next2 = tokens[i + 2];

    if (tok.kind === "ident" && tok.value === "import" && prev?.value !== ".") {
      // Side-effect import: import "./foo.ts"
      if (next?.kind === "string" && next.value.startsWith(".")) {
        specifiers.add(next.value);
      }
      // Dynamic import("./foo.ts") or inline TS type query import("./foo.ts").T
      if (
        next?.kind === "punct" &&
        next.value === "(" &&
        next2?.kind === "string" &&
        next2.value.startsWith(".")
      ) {
        specifiers.add(next2.value);
      }
    }

    // Static import/export ... from "./foo.ts" (including `import type` and `export type`)
    if (
      tok.kind === "ident" &&
      tok.value === "from" &&
      next?.kind === "string" &&
      next.value.startsWith(".") &&
      prev?.value !== "." &&
      prev?.value !== ":"
    ) {
      specifiers.add(next.value);
    }
  }

  return [...specifiers].sort();
}

function findCycles(graph: Map<string, string[]>, root: string): string[] {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const nodes = [...graph.keys()].sort();
  const color = new Map(nodes.map((node) => [node, WHITE]));
  const stack: string[] = [];
  const cycles: string[] = [];

  const visit = (node: string) => {
    color.set(node, GRAY);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const state = color.get(next);
      if (state === GRAY) {
        const start = stack.indexOf(next);
        cycles.push(
          [...stack.slice(start), next]
            .map((file) => relative(root, file))
            .join(" -> "),
        );
      } else if (state === WHITE) {
        visit(next);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  };

  for (const node of nodes) if (color.get(node) === WHITE) visit(node);
  return cycles;
}

test("cycle scanner extracts static, type-only, re-export, dynamic, and inline import() specifiers while ignoring comments and strings", () => {
  const sample = `
import { a } from "./a.ts";
import type { b } from "./b.ts";
import { type b2 } from "./b2.ts";
import "./side.ts";
export { c } from "./c.ts";
export type { d } from "./d.ts";
export * from "./e.ts";
export type * from "./f.ts";
const g = await import("./g.ts");
type H = import("./h.ts").Foo;
const re = /'/;
const text = "import('./in-string.ts') from './also-string.ts'";
const tmpl = \`import("./in-template.ts") \${await import("./in-expr.ts")}\`;
// import { fake } from "./in-line-comment.ts";
/* export type { fake2 } from "./in-block-comment.ts"; import("./in-block2.ts"); */
const label = <p>Don't worry</p>;
type AfterJsx = import("./after-jsx.ts").X;
`;
  expect(extractRelativeSpecifiers(sample, true)).toEqual([
    "./a.ts",
    "./after-jsx.ts",
    "./b.ts",
    "./b2.ts",
    "./c.ts",
    "./d.ts",
    "./e.ts",
    "./f.ts",
    "./g.ts",
    "./h.ts",
    "./in-expr.ts",
    "./side.ts",
  ]);

  const cyclic = new Map<string, string[]>([
    ["/r/adapter.ts", ["/r/mail.ts"]],
    ["/r/mail.ts", ["/r/adapter.ts"]],
  ]);
  expect(findCycles(cyclic, "/r")).toEqual([
    "adapter.ts -> mail.ts -> adapter.ts",
  ]);
});

test("apps/auth/src has zero runtime or type circular import cycles", () => {
  const files = [...new Glob("**/*.{ts,tsx}").scanSync(srcRoot)]
    .map((file) => resolve(srcRoot, file))
    .sort();
  expect(files.length).toBeGreaterThan(15);

  const fileSet = new Set(files);
  const resolveRelative = (fromFile: string, specifier: string) => {
    const base = resolve(dirname(fromFile), specifier);
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      resolve(base, "index.ts"),
      resolve(base, "index.tsx"),
    ])
      if (fileSet.has(candidate)) return candidate;
    return undefined;
  };

  const graph = new Map<string, string[]>();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const edges = new Set<string>();
    for (const specifier of extractRelativeSpecifiers(
      source,
      file.endsWith(".tsx"),
    )) {
      const target = resolveRelative(file, specifier);
      if (target) edges.add(target);
    }
    graph.set(file, [...edges].sort());
  }

  expect(findCycles(graph, srcRoot)).toEqual([]);
});
