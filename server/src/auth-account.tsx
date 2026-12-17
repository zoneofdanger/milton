/** @jsxImportSource hono/jsx */
import { page } from "./pages";
import { cookieValue, type PageContext } from "./auth-session";
import { cookieName, removeSession } from "./auth-oidc";
import { lifecycle, type Operation } from "./auth-lifecycle";
import { supportEmail } from "./config";
import { inOrder } from "./http";
import { route, type BrowserRouter, type RouteMeta } from "./route";
import { personStoreForCurrentRequest, StoreError } from "./store";

const phrase = "delete my account";
const deleteAll = "delete all memos";
const MEMO_NOTICES = {
  on: "Keep memos is on.",
  off: "Keep memos is off.",
  deleted: "All memos and their tweaks are deleted.",
} as const;

const DELETE_ROUTE_META: RouteMeta = {
  loginNext: "/account/delete",
  back: {
    href: "/account/delete",
    label: "Back to account deletion",
    hideOn: ["account_unavailable"],
  },
};

const MEMO_SETTINGS_META: RouteMeta = {
  back: {
    href: "/account/memos",
    label: "Back to Memo settings",
    hideOn: ["account_unavailable"],
  },
};

/** A deletion not yet complete. 503 when a step failed, with a retry; 202
 * when nothing failed and milton-finish ends it (its voice storage purge,
 * or native rows left after the request's calls), within about half an
 * hour: that job takes it 10 to 25 minutes after it began
 * (docs/deletion.md, "Finishing what stalled"). */
const retryDeletionPage = (ctx: PageContext, op: Operation, status = 503) =>
  page(
    "Finish account deletion",
    <>
      <p>
        {op.progress === "pending"
          ? "Account deletion has not been confirmed. Retry to continue this original request."
          : status === 202
            ? "Account deletion has started. Access has been stopped. Milton finishes it on its own within about half an hour; you need do nothing more."
            : "Account deletion is incomplete. Access has been stopped. Retry to finish, or close this page: Milton keeps retrying on its own until it is done."}
      </p>
      {op.progress === "writing-erased" && (
        <p>
          Your writing has been erased. Sign-in cleanup still needs to finish.
        </p>
      )}
      {status !== 202 && (
        <form method="post" action="/account/delete">
          {ctx.csrfField()}
          <input type="hidden" name="operation" value={op.operation_id} />
          <input type="hidden" name="confirm" value={phrase} />
          <button>Retry deletion</button>
        </form>
      )}
      <p>
        {status === 202 ? "If it does not finish" : "If retry does not finish"},
        contact{" "}
        <a href={`mailto:${supportEmail(ctx.config)}`}>
          {supportEmail(ctx.config)}
        </a>
        .
      </p>
    </>,
    status,
  );

const memoSettingsBack = (ctx: PageContext, done: keyof typeof MEMO_NOTICES) =>
  Response.redirect(`${ctx.config.appOrigin}/account/memos?done=${done}`, 303);

/** Registers /account/delete, /account/memos (Keep memos switch), and
 * /account/memos/delete (confirm and delete every memo, its tweaks and every
 * kind, docs/deletion.md). */
