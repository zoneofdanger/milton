// Transport serialization, argument repair, and pre-dispatch tool-call
// interception for Milton's MCP server (docs/mcp.md).
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  McpServer,
  SERVER_INFO_META_KEY,
  type Transport,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { logUnexpected } from "./error-log";
import {
  finalToolCall,
  knownTool,
  safeToolLog,
  type ToolCall,
} from "./mcp-outcomes";
import {
  BIDI_MESSAGE,
  bidiFields,
  boundaryRefusal,
  intentInput,
  malformedIntent,
  memoInput,
  missingIntent,
  receiptMayExist,
  removedFields,
  saveMemoInput,
  storeResult,
} from "./mcp-tools";
import type { TenantStore } from "./store";
import { StoreError } from "./store/errors";

export type ServerInfo = {
  name: string;
  version: string;
  description: string;
};

export type MiltonServerOptions = {
  /** Send notifications/tools/list_changed ahead of this connection's first
   * tool call: the handler sets it on each assistant's first call after the
   * process starts. */
  announceToolsChanged?: boolean;
  readOnly?: boolean;
};

type OnMessage = NonNullable<Transport["onmessage"]>;
type IncomingMessage = Parameters<OnMessage>[0];
type IncomingExtra = Parameters<OnMessage>[1];

export interface TransportTurnContext {
  /** Wrapped transport.send (stamps resultType, logs pending, marks answered, ends turn). */
  send: Transport["send"];
  /** Track a tools/call in `pending` so wrapped `send` logs it and structures SDK errors. */
  trackToolCall: (id: string | number, name: unknown) => void;
  /** Hand a message through to the underlying SDK transport handler. */
  dispatch: (message: IncomingMessage, extra?: IncomingExtra) => void;
}

export interface ToolCallContext {
  /** Wrapped transport.send from serializeTransport (never bypasses turn.done/answered/resultType). */
  send: Transport["send"];
  /** Hand a non-refused message through to the SDK. */
  dispatch: () => void;
  /** Track a tools/call in `pending` before any refusal or SDK dispatch. */
  trackToolCall: (id: string | number, name: unknown) => void;
  /** Whether the connection's first-call tool list announcement is due on this call. */
  first: boolean;
  /** Announce notifications/tools/list_changed on the call's response stream. */
  toolsChanged: (id: string | number) => Promise<void>;
  store: TenantStore;
  options: MiltonServerOptions;
}

/** The answer to a call of get_cover_sheet, which get_report replaced: no
 * shim, a refusal that says what to call. */
export const toolReplaced =
  "get_cover_sheet was replaced by get_report. Call get_report with intent.";

/** A tool error result the SDK wrote as plain text. */
const sdkToolError = z.object({
  result: z.object({
    isError: z.literal(true),
    content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
  }),
});

/** The SDK's plain-text tool errors (argument validation, an unknown tool)
 * become error bodies like every other: its text as message, the code the call
 * was logged with, and that code's next step. */
function structuredToolError<T>(message: T, code = "tool_error"): T {
  const parsed = sdkToolError.safeParse(message);
  if (!parsed.success) return message;
  const text = parsed.data.result.content[0].text;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null) return message;
  } catch {
    /* Plain text: structure it below. */
  }
  const result = (message as { result: object }).result;
  return {
    ...message,
    result: { ...result, ...storeResult({ error: code, message: text }, true) },
  };
}

/** A get_report call whose intent is missing or does not parse. */
const staleReportCall = z.object({
  name: z.literal("get_report"),
  arguments: z
    .object({ intent: z.unknown().optional() })
    .refine((args) => !intentInput.safeParse(args.intent).success)
    .optional(),
});

/** The object-typed arguments of each tool. Some clients send a nested
 * object as a JSON string (fidelity recheck: Claude Code, once in 20
 * conversations); one that parses to a plain object is read as that object,
 * and every other string still meets the schema's refusal. */
const objectArguments: Record<string, readonly string[]> = {
  get_report: ["intent"],
  create_memo: ["memo", "memo_context"],
};

function parsedObjectArguments(params: unknown) {
  if (typeof params !== "object" || params === null) return;
  const { name, arguments: args } = params as {
    name?: unknown;
    arguments?: unknown;
  };
  if (typeof name !== "string" || typeof args !== "object" || args === null)
    return;
  const values = args as Record<string, unknown>;
  for (const key of Object.hasOwn(objectArguments, name)
    ? objectArguments[name]!
    : []) {
    const value = values[key];
    if (typeof value !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      )
        values[key] = parsed;
    } catch {
      /* Not JSON: the schema refuses it as sent. */
    }
  }
}

