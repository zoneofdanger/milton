import { createHash, createHmac } from "node:crypto";
import {
  decodeBasicCredentials,
  parseAccessTokenAuthorization,
} from "@better-auth/core/oauth2";
import type pg from "pg";
import { json, unusableInput } from "./http.ts";

export type CallerCredentials = {
  caller?: string;
  callerSecret?: string;
  bearer?: string;
};

type RateBucket = [key: string, windowSeconds: number, max: number];

// Every rate bucket, native or the wrapper's, is an HMAC'd key in
// milton_guard.take_rate: one atomic statement, no plain address stored.
export function createRateSigner(secret: string): (value: string) => string {
  return (value: string) =>
    createHmac("sha256", secret).update(value).digest("hex");
}

export function storedHash(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function extractCallerCredentials(
  request: Request,
  path: string,
  body: Record<string, unknown>,
): CallerCredentials {
  // Server-side callers (the app, assistant backends) put many people
  // behind one address, so their endpoints are keyed per client (token,
  // revoke) or per access token (UserInfo) and address, not per address.
  // The client is read as native reads it: a Basic header first, else the
  // body. A client or token that is only named, not proven, is keyed on
  // the caller's own address, so it spends nothing of anyone's elsewhere.
  let caller: string | undefined;
  let callerSecret: string | undefined;
  if (
    path === "/oauth2/token" ||
    path === "/oauth2/introspect" ||
    path === "/oauth2/revoke"
  ) {
    const authorization = request.headers.get("authorization");
    if (authorization && /^Basic +/i.test(authorization)) {
      try {
        const basic = decodeBasicCredentials(authorization);
        caller = basic.clientId;
        callerSecret = basic.clientSecret;
      } catch {
        // Native refuses it; only the network bucket applies.
      }
    } else {
      if (typeof body.client_id === "string") caller = body.client_id;
      if (typeof body.client_secret === "string")
        callerSecret = body.client_secret;
    }
  }
  // UserInfo's token, read by native's own parser (any scheme, any
  // whitespace), so both always see the same token. The wrapper refuses
  // POST UserInfo, so the header is native's only source.
  const bearer =
    path === "/oauth2/userinfo"
      ? parseAccessTokenAuthorization(
          request.headers.get("authorization") ?? undefined,
        )?.token || undefined
      : undefined;
  return { caller, callerSecret, bearer };
}

export async function checkRateGate({
  pool,
  appClientId,
  rate,
  path,
  ip,
  body,
  credentials,
  turnstileOn,
  malformed,
}: {
  pool: pg.Pool;
  appClientId: string;
  rate: (value: string) => string;
  path: string;
  ip: string;
  body: Record<string, unknown>;
  credentials: CallerCredentials;
  turnstileOn: boolean;
  malformed: () => Response;
}): Promise<Response | undefined> {
  const { caller, callerSecret, bearer } = credentials;
  // Client credentials from a Basic header, decoded above; refuse before DB work.
  if (unusableInput([caller, callerSecret])) return malformed();

  // [key, window seconds, max], taken only once the gate admits.
  const account: RateBucket[] =
    typeof body.email === "string"
      ? [[rate("account:" + body.email.toLowerCase()), 60, 10]]
      : [];
  const scoped: RateBucket[] = [];
  if (path === "/oauth2/token" && caller)
    scoped.push([rate("client:" + JSON.stringify([caller, ip])), 60, 60]);
  if (path === "/oauth2/revoke" && caller)
    scoped.push([rate("revoke:" + JSON.stringify([caller, ip])), 60, 30]);
  if (bearer)
    scoped.push([rate("userinfo:" + JSON.stringify([bearer, ip])), 60, 60]);
  // Native's own sign-up limit (3 in 10 s per network) applies only after
  // siteverify, so the gate takes the same limit first.
  if (turnstileOn) scoped.push([rate("turnstile:" + ip), 10, 3]);

  // The app proves itself by its client secret (token, introspection,
  // revocation) or by one of its own access tokens (UserInfo), each
  // compared with native's stored SHA-256/base64url hash in this same
  // statement. A token proves it only while native would still accept it:
  // unexpired, unrevoked, its client enabled, its session (if any) live,
  // and its binding current by binding_status, the check native's claims
  // extension makes, so a password change or disconnect ends it. A proven
  // app request takes its own per-address ceiling in place of the network
  // bucket and skips the scoped buckets.
  const values: unknown[] = [];
  const bind = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };
  // Evaluate `proof` strictly before `gate` so bind parameters stay ordered
  // ($1,$2 for proof, then $3..$8 for the gate buckets).
  const proof =
    caller === appClientId && callerSecret
      ? [
          'exists(select 1 from milton_auth."oauthClient"',
          `where "clientId"=${bind(caller)}`,
          `and "clientSecret"=${bind(storedHash(callerSecret))}`,
          'and "disabled" is not true)',
        ].join(" ")
      : bearer
        ? [
            'exists(select 1 from milton_auth."oauthAccessToken" t',
            'join milton_auth."oauthClient" c on c."clientId"=t."clientId"',
            `where t."token"=${bind(storedHash(bearer))}`,
            `and t."clientId"=${bind(appClientId)}`,
            'and t."revoked" is null',
            'and t."expiresAt">clock_timestamp()',
            'and c."disabled" is not true',
            'and (t."sessionId" is null or exists(select 1 from milton_auth.session s where s.id=t."sessionId" and s."expiresAt">clock_timestamp()))',
            `and milton_guard.binding_status(coalesce(t."referenceId",''),coalesce(t."userId",''),t."clientId",array(select jsonb_array_elements_text(t."scopes")),array(select jsonb_array_elements_text(t."resources"))) is not null)`,
          ].join(" ")
        : "false";
  const take = ([key, windowSeconds, max]: RateBucket) =>
    `milton_guard.take_rate(${bind(key)},${bind(windowSeconds)}::integer,${bind(max)}::integer)`;
  const gate = `case when app then ${take([rate("first-party:" + ip), 60, 1000])} else ${take([rate("network:" + ip), 60, 120])} end`;
  const list = (buckets: RateBucket[]) =>
    ["true", ...buckets.map(take)].join(",");

  // The gate decides first. A request it refuses creates and charges no
  // other bucket, so one refused address cannot grow the table or spend
  // a targeted email's bucket. CASE evaluates only the branch it selects,
  // and the volatile CTE runs once.
  const statement = [
    `with g as (select app, ${gate} as admitted from (select ${proof} as app) p)`,
    "select case",
    "when not admitted then array[false]",
    `when app then array[${list(account)}]`,
    `else array[${list([...account, ...scoped])}]`,
    "end as allowed from g",
  ].join(" ");

  const taken = await pool.query<{ allowed: boolean[] }>(statement, values);
  const allowed = taken.rows[0]?.allowed;
  if (!Array.isArray(allowed) || !allowed.every((entry) => entry === true))
    return json({ error: "rate_limited" }, 429);
  return undefined;
}
