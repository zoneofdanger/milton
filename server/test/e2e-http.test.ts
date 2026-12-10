import { expect, test } from "bun:test";
import { browser, CheckError, PRODUCTION } from "../scripts/e2e-http";

/** A browser over a fake fetch: each request records its Cookie header, and the
 * response sets the cookies the test gives for that path. */
const fake = (setCookies: Record<string, string[]>) => {
  const sent: Record<string, string | null> = {};
  const b = browser(PRODUCTION, async (url, init) => {
    const { pathname } = new URL(url);
    sent[pathname] = new Headers(init.headers).get("Cookie");
    const headers = new Headers();
    for (const c of setCookies[pathname] ?? []) headers.append("Set-Cookie", c);
    return new Response("", { status: 200, headers });
  });
  return { b, sent };
};
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "passed",
    (e) => (e instanceof CheckError ? e.code : String(e)),
  );

test("the check's cookie jar sends a cookie only under its Path", async () => {
  const { b, sent } = fake({
    "/start": [
      "__Host-milton-session=s; Path=/; Secure; HttpOnly",
      "scoped=x; Path=/api; Secure",
    ],
  });
  await b.go(PRODUCTION.app + "/start");
  await b.go(PRODUCTION.app + "/api/auth/ok");
  await b.go(PRODUCTION.app + "/apiary");
  await b.go(PRODUCTION.app + "/");
  expect(sent["/api/auth/ok"]).toBe("scoped=x; __Host-milton-session=s");
  expect(sent["/apiary"]).toBe("__Host-milton-session=s");
  expect(sent["/"]).toBe("__Host-milton-session=s");
});

test("the check refuses a prefixed cookie a browser would reject", async () => {
  for (const cookie of [
    "__Host-milton-session=s; Path=/; HttpOnly",
    "__Host-milton-session=s; Path=/app; Secure",
    "__Host-milton-session=s; Secure",
    "__Host-milton-session=s; Path=/; Secure; Domain=meetmilton.com",
    "__Secure-better-auth.session_token=t; Path=/; HttpOnly",
  ])
    expect(
      await code(fake({ "/": [cookie] }).b.go(PRODUCTION.auth + "/")),
    ).toBe("cookie_rejected");
  for (const cookie of [
    "__Host-milton-session=s; Path=/; Secure; HttpOnly; SameSite=Lax",
    "__Secure-better-auth.session_token=t; Path=/; Secure; Domain=auth.meetmilton.com",
    // An empty Domain is ignored, so the cookie is still host-only.
    "__Host-milton-session=s; Path=/; Secure; Domain=",
  ])
    expect(
      await code(fake({ "/": [cookie] }).b.go(PRODUCTION.auth + "/")),
    ).toBe("passed");
});

test("the check's cookie jar drops a cookie a browser would have expired", async () => {
  const sentAfter = async (...cookies: string[]) => {
    const { b, sent } = fake({ "/start": cookies });
    await b.go(PRODUCTION.app + "/start");
    await b.go(PRODUCTION.app + "/");
    return sent["/"];
  };
  const live = "__Host-milton-session=s; Path=/; Secure";
  const past = "Expires=Thu, 01 Jan 1970 00:00:00 GMT";
  const future = "Expires=Fri, 01 Jan 2100 00:00:00 GMT";
  // Set already expired: never sent.
  expect(await sentAfter(`${live}; ${past}`)).toBeNull();
  expect(await sentAfter(`${live}; Max-Age=0`)).toBeNull();
  // A later Set-Cookie that expires it removes the one held.
  expect(await sentAfter(live, `${live}; ${past}`)).toBeNull();
  expect(await sentAfter(live, `${live}; Max-Age=-1`)).toBeNull();
  // Max-Age wins over Expires, both ways.
  expect(await sentAfter(`${live}; Max-Age=600; ${past}`)).toBe(
    "__Host-milton-session=s",
  );
  expect(await sentAfter(`${live}; Max-Age=0; ${future}`)).toBeNull();
  // An empty value is a value, not a deletion.
  expect(await sentAfter("__Host-milton-csrf=; Path=/; Secure")).toBe(
    "__Host-milton-csrf=",
  );
  expect(await sentAfter(`${live}; ${future}`)).toBe("__Host-milton-session=s");
});
