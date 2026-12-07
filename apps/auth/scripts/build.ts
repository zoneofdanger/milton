import { mkdir, cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { versionAssets } from "@milton/theme/assets";

const base = new URL("../", import.meta.url);

export async function buildPublicAssets(outDir: string) {
  await mkdir(join(outDir, "fonts"), { recursive: true });
  let bundledCss = await readFile(new URL("src/auth.css", base), "utf8");
  for (const sheet of ["mono-split", "base"]) {
    const theme = await readFile(
      new URL(`../../../packages/theme/${sheet}.css`, import.meta.url),
      "utf8",
    );
    const themeImport = new RegExp(
      `@import\\s+(["'])\\.\\./\\.\\./\\.\\./packages/theme/${sheet}\\.css\\1\\s*;`,
      "g",
    );
    if ([...bundledCss.matchAll(themeImport)].length !== 1) {
      throw new Error(`auth_theme_import_missing_or_duplicated ${sheet}`);
    }
    bundledCss = bundledCss.replace(themeImport, () => theme);
  }
  if (/@import\b/i.test(bundledCss)) {
    throw new Error("auth_css_unresolved_import");
  }
  await writeFile(join(outDir, "auth.css"), bundledCss);
  await cp(
    new URL("../../../packages/theme/public/fonts/", import.meta.url),
    join(outDir, "fonts"),
    { recursive: true },
  );
  await cp(
    new URL("../../../packages/theme/public/favicon.svg", import.meta.url),
    join(outDir, "favicon.svg"),
  );
  versionAssets(outDir, [
    "/auth.css",
    "/favicon.svg",
    "/fonts/geist-latin-variable.woff2",
    "/fonts/jetbrains-mono-latin.woff2",
    "/fonts/jetbrains-mono-regular.woff2",
  ]);
}

if (import.meta.main) {
  await rm(new URL("dist", base), { recursive: true, force: true });
  await buildPublicAssets(new URL("dist/public/", base).pathname);
  const r = await Bun.build({
    entrypoints: [
      new URL("src/cloud-run.ts", base).pathname,
      new URL("scripts/deliver.ts", base).pathname,
      new URL("scripts/maintain.ts", base).pathname,
      new URL("src/app.tsx", base).pathname,
    ],
    outdir: new URL("dist", base).pathname,
    naming: "[name].js",
    target: "node",
    format: "esm",
    external: ["pg-native"],
  });
  if (!r.success) throw new Error("auth_build_failed");
  console.log("Auth Node bundle and local theme assets built.");
}
