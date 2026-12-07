import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Glob } from "bun";

const srcRoot = fileURLToPath(new URL("../src", import.meta.url));

test("server/src has zero runtime circular import cycles", () => {
  const files = [...new Glob("**/*.{ts,tsx}").scanSync(srcRoot)]
    .map((file) => resolve(srcRoot, file))
    .sort();
  expect(files.length).toBeGreaterThan(20);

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
    const transpiler = new Bun.Transpiler({
      loader: file.endsWith(".tsx") ? "tsx" : "ts",
    });
    const edges = new Set<string>();
    for (const imp of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (imp.kind !== "import-statement" || !imp.path.startsWith("."))
        continue;
      const target = resolveRelative(file, imp.path);
      if (target) edges.add(target);
    }
    graph.set(file, [...edges].sort());
  }

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map(files.map((file) => [file, WHITE]));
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
            .map((file) => relative(srcRoot, file))
            .join(" -> "),
        );
      } else if (state === WHITE) {
        visit(next);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  };

  for (const file of files) if (color.get(file) === WHITE) visit(file);

  expect(cycles).toEqual([]);
});