/** Every memo field but final; none is also a create_memo argument. */
const memoFields = Object.keys(memoInput.shape).filter(
  (key) => key !== "final",
);

/** The refusal for a memo create_memo cannot read: what to send instead,
 * after what was malformed when known. */
const memoShape = (malformed: string[] = []) =>
  `create_memo: ${malformed.length ? `${malformed.join(", ")} ${malformed.length === 1 ? "is" : "are"} malformed; ` : ""}send memo as one object holding its fields, such as memo: {final, context: {summary, medium}, new_kind}; only request_id goes beside it. Nothing was changed.`;

/** Some AIs send a memo flattened: the final as a plain string memo, its
 * other fields beside it (#80 setup runs: 7 of 20 conversations' first
 * saves). When every argument beside request_id and memo is a memo field, it
 * is read as memo: {final, ...those fields}, before validation and hashing, so
 * either shape is one request. A string memo that parses as JSON (an object
 * was unpacked above), or one beside final, another change or an unknown key,
 * is ambiguous: the memoShape refusal, as is any memo field beside an object
 * memo, and a flattened memo that, read as nested, is still malformed. */
function flattenedMemo(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return;
  const { name, arguments: args } = params as {
    name?: unknown;
    arguments?: unknown;
  };
  if (name !== "create_memo" || typeof args !== "object" || args === null)
    return;
  const values = args as Record<string, unknown>;
  const beside = Object.keys(values).filter(
    (key) => key !== "request_id" && key !== "memo",
  );
  const fields = beside.filter((key) => memoFields.includes(key));
  if (typeof values.memo !== "string")
    return fields.length ? memoShape() : undefined;
  try {
    JSON.parse(values.memo);
    return memoShape();
  } catch {
    /* Plain text: the final, when its fields are beside it. */
  }
  if (!fields.length || fields.length !== beside.length) return memoShape();
  const memo: Record<string, unknown> = { final: values.memo };
  for (const key of fields) {
    memo[key] = values[key];
    delete values[key];
  }
  values.memo = memo;
  // Read as nested but still malformed (no context, say): the refusal names
  // what is wrong beside the shape, not the SDK's text alone.
  // A bidirectional control is left to its own refusal (bidiFields).
  const issues = saveMemoInput.safeParse(values).error?.issues ?? [];
  if (issues.length && !issues.some((i) => i.message === BIDI_MESSAGE))
    return memoShape(
      [...new Set(issues.map((i) => i.path.join(".") || i.message))].slice(
        0,
        5,
      ),
    );
}

/**
 * Wrap a transport with serial per-request JSON-RPC turns, duplicate-id
 * deduplication, cancellation suppression, protocol-revision result stamping,
 * tool-call outcome logging, and clean close handling.
 */
