import { expect } from "bun:test";
import type pg from "pg";
import { fixtureConfig } from "./fixture-config.ts";

export { fixtureConfig };

// A versioned copy of the theme assets in a temporary directory, as the build
// writes them; createApp reads it once, so callers remove it after createApp.
export async function versionedAssets() {
  const { mkdtempSync, mkdirSync, cpSync, writeFileSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { versionAssets } = await import("@milton/theme/assets");
  const theme = new URL("../../../packages/theme/public/", import.meta.url)
    .pathname;
  const assets = mkdtempSync(join(tmpdir(), "milton-auth-assets-"));
  mkdirSync(join(assets, "fonts"));
  cpSync(join(theme, "fonts"), join(assets, "fonts"), { recursive: true });
  cpSync(join(theme, "favicon.svg"), join(assets, "favicon.svg"));
  writeFileSync(
    join(assets, "auth.css"),
    '@font-face { font-family: "Geist"; src: url("/fonts/geist-latin-variable.woff2") format("woff2"); }\n'.repeat(
      8,
    ),
  );
  versionAssets(assets, [
    "/auth.css",
    "/favicon.svg",
    "/fonts/geist-latin-variable.woff2",
    "/fonts/jetbrains-mono-latin.woff2",
    "/fonts/jetbrains-mono-regular.woff2",
  ]);
  return assets;
}

// A query signed as native signs one when authorize sends the browser on,
// with `secret`; by default it expires in 10 minutes, as native's do.
export async function signQuery(
  entries: [string, string][],
  secret: string,
  exp = Math.floor(Date.now() / 1000) + 600,
) {
  const { makeSignature } = await import("better-auth/crypto");
  const { verifyOAuthQueryParams } =
    await import("@better-auth/oauth-provider");
  const query = new URLSearchParams(entries);
  query.set("exp", String(exp));
  // Native signs every parameter but sig, sorted by name then value.
  const canonical = new URLSearchParams(
    [...query].sort(([a, x], [b, y]) =>
      a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0,
    ),
  );
  query.set("sig", await makeSignature(canonical.toString(), secret));
  // The fixture signs exactly as the library verifies.
  if (exp * 1000 > Date.now())
    expect(await verifyOAuthQueryParams(query.toString(), secret)).toBe(true);
  return query;
}

// The consent page on a real provider (its database refused), and a query
// signed as native signs one when authorize sends the browser to /consent.
// `handler`, when given, stands in for native; the pages keep the provider's
// own secret.
export async function consentFixture(
  handler?: (request: Request) => Promise<Response>,
  overrides: Parameters<typeof fixtureConfig>[0] = {},
) {
  const { rmSync } = await import("node:fs");
  const { createProvider } = await import("../src/provider.ts");
  const { createApp } = await import("../src/app.tsx");
  const config = fixtureConfig(overrides);
  const refused = async () => {
    throw new Error("fixture_database_refused");
  };
  const pool = { on: () => pool, query: refused, connect: refused };
  const assets = await versionedAssets();
  const service = createProvider(config, {
    pool: pool as unknown as pg.Pool,
  });
  const app = createApp(handler ? { ...service, handler } : service, assets);
  rmSync(assets, { recursive: true, force: true });
  const sign = (
    entries: [string, string][],
    {
      secret = config.AUTH_SECRET,
      exp,
    }: { secret?: string; exp?: number } = {},
  ) => signQuery(entries, secret, exp);
  const page = async (query: URLSearchParams | string, method = "GET") =>
    app.request("https://auth.meetmilton.com/consent?" + query.toString(), {
      method,
    });
  return { sign, page, app, secret: config.AUTH_SECRET };
}
