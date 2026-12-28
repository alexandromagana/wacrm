-- ============================================================
-- 057_former_member_access.sql — nothing a former member left behind
--                                keeps working
--
-- 056 voided the invitations of an admin who loses the role. The rest of
-- what they had stayed. Every gap below was reproduced on migrations
-- 001-056 before it was closed.
--
--   1. Their API keys and webhooks went on reading and receiving the
--      company's data. 026 made a key belong to the account on purpose;
--      this changes that: a key now lasts as long as its author is an
--      owner or admin. An integration has to use a key made by someone
--      who stays.
--
--   2. An admin could prepare for it: create a key or a webhook in a
--      colleague's name, or bring a revoked key back, because RLS picks
--      rows and not columns. The database signs keys now, as 056 does
--      with invitations, and only `revoked_at` can be edited.
--
--   3. An admin could read `token_hash`, and redeem_invitation takes the
--      hash. Removed, they could come back in with the pending
--      invitation of someone else.
--
--   4. They stayed assigned to their chats and deals, and kept their old
--      notifications, which name the company's customers.
--
-- No row is changed. The app needs no new code: it creates and revokes
-- keys the way this allows, never reads `token_hash`, and only writes
-- webhooks with the service role.
--
-- Run it as one transaction (the SQL editor and `supabase db push` both
-- do). Read-only checks for before and after are in
-- supabase/checks/057_former_member_access.sql.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. LOSING THE ADMIN ROLE stops the keys and webhooks
--
-- On profiles, next to void_invitations_of_former_admin (056) and for
-- the same reason: being removed and being made agent or viewer both
-- count. An owner who transfers the account stays admin and keeps theirs.
-- ============================================================
CREATE OR REPLACE FUNCTION public.stop_access_of_former_admin()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  UPDATE api_keys
  SET revoked_at = NOW()
  WHERE account_id = OLD.account_id
    AND created_by = OLD.user_id
    AND revoked_at IS NULL;

  UPDATE webhook_endpoints
  SET is_active = FALSE
  WHERE account_id = OLD.account_id
    AND created_by = OLD.user_id
    AND is_active;

  RETURN NULL;
END;
$$;

ALTER FUNCTION public.stop_access_of_former_admin() OWNER TO postgres;

DROP TRIGGER IF EXISTS stop_access_of_former_admin ON public.profiles;
CREATE TRIGGER stop_access_of_former_admin
  AFTER UPDATE ON public.profiles
  FOR EACH ROW
  WHEN (
    OLD.account_role IN ('owner', 'admin')
    AND (
      NEW.account_id IS DISTINCT FROM OLD.account_id
      OR NEW.account_role NOT IN ('owner', 'admin')
    )
  )
  EXECUTE FUNCTION public.stop_access_of_former_admin();

-- Deleting the login instead of removing the member leaves no UPDATE on
-- profiles to catch, but created_by goes to NULL on both tables.
CREATE OR REPLACE FUNCTION public.stop_access_without_author()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_TABLE_NAME = 'api_keys' THEN
    NEW.revoked_at := COALESCE(NEW.revoked_at, NOW());
  ELSE
    NEW.is_active := FALSE;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.stop_access_without_author() OWNER TO postgres;

DROP TRIGGER IF EXISTS stop_access_without_author ON public.api_keys;
CREATE TRIGGER stop_access_without_author
  BEFORE UPDATE ON public.api_keys
  FOR EACH ROW
  WHEN (OLD.created_by IS NOT NULL AND NEW.created_by IS NULL)
  EXECUTE FUNCTION public.stop_access_without_author();

DROP TRIGGER IF EXISTS stop_access_without_author ON public.webhook_endpoints;
CREATE TRIGGER stop_access_without_author
  BEFORE UPDATE ON public.webhook_endpoints
  FOR EACH ROW
  WHEN (OLD.created_by IS NOT NULL AND NEW.created_by IS NULL)
  EXECUTE FUNCTION public.stop_access_without_author();

-- ============================================================
-- 2. KEYS AND WEBHOOKS carry their real author
-- ============================================================

-- SECURITY INVOKER on purpose: current_user must be the caller. FOR SHARE
-- waits for a removal that is under way, so a key saved at that moment is
-- either refused here or revoked by section 1.
CREATE OR REPLACE FUNCTION public.sign_api_key()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    NEW.created_by := auth.uid();
  END IF;

  PERFORM 1
  FROM profiles
  WHERE user_id = NEW.created_by
    AND account_id = NEW.account_id
    AND account_role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'An API key needs an owner or admin of the account as its author'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.sign_api_key() OWNER TO postgres;

DROP TRIGGER IF EXISTS sign_api_key ON public.api_keys;
CREATE TRIGGER sign_api_key
  BEFORE INSERT ON public.api_keys
  FOR EACH ROW EXECUTE FUNCTION public.sign_api_key();

-- Revoking is the only edit the app makes, and it is one-way. The SQL
-- editor can still bring a key back.
REVOKE UPDATE ON api_keys FROM anon, authenticated;
GRANT UPDATE (revoked_at) ON api_keys TO authenticated;

CREATE OR REPLACE FUNCTION public.keep_api_key_revoked()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'A revoked API key cannot be used again; create a new one'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.keep_api_key_revoked() OWNER TO postgres;

DROP TRIGGER IF EXISTS keep_api_key_revoked ON public.api_keys;
CREATE TRIGGER keep_api_key_revoked
  BEFORE UPDATE ON public.api_keys
  FOR EACH ROW
  WHEN (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL)
  EXECUTE FUNCTION public.keep_api_key_revoked();

-- Webhooks are written by /api/v1/webhooks, with the service role and in
-- the name of the key's author. The browser never does.
REVOKE INSERT, UPDATE ON webhook_endpoints FROM anon, authenticated;

-- ============================================================
-- 3. INVITATIONS — the hash stays in the database
--
-- Every column but token_hash. A new column has to be granted here too.
-- ============================================================
REVOKE SELECT ON account_invitations FROM anon, authenticated;
GRANT SELECT (
  id, account_id, role, created_by_user_id, label,
  created_at, expires_at, accepted_at, accepted_by_user_id
) ON account_invitations TO authenticated;

-- ============================================================
-- 4. LEAVING THE ACCOUNT, whatever the role
--
-- The bot answers a chat that has nobody assigned. A person was handling
-- these, so it stays paused until someone takes the chat or resumes it.
-- ============================================================
CREATE OR REPLACE FUNCTION public.release_work_of_former_member()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  UPDATE conversations
  SET assigned_agent_id = NULL,
      ai_autoreply_disabled = TRUE
  WHERE account_id = OLD.account_id
    AND assigned_agent_id = OLD.user_id;

  UPDATE deals
  SET assigned_to = NULL
  WHERE account_id = OLD.account_id
    AND assigned_to = OLD.id;

  UPDATE ai_configs
  SET handoff_agent_id = NULL
  WHERE account_id = OLD.account_id
    AND handoff_agent_id = OLD.user_id;

  DELETE FROM notifications
  WHERE account_id = OLD.account_id
    AND user_id = OLD.user_id;

  RETURN NULL;
END;
$$;

ALTER FUNCTION public.release_work_of_former_member() OWNER TO postgres;

DROP TRIGGER IF EXISTS release_work_of_former_member ON public.profiles;
CREATE TRIGGER release_work_of_former_member
  AFTER UPDATE ON public.profiles
  FOR EACH ROW
  WHEN (NEW.account_id IS DISTINCT FROM OLD.account_id)
  EXECUTE FUNCTION public.release_work_of_former_member();
