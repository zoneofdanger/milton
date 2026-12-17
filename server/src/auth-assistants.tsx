/** @jsxImportSource hono/jsx */
import { clientHost, page } from "./pages";
import { cookieValue, type PageContext } from "./auth-session";
import { cookieName } from "./auth-oidc";
import { connections, lifecycle, type Operation } from "./auth-lifecycle";
import { accountKeys, keysSection } from "./auth-keys";
import { supportEmail } from "./config";
import { inOrder } from "./http";
import { route, type BrowserRouter, type RouteMeta } from "./route";

export const CONNECTED_AI_META: RouteMeta = {
  loginNext: "/assistants",
  back: { href: "/assistants", label: "Connected AIs", hideOn: [] },
};

/** The two setup steps, shown on Connected AIs; `mcpUrl` is this
 * deployment's MCP resource. */
function connectSteps(mcpUrl: string) {
  return (
    <section class="connect-steps" id="connect" aria-labelledby="connect-h">
      <h2 id="connect-h">Connect an AI</h2>
      <ol class="setup-steps">
        <li>
          <h3>Add Milton in your AI’s settings.</h3>
          <p>
            Use this address in its MCP or connector settings, then complete
            sign-in and approve the connection. Availability depends on your AI
            and plan.
          </p>
          <p>
            <a href="https://www.meetmilton.com/setup">
              Setup instructions for your AI
            </a>
            . Follow the guide to connect Milton and add the standing
            instruction.
          </p>
          <pre class="setup-copy">
            <code>{mcpUrl}</code>
          </pre>
        </li>
        <li>
          <h3>Start the conversation.</h3>
          <p>Once connected, copy this prompt into your AI:</p>
          <blockquote class="setup-copy">
            <p>
              Read my Milton report for my next email or DM, and draft it from
              what’s on file. Ask what the message should accomplish.
            </p>
          </blockquote>
        </li>
      </ol>
    </section>
  );
}

/** A client's access per device: its one approval's access, or each access
 * with the number of approvals (devices) holding it. A Milton Voice approval
 * is the Mac app's full control of Milton Voice. */
export const accessSummary = ({
  voice = 0,
  write,
  read,
}: {
  voice?: number;
  write: number;
  read: number;
}) => {
  const full = "Full control of Milton Voice";
  if (voice + write + read === 1)
    return voice ? full : write ? "Read and write" : "Read only";
  const on = (n: number) => `on ${n} ${n === 1 ? "device" : "devices"}`;
  return [
    ...(voice ? [`${full} ${on(voice)}`] : []),
    ...(write ? [`Read and write ${on(write)}`] : []),
    ...(read ? [`Read only ${on(read)}`] : []),
  ].join(" · ");
};

/** Characters of a client id shown to tell Milton Voice clients apart: enough
 * that two registered ids rarely share them, short enough to read aloud. */
const CLIENT_ID_SUFFIX = 6;
const isVoiceClient = (c: { voice?: number; write?: number; read?: number }) =>
  Boolean(c.voice && !c.write && !c.read);

/** What Connected AIs calls a client: Milton Voice for the Mac app's voice
 * sign-in, else the client's host or id. When the list holds more than one
 * Milton Voice client (`voiceClients`), each also shows the end of its
 * client id, so the person can tell which one they disconnect. */
export const clientLabel = (
  c: {
    client_id: string;
    voice?: number;
    write?: number;
    read?: number;
  },
  voiceClients = 1,
) =>
  isVoiceClient(c)
    ? voiceClients > 1
      ? `Milton Voice (…${c.client_id.slice(-CLIENT_ID_SUFFIX)})`
      : "Milton Voice"
    : clientHost(c.client_id) || c.client_id;

const retryForm = (csrfField: PageContext["csrfField"], op: Operation) => (
  <>
    <p>
      Disconnect cleanup is incomplete. Retry to finish disconnecting{" "}
      <bdi>{clientHost(op.client_id) || op.client_id}</bdi>
      {/* Only a row from before starts became one transaction is pending, and
       the finish job continues only rows past pending. */}
      {op.progress === "pending"
        ? "."
        : ", or close this page: Milton keeps retrying on its own until it is done."}
    </p>
    <form method="post" action="/assistants/disconnect">
      {csrfField()}
      <input type="hidden" name="operation" value={op.operation_id} />
      <button>Retry disconnect</button>
    </form>
  </>
);

const disconnectsFor = (ctx: PageContext) =>
  lifecycle({
    ...ctx,
    token: cookieValue(ctx.request, cookieName(ctx.config, "session")),
  });

export function registerAssistantsRoutes(app: BrowserRouter) {
  route(
    app,
    "/assistants",
    {
      GET: async (ctx) => {
        const { config, csrfField, signedIn } = ctx;
        const disconnects = disconnectsFor(ctx);
        const user = await signedIn();
        // Each read borrows its own pooled connection; none borrows while holding one.
        const [{ items: listed, full }, pending, keys, fresh, billing] =
          await inOrder(
            connections(config, user),
            disconnects.pending("disconnect"),
            accountKeys(ctx, user).then((account) => account.list()),
            ctx.isFresh(user),
            ctx.accountBilling(user),
          );
        return page(
          "Connected AIs",
          <>
            {connectSteps(config.resource)}
            <p>
              Each AI has the access you chose. Disconnecting ends its current
              access immediately. To use it again, reconnect from the AI.
            </p>
            {pending.map((op) => (
              <section>{retryForm(csrfField, op)}</section>
            ))}
            {full && (
              <p>
                This connection list is incomplete. Disconnect a listed AI and
                reload; if none is listed, sign-in session cleanup is needed
                before all AIs can be shown.
              </p>
            )}
            {listed.length === 0 ? (
              <p>
                {full
                  ? "No AIs are shown in this part of the list."
                  : "No AIs are connected."}
              </p>
            ) : (
              <ul class="assistant-list">
                {listed.map((c) => (
                  <li>
                    <p>
                      <strong>
                        <bdi>
                          {clientLabel(c, listed.filter(isVoiceClient).length)}
                        </bdi>
                      </strong>
                    </p>
                    <p>{accessSummary(c)}</p>
                    <form method="post" action="/assistants/disconnect">
                      {csrfField()}
                      <input
                        type="hidden"
                        name="connection"
                        value={c.reference}
                      />
                      <input
                        type="hidden"
                        name="operation"
                        value={crypto.randomUUID()}
                      />
                      <button class="secondary">Disconnect</button>
                    </form>
                  </li>
                ))}
              </ul>
            )}
            {keysSection(keys, csrfField, fresh)}
          </>,
          200,
          null,
          {
            account: {
              csrf: csrfField,
              email: user.email,
              here: "assistants",
              billing,
            },
          },
        );
      },
    },
    CONNECTED_AI_META,
  );

  route(
    app,
    "/assistants/disconnect",
    {
      POST: async (ctx) => {
        const { config, csrfField, readForm } = ctx;
        const disconnects = disconnectsFor(ctx);
        const form = await readForm();
        const { operation, failed } = await disconnects.run(
          "disconnect",
          form.get("operation") ?? "",
          form.get("connection"),
        );
        if (failed || operation.progress !== "complete")
          return page(
            "Finish disconnecting",
            <>
              {retryForm(csrfField, operation)}
              <p>
                If retry does not finish, contact{" "}
                <a href={`mailto:${supportEmail(config)}`}>
                  {supportEmail(config)}
                </a>
                .
              </p>
            </>,
            503,
          );
        return Response.redirect(config.appOrigin + "/assistants", 303);
      },
    },
    CONNECTED_AI_META,
  );
}
