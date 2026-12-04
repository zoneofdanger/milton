/** The one request-size bound, read before parsing, authentication or any
 * database access. */
export const MAX_REQUEST_BYTES = 262144;

export async function boundRequest(
  request: Request,
  maximum = MAX_REQUEST_BYTES,
): Promise<Request | Response> {
  if (Number(request.headers.get("Content-Length")) > maximum)
    return Response.json({ error: "request_too_large" }, { status: 413 });
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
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
      await reader.cancel();
      return Response.json({ error: "request_too_large" }, { status: 413 });
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new Request(request, { body: bytes.buffer });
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
 * Milton handles, on `url` (its own by default). Node's Request refuses some
 * requests its HTTP parser lets through, with a TypeError as it is built: a
 * target with credentials (also refused by name, whatever the runtime), or a
 * URL it cannot parse from an odd Host. Those are the client's, an empty 400
 * before any work. TRACE, which it cannot carry either, is handed on as
 * @hono/node-server hands it over, a GET whose method reads TRACE, so each
 * route answers it as it answers any method it does not serve. Anything else
 * thrown here is Milton's own and goes on. */
export function rebuildRequest(
  request: Request,
  url = request.url,
): Request | Response {
  const trace = request.method === "TRACE";
  let rebuilt: Request;
  try {
    const target = new URL(request.url);
    if (target.username || target.password)
      return new Response(null, { status: 400 });
    // Node requires duplex for a streamed body; the DOM type omits it.
    const init: RequestInit & { duplex: "half" } = {
      method: trace ? "GET" : request.method,
      headers: request.headers,
      body: request.body,
      signal: request.signal,
      duplex: "half",
    };
    rebuilt = new Request(url, init);
  } catch (error) {
    if (error instanceof TypeError) return new Response(null, { status: 400 });
    throw error;
  }
  if (trace) Object.defineProperty(rebuilt, "method", { get: () => "TRACE" });
  return rebuilt;
}
