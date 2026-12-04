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
    } catch {
      // The body broke off: the client hung up, its framing was malformed or
      // it ran out of time. That is the client's mistake, so a 400, before
      // any work, and never logged as an unexpected error.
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
