import { databaseOptions } from "./database.ts";
import { refusal } from "./refusal.ts";
import { z } from "zod";

export const AUTH_ORIGIN = "https://auth.meetmilton.com";
export const APP_ORIGIN = "https://app.meetmilton.com";
export const ISSUER = `${AUTH_ORIGIN}/api/auth`;
export const MCP_RESOURCE = "https://mcp.meetmilton.com/mcp";
/** The voice API's resource: its origin exactly, with no trailing slash, as
 * the Mac app and the voice API name it (docs/voice.md). */
export const VOICE_RESOURCE = "https://voice.meetmilton.com";
export const FRESH_SESSION_MS = 300_000;
/** What an AI may ask for at the MCP resource, and all discovery advertises. */
export const MCP_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "milton:read",
  "milton:write",
];
/** Exactly what a Milton Voice sign-in asks for, and nothing else may. */
export const VOICE_SCOPES = ["offline_access", "milton:voice"];
export const SCOPES = [...MCP_SCOPES, "milton:voice"];
const secret = z.string().min(32).max(512);
const allowedMailFromAddress = z
  .email()
  .refine((v) => v.endsWith("@notifications.meetmilton.com"));

/** Single source of truth for allowed outbound auth sender addresses, shared by
 * startup config validation (`AUTH_MAIL_FROM`) and queued mail opening (`openMail`). */
export function isAllowedMailFromAddress(value: string): boolean {
  return allowedMailFromAddress.safeParse(value).success;
}
/** Where auth sends admissions: the milton-admit service's run.app origin, which
 * gets a Google ID token, or a loopback origin for local development and tests,
 * which does not and is refused in production. Nothing else. */
export function admissionTarget(
  value: string,
): "cloud-run" | "loopback" | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.origin !== value) return null;
  if (
    url.protocol === "https:" &&
    !url.port &&
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.run\.app$/.test(url.hostname)
  )
    return "cloud-run";
  if (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    return "loopback";
  return null;
}
const schema = z.object({
  AUTH_DATABASE_URL: z.url().refine((v) => /^postgres(ql)?:/.test(v)),
  AUTH_SECRET: secret,
  AUTH_ADMISSION_SECRET: secret,
  AUTH_ADMISSION_URL: z.string().refine((v) => admissionTarget(v) !== null),
  AUTH_RATE_SECRET: secret,
  AUTH_APP_CLIENT_ID: z.string().min(1).max(256),
  AUTH_GOOGLE_CLIENT_ID: z.string().min(1),
  AUTH_GOOGLE_CLIENT_SECRET: z.string().min(1),
  AUTH_GITHUB_CLIENT_ID: z.string().min(1),
  AUTH_GITHUB_CLIENT_SECRET: z.string().min(1),
  AUTH_RESEND_API_KEY: z.string().min(1),
  AUTH_MAIL_FROM: allowedMailFromAddress,
  // Replies to auth mail go here, not to the sending address, which takes no
  // mail. One public address, the same everywhere, so it has a default.
  AUTH_MAIL_REPLY_TO: z.email().max(254).default("support@meetmilton.com"),
  // Cloudflare Turnstile on email sign-up, on only with both keys. The site
  // key is public and rendered into the page, so it is a plain token.
  AUTH_TURNSTILE_SITE_KEY: z
    .string()
    .regex(/^[0-9A-Za-z_-]{1,128}$/)
    .optional(),
  AUTH_TURNSTILE_SECRET_KEY: z.string().min(1).max(512).optional(),
  PORT: z.coerce.number().int().min(1024).max(65535).default(8080),
});
export type Config = z.infer<typeof schema>;
export function readConfig(env: NodeJS.ProcessEnv): Config {
  const r = schema.safeParse(env);
  if (
    !r.success ||
    (env.NODE_ENV === "production" &&
      admissionTarget(r.data.AUTH_ADMISSION_URL) !== "cloud-run") ||
    !r.data.AUTH_TURNSTILE_SITE_KEY !== !r.data.AUTH_TURNSTILE_SECRET_KEY
  )
    throw refusal("AUTH_CONFIG_INVALID", "invalid_auth_configuration");
  databaseOptions(r.data.AUTH_DATABASE_URL);
  if (
    new Set([
      r.data.AUTH_SECRET,
      r.data.AUTH_ADMISSION_SECRET,
      r.data.AUTH_RATE_SECRET,
    ]).size !== 3
  )
    throw refusal("AUTH_SECRETS_NOT_DISTINCT", "auth_secrets_must_be_distinct");
  return r.data;
}
/** Prints one log line: the event's name, then its fields as JSON. One
 * physical line however long the values (console.error would inspect an
 * object across several, each its own Cloud Logging entry), and plain text as
 * before, not a structured entry, so its severity is unchanged. */
export const logLine = (name: string, fields: object) =>
  console.error(name, JSON.stringify(fields));

export const authError = (name: string): Error & { code: string } =>
  Object.assign(new Error(name), { code: name.toUpperCase() });

export function safeError(error: unknown) {
  const e = error instanceof Error ? error : null;
  const code =
    e &&
    "code" in e &&
    typeof e.code === "string" &&
    /^[A-Z0-9_]{1,40}$/.test(e.code)
      ? e.code
      : "UNCLASSIFIED";
  return { class: e?.name === "TypeError" ? "TypeError" : "Error", code };
}
