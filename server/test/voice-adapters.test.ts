// The voice services' Google adapters against a stand-in fetch: what each
// sends and how it reads the answer. No network; fictional ids only.
import { expect, test } from "bun:test";
import { cloudStorage, DELETE_CONCURRENCY } from "../src/voice/gcs";
import { GoogleError, type Fetch } from "../src/voice/google";

const USER = "user_fictional01";

/** A bucket of named objects behind the JSON API's list and delete calls,
 * counting the deletes in flight. */
function fakeBucket(names: string[], failDelete?: string) {
  const objects = new Set(names);
  const seen = { inFlight: 0, maxInFlight: 0, requests: [] as string[] };
  const fetch: Fetch = async (input, init) => {
    const url = new URL(input);
    seen.requests.push(`${init.method ?? "GET"} ${url.pathname}`);
    if ((init.method ?? "GET") === "DELETE") {
      const name = decodeURIComponent(url.pathname.split("/o/")[1]!);
      seen.inFlight++;
      seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
      await new Promise((r) => setTimeout(r, 2));
      seen.inFlight--;
      if (name === failDelete) return new Response("no", { status: 503 });
      objects.delete(name);
      return new Response(null, { status: 204 });
    }
    const prefix = url.searchParams.get("prefix")!;
    const max = Number(url.searchParams.get("maxResults"));
    // Like Cloud Storage's, a page token resumes after the last name given,
    // so deleting a page does not shift the next.
    const after = url.searchParams.get("pageToken") ?? "";
    const all = [...objects]
      .filter((n) => n.startsWith(prefix) && n > after)
      .sort();
    const page = all.slice(0, max);
    return Response.json({
      items: page.map((name) => ({ name })),
      ...(all.length > max ? { nextPageToken: page.at(-1) } : {}),
    });
  };
  return { objects, seen, fetch };
}

test("a prefix clear deletes a bounded number at once, and fails if any delete fails", async () => {
  const names = Array.from(
    { length: 1_500 },
    (_, n) =>
      `audio/${USER}/${String(n).padStart(8, "0")}-0000-4000-8000-000000000000/mic.flac`,
  );
  const ok = fakeBucket(names);
  const gcs = cloudStorage({
    bucket: "fictional-bucket",
    accessToken: async () => "token",
    fetch: ok.fetch,
  });
  expect(await gcs.deletePrefix(`audio/${USER}/`)).toEqual({
    deleted: 1_500,
    remaining: 0,
  });
  expect(ok.objects.size).toBe(0);
  expect(ok.seen.maxInFlight).toBe(DELETE_CONCURRENCY);

  // One refused delete fails the clear, so no caller counts it done.
  const bad = fakeBucket(names, names[700]);
  const failing = cloudStorage({
    bucket: "fictional-bucket",
    accessToken: async () => "token",
    fetch: bad.fetch,
  });
  const error = await failing.deletePrefix(`audio/${USER}/`).catch((e) => e);
  expect(error).toBeInstanceOf(GoogleError);
  expect(error.message).toBe("storage_error_503");
  expect(bad.objects.has(names[700]!)).toBe(true);
  // It stopped there: no later page was listed or deleted.
  expect(bad.objects.has(names[1_499]!)).toBe(true);
  expect(bad.seen.maxInFlight).toBeLessThanOrEqual(DELETE_CONCURRENCY);
});
