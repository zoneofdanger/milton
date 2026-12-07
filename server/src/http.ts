import { logUnexpected } from "./error-log";

/** The one request-size bound, read before parsing, authentication or any
 * database access. */
export const MAX_REQUEST_BYTES = 262144;

const tooLargeHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

export async function boundRequest(
  request: Request,
  maximum = MAX_REQUEST_BYTES,
): Promise<Request | Response> {
  if (Number(request.headers.get("Content-Length")) > maximum)
    return Response.json(
      { error: "request_too_large" },
      { status: 413, headers: tooLargeHeaders },
    );
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      let read: Awaited<ReturnType<typeof reader.read>>;
      try {
        read = await reader.read();
      } catch (error) {
        // Node ends a request's body stream with ECONNRESET when the client
        // hangs up, sends framing it cannot parse or runs out of time; under
        // Node 26 no client fault was seen to end it any other way. That is the
        // client's mistake: a 400, before any work, never logged. Any other
        // failure is Milton's own and goes on to be logged.
        if ((error as { code?: unknown } | null)?.code !== "ECONNRESET")
          throw error;
        return new Response(null, { status: 400 });
      }
      const { value, done } = read;
      if (done) break;
      length += value.byteLength;
      if (length > maximum) {
        await reader.cancel().catch(() => {});
        return Response.json(
          { error: "request_too_large" },
          { status: 413, headers: tooLargeHeaders },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new Request(request, { body: bytes.buffer });
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
/** A bounded body as JSON, decoded strictly (a leading byte order mark is
 * dropped); undefined when it is not UTF-8 or not JSON, never a value read
 * with replacement characters. */
export function bodyJson(bytes: ArrayBuffer): unknown {
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    return undefined;
  }
}

/** Awaits work started together, and fails as awaiting it one after another
 * would: with the first listed failure, once all of it has settled. */
export const inOrder = async <T extends readonly unknown[]>(
  ...work: { [K in keyof T]: Promise<T[K]> }
): Promise<T> => {
  const settled = await Promise.allSettled(work);
  for (const done of settled) if (done.status === "rejected") throw done.reason;
  return settled.map(
    (done) => (done as PromiseFulfilledResult<unknown>).value,
  ) as unknown as T;
};

/** The one place a request, as the client shaped it, becomes the fetch Request
 * Milton handles: on `origin` with the client's path and query when given,
 * otherwise on its own URL. Only the client's request target is judged here: a
 * target with credentials, or one that is not a URL at all (a Host Node's
 * parser lets through), is the client's empty 400, before any work. Node's
 * Request refuses credentials, so they are refused by name first. TRACE, which
 * Node's Request cannot carry, is handed on as @hono/node-server hands it over,
 * a GET whose method reads TRACE, so each route answers it as it answers any
 * method it does not serve. Building the Request is not guarded: anything it
 * throws is Milton's own and reaches the service's logged 503. */
export function rebuildRequest(
  request: Request,
  origin?: string,
): Request | Response {
  // Read outside the guard: only parsing the client's target is the client's.
  const href = request.url;
  let target: URL;
  try {
    target = new URL(href);
  } catch (error) {
    if (error instanceof TypeError) return new Response(null, { status: 400 });
    throw error;
  }
  if (target.username || target.password)
    return new Response(null, { status: 400 });
  const trace = request.method === "TRACE";
  // Node requires duplex for a streamed body; the DOM type omits it.
  const init: RequestInit & { duplex: "half" } = {
    method: trace ? "GET" : request.method,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
    duplex: "half",
  };
  const rebuilt = new Request(
    origin === undefined ? href : origin + target.pathname + target.search,
    init,
  );
  if (trace) Object.defineProperty(rebuilt, "method", { get: () => "TRACE" });
  return rebuilt;
}

/** Each service's front, wrapped once: an error thrown before its routes
 * answer is Milton's own, so it is logged by class and code and answered with
 * the service's own 503, never node-server's unlogged 500. */
export function loggedFront(
  front: (request: Request) => Promise<Response>,
  unavailable: (request: Request) => Response,
) {
  return async (request: Request): Promise<Response> => {
    try {
      return await front(request);
    } catch (error) {
      logUnexpected("http", error);
      return unavailable(request);
    }
  };
}

/** The empty no-store 503: admission's answer, and every service's answer when
 * its own 503 cannot be built (the error is already logged by then). */
export function emptyUnavailable() {
  return new Response(null, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}
