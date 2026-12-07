// Run by mcp-protocol.test.ts under Node with default flags, as production runs: the
// real MCP handler behind @hono/node-server on a local PGlite. Each body is
// one that once made a send fail with nothing to catch it, which exits Node;
// after each, the process must still answer an ordinary call. Prints one JSON
// line per body, then "alive".
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { serve } from "@hono/node-server";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createMiltonHandler } from "../src/handler";
import { resolveIdentityAccount } from "../src/store";
import { storeDatabase } from "./local-store";

const issuer = "https://auth.example/milton/auth";
const pg = new PGlite();
await migrate(drizzle(pg), { migrationsFolder: process.argv[2]! });
// Every binding is current at incarnation 1, generation 1.
await pg.exec(`CREATE SCHEMA milton_guard;
  CREATE FUNCTION milton_guard.binding_status(text,text,text,text[],text[]) RETURNS jsonb LANGUAGE sql
    AS $$ SELECT jsonb_build_object('reference',$1,'miltonIdentityIncarnation','1','miltonSecurityGeneration','1') $$;`);
// The app's own schema (milton_app), as auth-fixtures.ts's appSchema builds
// it: account creation reads its deletions.
await pg.exec(
  `CREATE ROLE milton_auth_runtime; CREATE ROLE milton_app_runtime; CREATE ROLE milton_mcp_runtime;`,
);
for (const file of [
  "005-app.up.sql",
  "012-session-token-nullable.up.sql",
  "013-drop-session-access-token.up.sql",
])
  await pg.exec(
    readFileSync(join(process.argv[2]!, "..", "migrations", file), "utf8"),
  );
const db = storeDatabase(pg);
await resolveIdentityAccount(
  { storeDatabase: db },
  { provider: issuer, subject: "node" },
);
const handler = createMiltonHandler(
  {
    storeDatabase: db,
    issuer,
    resource: "http://127.0.0.1/mcp",
    appOrigin: "http://127.0.0.1",
  },
  async () =>
    ({
      issuer,
      subject: "node",
      clientId: "node-client",
      scope: "openid milton:read milton:write",
      expiresAt: Date.now() / 1000 + 3600,
      binding: "node-binding",
      incarnation: "1",
      generation: "1",
    }) as never,
  () => {},
);
const server = serve({ fetch: handler, hostname: "127.0.0.1", port: 0 });
await new Promise((resolve) => server.once("listening", resolve));
const { port } = server.address() as AddressInfo;

const post = async (body: unknown) => {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      Authorization: "Bearer node",
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
};
const call = (id: number, name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
const read = (id: number) =>
  call(id, "get_report", {
    intent: {
      situation: "a fictional reply",
      medium: "email",
      audience: "a client",
      purpose: "reply",
    },
  });
// Two answers under one id: the second has no stream left to go to.
const bodies = [
  [call(1, "get_report", {}), call(1, "get_report", {})],
  [call(1, "get_report", {}), read(2), call(1, "get_report", {})],
  [call(1, "get_cover_sheet", {}), call(1, "get_cover_sheet", {})],
];
for (const body of bodies) {
  const sent = await post(body);
  const after = await post(read(9));
  console.log(
    JSON.stringify({
      status: sent.status,
      answered: after.status === 200 && after.text.includes('\\"memos\\"'),
    }),
  );
}
console.log("alive");
server.close();
await pg.close();
process.exit(0);
