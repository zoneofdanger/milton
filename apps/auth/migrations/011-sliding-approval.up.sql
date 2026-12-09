-- scripts/migrate.ts runs this file and its ledger row in one transaction.
-- Sliding approval (Peter, 2026-12-08). An approval now ends after 30 days
-- without use, not 30 days after it was made, with no overall cap: each new
-- refresh-token row for an approval (its first issuance and every rotation)
-- moves the binding's expires_at to greatest(expires_at, now() + 30 days),
-- under the binding lock token_gate already takes. Only a row that passes
-- every existing check extends anything, so an expired, revoked or superseded
-- approval is never revived. Access-token rows extend nothing, so the app's own
-- sign-in, which has no refresh token, keeps a fixed 30 days. 009's eviction by
-- earliest expires_at now drops the least recently used approval.
--
-- As 003 otherwise: the same checks, byte for byte, and the same two triggers.
-- CREATE OR REPLACE keeps the function's owner (milton_auth_owner, which owns
-- authorization_binding) and privileges; its SECURITY DEFINER and search path
-- are restated. No data changes: existing bindings keep their expiry until
-- their next refresh.
CREATE OR REPLACE FUNCTION milton_guard.token_gate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
DECLARE b milton_guard.authorization_binding; u milton_auth."user";
BEGIN
 IF pg_catalog.current_setting('credential.locked',true) IS DISTINCT FROM NEW."userId" THEN RAISE EXCEPTION 'missing original subject parent lock before token child'; END IF;
 IF TG_OP='UPDATE' AND
 (NEW."referenceId",NEW."userId",NEW."clientId",NEW.scopes,NEW.resources) IS NOT DISTINCT FROM
 (OLD."referenceId",OLD."userId",OLD."clientId",OLD.scopes,OLD.resources) THEN RETURN NEW; END IF;
 SELECT * INTO STRICT u FROM milton_auth."user" WHERE id=NEW."userId" FOR UPDATE;
 SELECT * INTO STRICT b FROM milton_guard.authorization_binding WHERE reference=NEW."referenceId" FOR UPDATE;
 IF b.state<>'active' OR NOT b.authorization_consumed OR b.expires_at<now()
 OR (b.origin_user,b.client_id,b."miltonIdentityIncarnation",b."miltonSecurityGeneration") IS DISTINCT FROM
 (NEW."userId",NEW."clientId",u."miltonIdentityIncarnation",u."miltonSecurityGeneration")
 OR NOT ARRAY(SELECT jsonb_array_elements_text(NEW.scopes::jsonb)) <@ b.final_scopes
 OR NOT ARRAY(SELECT jsonb_array_elements_text(NEW.resources::jsonb)) <@ b.resources
 THEN RAISE EXCEPTION 'invalid token binding' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' AND NEW."referenceId" IS DISTINCT FROM OLD."referenceId" THEN
 RAISE EXCEPTION 'immutable token reference' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' AND TG_TABLE_SCHEMA='milton_auth' AND TG_TABLE_NAME='oauthRefreshToken' THEN
 UPDATE milton_guard.authorization_binding SET expires_at=greatest(expires_at,now()+interval '30 days') WHERE reference=b.reference;
 END IF;
 RETURN NEW;
END $$;