export async function serializeTransport(
  transport: Transport,
  config: {
    serverInfo: ServerInfo;
    log: (call: ToolCall) => void;
    connect: () => Promise<void>;
  },
  onTurnMessage: (
    message: IncomingMessage,
    extra: IncomingExtra,
    turn: TransportTurnContext,
  ) => Promise<void>,
): Promise<void> {
  const pending = new Map<
    string | number,
    { tool: ToolCall["tool"]; started: number }
  >();
  // The calls of one request run one at a time, in arrival order: the
  // handler builds one server per HTTP request, and a JSON-RPC batch can
  // carry many calls. A call's turn lasts from the start of its own work
  // until its response is sent; notifications take no turn. The SDK
  // answers every request it dispatches exactly once unless the request
  // is aborted, and only two things abort one: a cancellation, which is
  // ignored below, and the transport closing, which ends the turn. Once
  // the transport closes (the client went away), no waiting call starts. A
  // call's own work holds at most one database connection at a time (its
  // usage row goes through the process's one writer), so a request does
  // too, however many calls it carries.
  let turns = Promise.resolve();
  let turn: { id: string | number; done: () => void } | undefined;
  let waiting = 0;
  let closed = false;
  // A body may repeat an id. Only the first answer to an id is sent: the
  // SDK forgets the request's stream once every id is answered, so a
  // repeat could otherwise fail to send, depending on timing.
  const answered = new Set<string | number>();
  const send = transport.send.bind(transport);
  // Whether the last message in was classified 2026-07-28 or later: state
  // of this server, not of each message. That is this request's revision
  // because the handler builds one server per HTTP request, and
  // createMcpHandler's classifyInboundRequest refuses the mixed cases
  // first: a batch holding a 2026-07-28 message, or an
  // MCP-Protocol-Version header naming another revision than the body.
  let modern = false;

  transport.send = async (...args) => {
    const message = args[0];
    // A response's id; requests and notifications carry a method.
    const id =
      "id" in message && !("method" in message) ? message.id : undefined;
    if (id !== undefined) {
      if (turn?.id === id) turn.done();
      const call = pending.get(id);
      if (call) {
        pending.delete(id);
        const event = finalToolCall(call.tool, call.started, message);
        safeToolLog(config.log, event);
        args[0] = structuredToolError(message, event.error_code);
      }
    }
    // After the client went away there is no stream left to write to.
    if (closed || (id !== undefined && answered.has(id))) return;
    if (id !== undefined) answered.add(id);
    // A result sent here rather than by the SDK (a refusal at dispatch)
    // carries what the SDK puts on its own results from 2026-07-28:
    // resultType "complete", which the specification requires of every
    // result, and the server's identity in _meta, which it recommends.
    // Earlier revisions get it unchanged.
    const reply = args[0];
    if (modern && "result" in reply && !("resultType" in reply.result))
      args[0] = {
        ...reply,
        result: {
          ...reply.result,
          resultType: "complete",
          _meta: {
            ...reply.result._meta,
            [SERVER_INFO_META_KEY]: config.serverInfo,
          },
        },
      };
    return send(...args);
  };

  await config.connect();

  const dispatch = transport.onmessage;
  const onclose = transport.onclose;
  transport.onclose = () => {
    closed = true;
    turn?.done();
    onclose?.();
  };

  const turnContext: TransportTurnContext = {
    send: (...args) => transport.send(...args),
    trackToolCall: (id, name) => {
      pending.set(id, {
        tool: knownTool(name),
        started: performance.now(),
      });
    },
    dispatch: (message, extra) => {
      dispatch?.(message, extra);
    },
  };

  const runMessage = (message: IncomingMessage, extra?: IncomingExtra) => {
    modern = extra?.classification?.era === "modern";
    try {
      return Promise.resolve(onTurnMessage(message, extra, turnContext));
    } catch (error) {
      return Promise.reject(error);
    }
  };

  // The transport never awaits onmessage, so a failure here (a second
  // answer to one id has no stream to go to) is logged, never left
  // unhandled: Node exits on an unhandled rejection.
  const unexpected = (error: unknown) => logUnexpected("mcp", error);
  transport.onmessage = (message, extra) => {
    // A cancellation can only arrive in the body of the request it names
    // (each HTTP request has its own server). The SDK would leave that
    // request unanswered and the response open, so it is ignored and the
    // call is answered like the rest.
    if (
      isJSONRPCNotification(message) &&
      message.method === "notifications/cancelled"
    )
      return;
    // Requests as the SDK routes them: responses first, then requests.
    if (
      isJSONRPCResultResponse(message) ||
      isJSONRPCErrorResponse(message) ||
      !isJSONRPCRequest(message)
    )
      return void runMessage(message, extra).catch(unexpected);
    const id = message.id;
    const take = () =>
      new Promise<void>((resolve) => {
        const mine = {
          id,
          done: () => {
            if (turn === mine) turn = undefined;
            resolve();
          },
        };
        turn = mine;
        // A failure before any response is sent ends the turn too.
        runMessage(message, extra).catch((error: unknown) => {
          mine.done();
          unexpected(error);
        });
      });
    // With nothing in flight or waiting, the call starts at once, as it
    // did before turns: the SDK gives an error raised before any handler
    // runs its own HTTP status only while the message is being delivered.
    if (!turn && !waiting) {
      turns = take();
      return;
    }
    waiting++;
    turns = turns.then(() => {
      waiting--;
      if (!closed) return take();
    });
  };
}

/**
 * Inspect an inbound message strictly inside serializeTransport's turn: repair
 * JSON-string object arguments and flattened memos, refuse retired tools and
 * fields, bidi-controlled one-line fields, malformed memo shapes, and stale
 * get_report calls exclusively through the wrapped transport.send, or dispatch
 * the message to the SDK synchronously when not refused.
 */
