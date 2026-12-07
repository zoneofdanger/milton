-- scripts/migrate.ts runs this file and its ledger row in one transaction.
-- Safe JSON parsing in cleanup_operation. Checking milton_auth.verification
-- values with pg_catalog.pg_input_is_valid(value,'pg_catalog.jsonb') before
-- casting to jsonb prevents a malformed, NUL-escaped or overflowing value
-- starting with '{' from aborting disconnect or account-deletion cleanup.
--
-- As 008 otherwise: the same bounds, locks, client-link cleanup and deletion
-- order. CREATE OR REPLACE keeps the function's owner and privileges; its
-- SECURITY DEFINER and search path are restated. No data changes.
CREATE OR REPLACE FUNCTION milton_guard.cleanup_operation(p_operation text,p_limit integer) RETURNS text
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE op milton_guard.security_operation; rows_done integer:=0; n integer; remaining boolean; link record;
BEGIN
 IF p_limit NOT BETWEEN 1 AND 16 THEN RAISE EXCEPTION 'bounded cleanup required' USING ERRCODE='23514'; END IF;
 SELECT * INTO STRICT op FROM milton_guard.security_operation WHERE operation_id=p_operation;
 -- Account before operation and provider children. Missing/recreated identities
 -- never cause the operation to resolve a new account by email or current state.
 PERFORM 1 FROM milton_auth."user" WHERE id=op.origin_user AND "miltonIdentityIncarnation"=op.incarnation FOR UPDATE;
 PERFORM pg_catalog.set_config('credential.locked',op.origin_user,true);
 SELECT * INTO STRICT op FROM milton_guard.security_operation WHERE operation_id=p_operation FOR UPDATE;
 IF op.progress='complete' THEN RETURN op.progress; END IF;
 DELETE FROM milton_auth."oauthAccessToken" WHERE id IN
 (SELECT id FROM milton_auth."oauthAccessToken" WHERE "referenceId"=ANY(op.targets) ORDER BY id LIMIT p_limit);
 GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
 DELETE FROM milton_auth."oauthRefreshToken" WHERE id IN
 (SELECT r.id FROM milton_auth."oauthRefreshToken" r WHERE r."referenceId"=ANY(op.targets) AND NOT EXISTS(SELECT 1 FROM milton_auth."oauthAccessToken" a WHERE a."refreshId"=r.id) ORDER BY r.id LIMIT p_limit);
 GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
 DELETE FROM milton_auth."oauthConsent" WHERE id IN
 (SELECT id FROM milton_auth."oauthConsent" WHERE "referenceId"=ANY(op.targets) ORDER BY id LIMIT p_limit);
 GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
 DELETE FROM milton_auth.verification WHERE id IN
 (SELECT id FROM milton_auth.verification WHERE (CASE WHEN value LIKE '{%' AND pg_catalog.pg_input_is_valid(value,'pg_catalog.jsonb') THEN value::jsonb ELSE '{}'::jsonb END)->>'referenceId'=ANY(op.targets) ORDER BY id LIMIT p_limit);
 GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
 SELECT EXISTS(SELECT 1 FROM milton_auth."oauthAccessToken" WHERE "referenceId"=ANY(op.targets)) OR
 EXISTS(SELECT 1 FROM milton_auth."oauthRefreshToken" WHERE "referenceId"=ANY(op.targets)) OR
 EXISTS(SELECT 1 FROM milton_auth."oauthConsent" WHERE "referenceId"=ANY(op.targets)) OR
 EXISTS(SELECT 1 FROM milton_auth.verification WHERE (CASE WHEN value LIKE '{%' AND pg_catalog.pg_input_is_valid(value,'pg_catalog.jsonb') THEN value::jsonb ELSE '{}'::jsonb END)->>'referenceId'=ANY(op.targets)) INTO remaining;
 IF NOT remaining AND op.kind='delete' AND EXISTS(SELECT 1 FROM milton_auth."user" WHERE id=op.origin_user AND "miltonIdentityIncarnation"=op.incarnation) THEN
  -- Unprivileged clients cannot be user-owned in this service. Refuse unknown retained shapes before any FK cascade.
  IF EXISTS(SELECT 1 FROM milton_auth."oauthClient" WHERE "userId"=op.origin_user) OR EXISTS(SELECT 1 FROM milton_auth."oauthAccessToken" WHERE "userId"=op.origin_user) OR EXISTS(SELECT 1 FROM milton_auth."oauthRefreshToken" WHERE "userId"=op.origin_user) OR EXISTS(SELECT 1 FROM milton_auth."oauthConsent" WHERE "userId"=op.origin_user) THEN
   RAISE EXCEPTION 'owned client deletion requires app composition' USING ERRCODE='23514'; END IF;
  -- Each registration this account authorized, under the registration's lock so
  -- a concurrent deletion or consent sees the other's link. An anonymous one no
  -- other account authorized goes with its dependents; one another account
  -- authorized keeps working for it, its name and contacts cleared. Either way
  -- its marker keeps them from coming back, even under the same client ID.
  -- Milton's own app and any owned client only lose the link.
  FOR link IN SELECT l.client_id FROM milton_guard.client_link l WHERE l.origin_user=op.origin_user ORDER BY l.client_id LIMIT p_limit LOOP
   PERFORM 1 FROM milton_auth."oauthClient" WHERE "clientId"=link.client_id FOR UPDATE;
   DELETE FROM milton_guard.client_link WHERE origin_user=op.origin_user AND client_id=link.client_id;
   GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
   IF EXISTS(SELECT 1 FROM milton_auth."oauthClient" c WHERE c."clientId"=link.client_id AND c."userId" IS NULL AND c."referenceId" IS NULL)
   AND NOT EXISTS(SELECT 1 FROM milton_guard.first_party_policy f WHERE f.client_id=link.client_id) THEN
    INSERT INTO milton_guard.cleared_client(client_hash) VALUES(milton_guard.client_hash(link.client_id)) ON CONFLICT DO NOTHING;
    IF EXISTS(SELECT 1 FROM milton_guard.client_link l WHERE l.client_id=link.client_id) THEN
     UPDATE milton_auth."oauthClient" SET name=NULL,contacts=NULL WHERE "clientId"=link.client_id;
    ELSE
     DELETE FROM milton_auth."oauthClient" WHERE "clientId"=link.client_id;
    END IF;
   END IF;
  END LOOP;
  DELETE FROM milton_auth.session WHERE id IN
  (SELECT id FROM milton_auth.session WHERE "userId"=op.origin_user AND "miltonIdentityIncarnation"=op.incarnation ORDER BY id LIMIT p_limit);
  GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
  DELETE FROM milton_auth.account WHERE id IN
  (SELECT id FROM milton_auth.account WHERE "userId"=op.origin_user ORDER BY id LIMIT p_limit);
  GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
  SELECT EXISTS(SELECT 1 FROM milton_auth.session WHERE "userId"=op.origin_user) OR
  EXISTS(SELECT 1 FROM milton_auth.account WHERE "userId"=op.origin_user) OR
  EXISTS(SELECT 1 FROM milton_guard.client_link WHERE origin_user=op.origin_user) INTO remaining;
  IF NOT remaining THEN
   -- Every reference to a binding is gone above, and bind_flow refuses while the
   -- deletion exists. At most 256 rows: bind_flow refuses a user's 257th binding.
   DELETE FROM milton_guard.authorization_binding WHERE origin_user=op.origin_user;
   GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
   DELETE FROM milton_auth."user" WHERE id=op.origin_user AND "miltonIdentityIncarnation"=op.incarnation;
   GET DIAGNOSTICS n=ROW_COUNT; rows_done:=rows_done+n;
  END IF;
 END IF;
 UPDATE milton_guard.security_operation SET cleaned_count=cleaned_count+rows_done,
 targets=CASE WHEN remaining THEN targets ELSE ARRAY[]::text[] END,
 progress=CASE WHEN remaining THEN 'tokens-cleaned' ELSE 'complete' END
 WHERE operation_id=p_operation RETURNING progress INTO op.progress;
 RETURN op.progress;
END $$;
