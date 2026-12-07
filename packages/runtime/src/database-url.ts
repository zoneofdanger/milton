export interface VerifiedDatabaseUrlOptions {
  requiredDatabase?: string;
  onInvalid: () => never;
}

export interface VerifiedDatabaseOptions {
  connectionString: string;
  ssl: { rejectUnauthorized: true };
}

// URL TLS options must not replace pg's verified defaults or select libpq's
// weaker modes. Invalid inputs delegate to the caller's coded refusal via
// `onInvalid`.
export function verifiedDatabaseOptions(
  value: string,
  { requiredDatabase, onInvalid }: VerifiedDatabaseUrlOptions,
): VerifiedDatabaseOptions {
  if (/[\r\n\0]/.test(value)) return onInvalid();
  let url: URL;
  let pathname: string;
  try {
    url = new URL(value);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return onInvalid();
  }
  const keys = [...url.searchParams.keys()];
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    new Set(keys).size !== keys.length ||
    keys.some(
      (k) =>
        /^(ssl|uselibpqcompat)/i.test(k) &&
        !["sslmode", "sslrootcert"].includes(k),
    ) ||
    !["require", "verify-full"].includes(
      url.searchParams.get("sslmode") ?? "verify-full",
    ) ||
    (requiredDatabase !== undefined && pathname !== requiredDatabase)
  )
    return onInvalid();
  // When sslmode is absent, return the URL verbatim so encoding such as `%20`
  // in `?options=-c%20...` stays intact; pg still loads `sslrootcert` into
  // `ssl.ca` with full certificate and hostname verification when present.
  if (!url.searchParams.has("sslmode"))
    return { connectionString: value, ssl: { rejectUnauthorized: true } };
  // 'require' is accepted only as an upgrade to full certificate/host validation.
  // With `sslrootcert`, keep explicit `verify-full` so pg-connection-string loads
  // `ssl.ca` without a deprecation warning; without it, drop `sslmode` so `ssl`
  // enforces verified TLS cleanly.
  if (url.searchParams.has("sslrootcert"))
    url.searchParams.set("sslmode", "verify-full");
  else url.searchParams.delete("sslmode");
  return { connectionString: url.href, ssl: { rejectUnauthorized: true } };
}