export async function interceptToolCall(
  message: IncomingMessage,
  ctx: ToolCallContext,
): Promise<void> {
  if (!("method" in message && message.method === "tools/call")) {
    ctx.dispatch();
    return;
  }
  const id =
    "id" in message && message.id !== undefined ? message.id : undefined;
  const params = message.params as
    { name?: unknown; arguments?: unknown } | undefined;
  if (ctx.first && id !== undefined) await ctx.toolsChanged(id);
  if (id !== undefined) ctx.trackToolCall(id, params?.name);

  // A retired tool or field: refused with what to send instead, and
  // the tool list announced as changed, before any other reading.
  const refuse = async (
    callId: string | number,
    body: Record<string, unknown>,
  ) => {
    if (!ctx.first) await ctx.toolsChanged(callId);
    await ctx.send({
      jsonrpc: "2.0",
      id: callId,
      result: storeResult(body, true),
    });
  };

  if (params?.name === "get_cover_sheet" && id !== undefined) {
    await refuse(id, {
      error: "tool_replaced",
      message: toolReplaced,
    });
    return;
  }

  // A rollout-boundary refusal's words follow whether a receipt may
  // exist under the request id (mcp-tools, boundaryRefusal). The
  // lookup runs after authentication and scope (the handler, before
  // this server is built) and checks the account under its lock; it
  // passes no trial gate and records no usage, as a replay doesn't.
  const boundary = async (
    kind: "removed" | "bidi",
    detail: string,
  ): Promise<Record<string, unknown>> => {
    try {
      return boundaryRefusal(
        kind,
        detail,
        await receiptMayExist(ctx.store, params?.arguments),
      );
    } catch (error) {
      if (error instanceof StoreError)
        return { error: error.code, message: error.message };
      logUnexpected("mcp", error);
      return {
        error: "store_unavailable",
        message: "Milton is unavailable. Try again.",
      };
    }
  };

  let unreadMemo: string | undefined;
  if (params) {
    parsedObjectArguments(params);
    // A read-only connection lists no create_memo to send it to.
    if (!ctx.options.readOnly && params.name === "create_memo") {
      const removed = removedFields(params.arguments);
      if (removed && id !== undefined) {
        await refuse(id, await boundary("removed", removed));
        return;
      }
    }
    if (!ctx.options.readOnly) unreadMemo = flattenedMemo(params);
    // Checked here, in every form once decoded and unflattened, so the
    // SDK's own validation never answers it without the rollout
    // boundary's guidance.
    const bidi =
      !unreadMemo &&
      !ctx.options.readOnly &&
      params.name === "create_memo" &&
      bidiFields(params.arguments);
    if (bidi && id !== undefined) {
      await ctx.send({
        jsonrpc: "2.0",
        id,
        result: storeResult(await boundary("bidi", bidi), true),
      });
      return;
    }
  }

  if (unreadMemo && id !== undefined) {
    await ctx.send({
      jsonrpc: "2.0",
      id,
      result: storeResult(
        { error: "invalid_input", message: unreadMemo },
        true,
      ),
    });
    return;
  }

  // A get_report without a well-formed intent gets a refusal that says
  // what to send instead of the SDK's validation text. No intent at all
  // usually means a client holding the schema before intent existed.
  const stale = id !== undefined && staleReportCall.safeParse(params);
  if (stale && stale.success) {
    const intent = stale.data.arguments?.intent;
    // Only a missing intent suggests an old schema: ask for a refresh.
    if (intent === undefined && !ctx.first) await ctx.toolsChanged(id);
    await ctx.send({
      jsonrpc: "2.0",
      id,
      result: storeResult(
        {
          error: "invalid_input",
          message:
            intent === undefined ? missingIntent : malformedIntent(intent),
        },
        true,
      ),
    });
    return;
  }

  ctx.dispatch();
}

/**
 * Connect an McpServer to `transport` through Milton's serialized transport
 * queue and pre-dispatch tool-call interceptor.
 */
export function attachMiltonTransport(
  server: McpServer,
  transport: Transport,
  config: {
    serverInfo: ServerInfo;
    store: TenantStore;
    log: (call: ToolCall) => void;
    options: MiltonServerOptions;
  },
): Promise<void> {
  // Related to the call, so it travels on that call's response stream; a
  // failure to send never fails the call.
  let announce = config.options.announceToolsChanged ?? false;
  return serializeTransport(
    transport,
    {
      serverInfo: config.serverInfo,
      log: config.log,
      connect: () => McpServer.prototype.connect.call(server, transport),
    },
    (message, extra, turn) => {
      const first = announce;
      const toolsChanged = async (id: string | number) => {
        announce = false;
        await turn
          .send(
            { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
            { relatedRequestId: id },
          )
          .catch(() => {});
      };
      return interceptToolCall(message, {
        send: turn.send,
        dispatch: () => turn.dispatch(message, extra),
        trackToolCall: turn.trackToolCall,
        first,
        toolsChanged,
        store: config.store,
        options: config.options,
      });
    },
  );
}