export function registerAccountRoutes(app: BrowserRouter) {
  route(
    app,
    "/account/delete",
    {
      GET: async (ctx) => {
        const { config, request, csrfField, signedIn } = ctx;
        const token = cookieValue(request, cookieName(config, "session"));
        const deletion = lifecycle({ ...ctx, token });
        const [pending] = await deletion.pending("delete");
        if (pending) return retryDeletionPage(ctx, pending);
        const user = await signedIn();
        const [fresh, billing] = await inOrder(
          ctx.isFresh(user),
          ctx.accountBilling(user),
        );
        return page(
          "Delete your account",
          <>
            <p>
              Deleting your Milton account cannot be undone.{" "}
              <a href="/download">Download TPS.md</a> first to keep your finals
              and their tweaks; it leaves out first drafts.
            </p>
            <p>
              Your memos, their tweaks, save receipts and usage counters are
              deleted. Your subscription ends immediately, with no refund.
              Connected AIs lose access, and your sign-in methods and browser
              sessions are removed after cleanup finishes.
            </p>
            <p>
              Milton keeps minimal one-way identity fingerprints to prevent
              another free trial, original disconnect/deletion records to make
              retries safe, Stripe's past payment records and copies until
              backups expire.
            </p>
            {fresh ? (
              <form method="post" action="/account/delete">
                {csrfField()}
                <input
                  type="hidden"
                  name="operation"
                  value={crypto.randomUUID()}
                />
                <label>
                  <span>
                    Type <code>{phrase}</code> to confirm.
                  </span>
                  <input
                    name="confirm"
                    autocomplete="off"
                    autocapitalize="none"
                    spellcheck={false}
                    required
                  />
                </label>
                <button class="secondary">Delete my account</button>
              </form>
            ) : (
              <>
                <p>
                  Deleting your account needs a sign-in from the last 5 minutes.
                </p>
                <p>
                  <a class="button" href="/login?fresh=1&next=/account/delete">
                    Sign in again
                  </a>
                </p>
              </>
            )}
          </>,
          200,
          null,
          {
            account: {
              csrf: csrfField,
              email: user.email,
              billing,
            },
          },
        );
      },
      POST: async (ctx) => {
        const { config, request, readForm, writeCookie } = ctx;
        const token = cookieValue(request, cookieName(config, "session"));
        const deletion = lifecycle({ ...ctx, token });
        const form = await readForm();
        if (form.get("confirm") !== phrase)
          return page(
            "Confirmation required",
            <>
              <p>Type {phrase} exactly. Nothing was deleted.</p>
              <p>
                <a href="/account/delete">Back to account deletion</a>
              </p>
            </>,
            400,
          );
        const { operation, failed } = await deletion.run(
          "delete",
          form.get("operation") ?? "",
        );
        if (failed || operation.progress !== "complete")
          return retryDeletionPage(ctx, operation, failed ? 503 : 202);
        await removeSession(config, token);
        writeCookie(cookieName(config, "session"), "", 0);
        writeCookie(ctx.csrfName, "", 0);
        return page(
          "Account deleted",
          <>
            <p role="status">
              Your Milton account and sign-in have been deleted. Your writing is
              erased, your subscription has ended, and connected AIs have lost
              access.
            </p>
            <p>
              Stripe keeps past payment records. Backup copies expire according
              to their retention schedule. Minimal fingerprints and original
              security operation records remain to prevent another trial and
              keep retries safe.
            </p>
            <p>
              <a href="/">Milton home</a>
            </p>
          </>,
        );
      },
    },
    DELETE_ROUTE_META,
  );

  route(
    app,
    "/account/memos",
    {
      GET: async (ctx) => {
        const { config, url, csrfField, signedIn } = ctx;
        const user = await signedIn();
        const store = personStoreForCurrentRequest(
          config,
          await ctx.account(user),
        );
        const [view, billing] = await Promise.all([
          store.readSettings(),
          ctx.accountBilling(user),
        ]);
        const done = url.searchParams.get("done");
        return page(
          "Memo settings",
          <>
            {done !== null && Object.hasOwn(MEMO_NOTICES, done) && (
              <p role="status">
                {MEMO_NOTICES[done as keyof typeof MEMO_NOTICES]}
              </p>
            )}
            <section aria-labelledby="keep-memos-h">
              <h2 id="keep-memos-h">Keep memos</h2>
              <p>
                <strong>{view.keep_memos ? "On." : "Off."}</strong>{" "}
                {view.keep_memos
                  ? "Each time you accept a final, your AI keeps a memo: its first draft and your final. Milton works out your tweaks between them."
                  : "Your AIs keep no memos on their own. You can still say “remember this” to keep one."}
              </p>
              {view.keep_memos && (
                <p class="small-note">
                  Turning it off stops automatic memos. Saying “remember this”
                  still keeps one, and the memos you have stay until you forget
                  or delete them.
                </p>
              )}
              <form method="post" action="/account/memos">
                {csrfField()}
                <input
                  type="hidden"
                  name="keep"
                  value={view.keep_memos ? "off" : "on"}
                />
                <button class="secondary">
                  {view.keep_memos
                    ? "Turn off Keep memos"
                    : "Turn on Keep memos"}
                </button>
              </form>
            </section>
            <section aria-labelledby="delete-memos-h">
              <h2 id="delete-memos-h">Delete all memos</h2>
              <p>
                Deletes every memo with its tweaks, and every kind. You can
                forget one memo at a time from{" "}
                <a href="/#memos">your TPS report</a>.
              </p>
              <p>
                <a class="button secondary" href="/account/memos/delete">
                  Delete all memos…
                </a>
              </p>
            </section>
          </>,
          200,
          null,
          {
            account: { csrf: csrfField, email: user.email, billing },
            wide: true,
          },
        );
      },
      POST: async (ctx) => {
        const { config, readForm, signedIn } = ctx;
        const form = await readForm();
        const user = await signedIn();
        const store = personStoreForCurrentRequest(
          config,
          await ctx.account(user),
        );
        const keep = form.get("keep");
        if (keep !== "on" && keep !== "off")
          throw new StoreError(
            "invalid_input",
            "Choose on or off. Nothing was changed.",
            400,
          );
        await store.setKeepMemos(keep === "on");
        return memoSettingsBack(ctx, keep);
      },
    },
    MEMO_SETTINGS_META,
  );

  route(
    app,
    "/account/memos/delete",
    {
      GET: async (ctx) => {
        const { config, csrfField, signedIn } = ctx;
        const user = await signedIn();
        const store = personStoreForCurrentRequest(
          config,
          await ctx.account(user),
        );
        // The settings read refuses an account that is no longer active.
        const [, billing] = await Promise.all([
          store.readSettings(),
          ctx.accountBilling(user),
        ]);
        return page(
          "Delete all memos?",
          <>
            <p>
              This deletes every memo with its tweaks, and every kind. It cannot
              be undone. <a href="/download">Download TPS.md</a> first to keep
              your finals and their tweaks; it leaves out first drafts.
            </p>
            <form method="post" action="/account/memos/delete">
              {csrfField()}
              <input type="hidden" name="confirm" value={deleteAll} />
              <div class="action-row">
                <button>Delete all memos</button>
                <a class="button secondary" href="/account/memos">
                  Cancel
                </a>
              </div>
            </form>
          </>,
          200,
          null,
          {
            account: { csrf: csrfField, email: user.email, billing },
            wide: true,
          },
        );
      },
      POST: async (ctx) => {
        const { config, readForm, signedIn } = ctx;
        const form = await readForm();
        const user = await signedIn();
        const store = personStoreForCurrentRequest(
          config,
          await ctx.account(user),
        );
        if (form.get("confirm") !== deleteAll)
          return page(
            "Confirmation required",
            <>
              <p>Confirm from the delete page. Nothing was deleted.</p>
              <p>
                <a href="/account/memos">Back to Memo settings</a>
              </p>
            </>,
            400,
            null,
            { wide: true },
          );
        await store.deleteAllMemos();
        return memoSettingsBack(ctx, "deleted");
      },
    },
    MEMO_SETTINGS_META,
  );
}
