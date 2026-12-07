/** Owner-only: provisions the fictional account the daily end-to-end check uses.
 * Creates the native user with a verified `.invalid` email and a random password
 * (nothing is mailed), creates its Milton account marked test_account with no
 * trial row (so no sign-in, checkout or backfill ever calls Stripe for it), signs
 * in over HTTPS as a browser does, mints a read-and-save connection key through
 * the app's own form, and writes the three values to a new mode-0600 env file.
 * Prints one JSON line per step and never a password, key, cookie or URL. */
import { access, open, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import {
  createVerifiedUser,
  newNativeId,
} from "../../apps/auth/scripts/test-user.ts";
import { verifiedDatabaseOptions } from "@milton/runtime/database-url";
import { fictionalEmail } from "../../apps/auth/src/recipient.ts";
import { refusal, refusalCode } from "../../apps/auth/src/refusal.ts";
import { databaseOptions as writingDatabaseOptions } from "../src/store/database";
import {
  browser,
  CheckError,
  fail,
  KEY_PATTERN,
  PRODUCTION,
  signIn,
  type Browser,
  type Fetch,
  type Origins,
} from "./e2e-http";

export const TEST_EMAIL = "e2e@milton-test.invalid";
/** The key the check uses: read and save, the longest finite expiry. */
export const KEY_DAYS = 365;

const csrfOf = (html: string) =>
  /name="csrf" value="([A-Za-z0-9_-]{43})"/.exec(html)?.[1] ??
  fail("csrf_unavailable");

/** Mints a read-and-save key through the app's own form, from the fresh session
 * signIn just made; the app binds it to that session's native authority. */
export async function mintKey(b: Browser, origins: Origins, name: string) {
  const page = await b.follow(origins.app + "/assistants");
  if (page.status !== 200) fail("assistants_page_unavailable");
  const created = await b.go(origins.app + "/assistants/keys", {
    csrf: csrfOf(page.html),
    name,
    scope: "read_write",
    expiry: String(KEY_DAYS),
  });
  const html = await created.text();
  if (created.status !== 200) fail("key_refused");
  return KEY_PATTERN.exec(html)?.[0] ?? fail("key_missing");
}

/** Owner connections. Native: `milton_auth_owner` through its delegated login
 * (AUTH_OWNER_DATABASE_URL, `options=-c role=milton_auth_owner`). Writing: the
 * owner of public.users (MILTON_OWNER_DATABASE_URL, the db:migrate connection). */
export type Owners = { native: pg.Pool; writing: pg.Pool };
export function ownerPools(nativeUrl: string, writingUrl: string): Owners {
  return {
    native: new pg.Pool({
      ...verifiedDatabaseOptions(nativeUrl, {
        onInvalid: () => {
          throw refusal(
            "DATABASE_TLS_REQUIRED",
            "verified_auth_database_tls_required",
          );
        },
      }),
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
    }),
    writing: new pg.Pool({
      ...writingDatabaseOptions(writingUrl),
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
    }),
  };
}

type Step = (step: string, ok: boolean, ms: number, extra?: object) => void;
const line: Step = (step, ok, ms, extra = {}) =>
  console.log(JSON.stringify({ step, ok, ms, ...extra }));

/** The Milton account bound to this native subject, made marked and without a
 * trial row if it does not exist yet. Refuses one that exists unmarked, closed or
 * with a trial row: such an account is never signed in to from here. */
async function markedAccount(
  writing: pg.Pool,
  issuer: string,
  subject: string,
) {
  const client = await writing.connect();
  try {
    await client.query("begin");
    const found = await client.query<{
      id: string;
      marked: boolean;
      active: boolean;
      trial: boolean;
    }>(
      `select u.id, u.test_account as marked, u.status='active' as active,
        exists(select 1 from trial_accounts t where t.user_id=u.id) as trial
       from identities i join users u on u.id=i.user_id
       where i.provider=$1 and i.subject=$2 for update of u`,
      [issuer, subject],
    );
    const row = found.rows[0];
    if (row && (!row.marked || !row.active || row.trial))
      fail("unmarked_account_refused");
    const id = row?.id ?? `m_${randomUUID()}`;
    if (!row) {
      await client.query("insert into users(id,test_account) values($1,true)", [
        id,
      ]);
      await client.query(
        "insert into identities(provider,subject,user_id) values($1,$2,$3)",
        [issuer, subject, id],
      );
    }
    await client.query("commit");
    return { id, created: !row };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

/** Provisions in an order that never lets anyone sign in to an unmarked account:
 * the marked, trial-free Milton account is bound to a pre-chosen native id first,
 * and the native user, the only thing that makes sign-in possible, comes last.
 * After a failure anywhere, `resume` with the same file converges: it finishes a
 * half-made native user, or adopts the one marked account a failed run left
 * without its native user, and checks the binding again before signing in. */
export async function provisionTestAccount(options: {
  email: string;
  output: string;
  owners: Owners;
  origins?: Origins;
  fetch?: Fetch;
  report?: Step;
  resume?: boolean;
}) {
  const { email, owners, resume = false } = options;
  const origins = options.origins ?? PRODUCTION;
  const issuer = origins.auth + "/api/auth";
  const report = options.report ?? line;
  const output = resolve(options.output);
  let step = "refusals";
  let started = Date.now();
  const done = (extra?: object) => {
    report(step, true, Date.now() - started, extra);
    started = Date.now();
  };
  try {
    // Every refusal comes before any write.
    if (!fictionalEmail(email)) fail("test_email_must_end_invalid");
    const repo = resolve(new URL("../../", import.meta.url).pathname);
    if (output.startsWith(repo + "/")) fail("output_inside_repository");
    const exists = await access(output).then(
      () => true,
      () => false,
    );
    if (exists && !resume) fail("output_exists");
    if (!exists && resume) fail("output_missing");
    const native = await owners.native.query<{
      role: string;
      id: string | null;
    }>(
      `select current_user as role, (select id from milton_auth."user" where lower(email)=lower($1)) as id`,
      [email],
    );
    if (native.rows[0]?.role !== "milton_auth_owner")
      fail("native_owner_required");
    const nativeId = native.rows[0]?.id ?? null;
    if (nativeId && !resume) fail("test_email_exists");
    const writing = await owners.writing.query<{
      owner: boolean;
      migrated: boolean;
    }>(
      `select current_database()='milton' and current_user=(select relowner::regrole::text from pg_class where oid='public.users'::regclass) as owner,
        exists(select 1 from information_schema.columns where table_schema='public' and table_name='users' and column_name='test_account') as migrated`,
    );
    if (!writing.rows[0]?.owner) fail("writing_owner_required");
    if (!writing.rows[0]?.migrated) fail("migration_0009_required");
    done();

    // The password is generated here and reaches only the file and the sign-in
    // form; a resumed run reads it back. Writing it first means a later failure
    // never strands the account.
    step = "secrets_file";
    let password: string;
    if (resume) {
      const saved = new Map(
        (await readFile(output, "utf8"))
          .split("\n")
          .map((l) => [
            l.slice(0, l.indexOf("=")),
            l.slice(l.indexOf("=") + 1),
          ]),
      );
      if (saved.get("E2E_EMAIL") !== email) fail("secrets_email_mismatch");
      if (saved.has("E2E_CONNECTION_KEY")) fail("already_provisioned");
      password = saved.get("E2E_PASSWORD") ?? fail("password_missing");
    } else {
      password = randomBytes(24).toString("base64url");
      const file = await open(output, "wx", 0o600);
      try {
        await file.writeFile(`E2E_EMAIL=${email}\nE2E_PASSWORD=${password}\n`);
      } finally {
        await file.close();
      }
    }
    done({ resumed: resume });

    // The Milton account is bound, marked and without a trial row, before the
    // native user exists: admission then finds it, and with no trial row no
    // Stripe call happens at sign-in, checkout or backfill. Its subject is the
    // existing native user's, else the one marked account a failed run left
    // without its native user, else a new native id.
    step = "milton_account";
    let subject = nativeId;
    if (!subject) {
      const marked = (
        await owners.writing.query<{ subject: string }>(
          "select i.subject from identities i join users u on u.id=i.user_id where i.provider=$1 and u.test_account",
          [issuer],
        )
      ).rows.map((r) => r.subject);
      const present = new Set(
        (
          await owners.native.query<{ id: string }>(
            `select id from milton_auth."user" where id = any($1)`,
            [marked],
          )
        ).rows.map((r) => r.id),
      );
      const orphans = marked.filter((s) => !present.has(s));
      if (orphans.length > 1) fail("several_orphaned_test_accounts");
      subject = orphans[0] ?? newNativeId();
    }
    const account = await markedAccount(owners.writing, issuer, subject);
    const userId = account.id;
    done({ created: account.created });

    // Sign-in becomes possible only now, for an account already marked.
    step = "native_user";
    if (!nativeId)
      await createVerifiedUser(owners.native, email, password, subject);
    done({ created: !nativeId });

    step = "sign_in";
    // The binding is checked again just before the first sign-in.
    if ((await markedAccount(owners.writing, issuer, subject)).id !== userId)
      fail("account_state_unexpected");
    const b = browser(origins, options.fetch);
    await signIn(b, origins, email, password);
    done();

    step = "connection_key";
    const key = await mintKey(b, origins, "Daily e2e check");
    done();

    step = "verify";
    const state = await owners.writing.query<{
      id: string;
      marked: boolean;
      active: boolean;
      trial: boolean;
      scope: string;
      days: number;
    }>(
      `select u.id, u.test_account as marked, u.status='active' as active,
        exists(select 1 from trial_accounts t where t.user_id=u.id) as trial,
        k.scope, round(extract(epoch from k.expires_at-now())/86400)::int as days
       from identities i join users u on u.id=i.user_id
       join connection_keys k on k.user_id=u.id and k.id=$3
       where i.provider=$1 and i.subject=$2`,
      [issuer, subject, KEY_PATTERN.exec(key)![1]],
    );
    const row = state.rows[0];
    if (
      !row ||
      state.rows.length !== 1 ||
      row.id !== userId ||
      !row.marked ||
      !row.active ||
      row.trial ||
      row.scope !== "read_write" ||
      Math.abs(row.days - KEY_DAYS) > 1
    )
      fail("account_state_unexpected");
    const append = await open(output, "a");
    try {
      await append.writeFile(`E2E_CONNECTION_KEY=${key}\n`);
    } finally {
      await append.close();
    }
    done({ key_days: row.days });
    return { userId, subject };
  } catch (error) {
    report(step, false, Date.now() - started, {
      error:
        error instanceof CheckError
          ? error.code
          : (refusalCode(error) ?? "unexpected"),
    });
    throw error;
  }
}

if (import.meta.main) {
  // Exactly the usage: --apply first, the file last, each option at most once
  // between them. Anything else, such as --dry-run, is refused before any work.
  const [apply, ...args] = process.argv.slice(2);
  const output = args.pop();
  let email: string | undefined = TEST_EMAIL;
  let emailGiven = false;
  let resume = false;
  let known = apply === "--apply";
  while (known && args.length) {
    const arg = args.shift();
    if (arg === "--resume" && !resume) resume = true;
    else if (arg === "--email" && !emailGiven && args.length) {
      email = args.shift();
      emailGiven = true;
    } else known = false;
  }
  const nativeUrl = process.env.AUTH_OWNER_DATABASE_URL;
  const writingUrl = process.env.MILTON_OWNER_DATABASE_URL;
  if (
    !known ||
    !email ||
    email.startsWith("--") ||
    !output ||
    output.startsWith("--") ||
    !nativeUrl ||
    !writingUrl
  ) {
    console.error(`Usage:
  bun --no-env-file server/scripts/test-account.ts --apply [--resume] [--email <addr@x.invalid>] <env file>

Owner-only. Needs AUTH_OWNER_DATABASE_URL (the milton_auth_delegate login assuming
milton_auth_owner) and MILTON_OWNER_DATABASE_URL (the writing owner, as db:migrate).
Writes E2E_EMAIL, E2E_PASSWORD and E2E_CONNECTION_KEY to the new file, mode 0600,
and refuses a file that exists, an email native holds or one outside .invalid.
After a failed run, --resume with the same file finishes it.`);
    process.exit(2);
  }
  const owners = ownerPools(nativeUrl, writingUrl);
  try {
    await provisionTestAccount({ email, output, owners, resume });
  } catch {
    process.exitCode = 1;
  } finally {
    await Promise.allSettled([owners.native.end(), owners.writing.end()]);
  }
}
