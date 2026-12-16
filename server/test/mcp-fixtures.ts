import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAccessTokenVerifier } from "../src/token";
import type { localStore } from "./local-store";

export const issuer = "https://auth.example/milton/auth";
export const origin = "http://localhost:3001";
export const resource = origin + "/mcp";

export async function tokenFixture(
  pg: Awaited<ReturnType<typeof localStore>>["pg"],
  target = resource,
  // The scopes the verifier accepts; MCP's unless a test gives the voice API's.
  scopes?: ReadonlySet<string>,
) {
  await pg.exec(`CREATE SCHEMA IF NOT EXISTS milton_guard;
  CREATE TABLE IF NOT EXISTS milton_guard.fixture_binding(reference text PRIMARY KEY,subject text,client_id text,active boolean DEFAULT true);
  CREATE OR REPLACE FUNCTION milton_guard.binding_status(text,text,text,text[],text[]) RETURNS jsonb LANGUAGE SQL AS $$ SELECT jsonb_build_object('reference',reference,'miltonIdentityIncarnation','f:1','miltonSecurityGeneration','f:2') FROM milton_guard.fixture_binding WHERE reference=$1 AND subject=$2 AND client_id=$3 AND active $$;`);

  const key = await generateKeyPair("EdDSA");
  const jwk = {
    ...(await exportJWK(key.publicKey)),
    kid: "fixture",
    alg: "EdDSA",
  };
  return {
    verify: createAccessTokenVerifier(
      { issuer, resource: target, scopes },
      async () => Response.json({ keys: [jwk] }),
    ),
    token: async (
      subject: string,
      clientId = "verified-client",
      scope = "openid milton:read milton:write",
      // Claims that replace or join the usual ones, and the header's type.
      extra: Record<string, unknown> = {},
      typ = "at+jwt",
    ) => {
      const binding = crypto.randomUUID();
      await pg.query(
        `INSERT INTO milton_guard.fixture_binding(reference,subject,client_id) VALUES($1,$2,$3)`,
        [binding, subject, clientId],
      );
      const jwt = new SignJWT({
        sub: subject,
        client_id: clientId,
        azp: clientId,
        scope,
        miltonBinding: binding,
        miltonIdentityIncarnation: "f:1",
        miltonSecurityGeneration: "f:2",
        ...extra,
      }).setProtectedHeader({ alg: "EdDSA", kid: "fixture", typ });
      if (!("iss" in extra)) jwt.setIssuer(issuer);
      if (!("aud" in extra)) jwt.setAudience(target);
      if (!("exp" in extra)) jwt.setExpirationTime("1h");
      if (!("iat" in extra)) jwt.setIssuedAt();
      return jwt.setJti(crypto.randomUUID()).sign(key.privateKey);
    },
  };
}

export const goodIntent = {
  situation: "a fictional reply",
  medium: "email",
  audience: "a client",
  purpose: "reply",
};
