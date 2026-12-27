-- ============================================================
-- 056_account_access_gaps.sql — close the cross-account gaps found
--                               in the December 2026 audit
--
-- Sign-up is open on this project, so "any authenticated user" means
-- anyone. Every gap below was reproduced on migrations 001-055 before
-- it was closed.
--
--   1. profiles_insert (017) checked only `auth.uid() = user_id`, so a
--      user WITHOUT a profile could insert one with any account_id and
--      account_role: owner of somebody else's company. The guard from
--      034 is BEFORE UPDATE and never saw it. Two ways to have no
--      profile: sign up without an email (handle_new_user fails on the
--      NOT NULL and swallows the error), or lose it through gap 2.
--      The policy goes, and so does the INSERT privilege.
--
--   2. redeem_invitation (019) promised to refuse the owner of an
--      account with teammates, but only compared owner_user_id. It
--      moved the owner and deleted the account, and the cascade took
--      the teammates' profiles with it. It also deleted API keys,
--      webhooks, AI settings, quotes and quick replies without a word:
--      those tables came after 019 and its "has data" check never
--      learned about them. Both are refused now. The role was already
--      safe: it comes from the invitation, whose CHECK rejects 'owner'.
--
--   3. accounts_update (017) lets an admin write every column of the
--      account, owner_user_id included. The pointer now moves only
--      through transfer_account_ownership (018), which is owner-only
--      and moves the roles in the same transaction.
--
--   4. deals.conversation_id had no ON DELETE action, so a contact with
--      a deal linked to its chat (the bot links the deals it opens when
--      it sends a quote) could not be deleted. SET NULL, as 004 did for
--      contact_id.
--
--   5. user_id on the shared tables was ON DELETE CASCADE from when
--      each user was their own tenant. Since 017 it only records who
--      created the row, yet deleting a teammate's login still deleted
--      the company's contacts, chats and deals. RESTRICT now, like
--      accounts.owner_user_id: the delete fails and nothing is lost.
--      Not SET NULL: the webhook, the flow and automation engines and
--      the template guard (src/lib/whatsapp/template-row-guard.ts) all
--      need a user_id, so a NULL would break sending instead.
--      How to delete a login from now on is at the end of this file.
--
--   6. An invitation outlived the admin who made it: someone removed from
--      the team could walk back in, as admin, with a link they had made
--      before. The author was no help to find it, because
--      account_invitations_modify (017) lets an admin write any column:
--      sign a link as the owner, or put a token they know on a
--      colleague's. Now the database signs each invitation, nobody edits
--      one, and losing the admin role voids the pending ones.
--
-- No row is changed. The app needs no new code: nothing in src/ inserts
-- a profile or writes owner_user_id.
--
-- Run it as one transaction (the SQL editor and `supabase db push` both
-- do). Read-only checks for before and after are in
-- supabase/checks/056_account_access_gaps.sql.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

-- The ALTER TABLEs below need a short exclusive lock on tables the
-- WhatsApp webhook writes to. Give up after 5 s and roll back rather
-- than queue live traffic behind this migration; then just run it again.
SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. PROFILES — nobody inserts one from the API
--
-- handle_new_user (sign-up) runs as postgres and creates the row;
-- redeem_invitation and the member RPCs only move it. Revoking the
-- privilege as well keeps this closed if 017, which is re-runnable,
-- ever recreates its policy. service_role keeps its access.
-- ============================================================
DROP POLICY IF EXISTS profiles_insert ON profiles;
REVOKE INSERT ON profiles FROM anon, authenticated;

-- ============================================================
-- 2. REDEEM_INVITATION
--
-- Same contract as 019: same signature, same SQLSTATEs (42501, 22023,
-- 23505), same order. What is new:
--   - the caller's profile and the account they are leaving are locked,
--     so nobody can join it or write to it between the checks and the
--     DELETE;
--   - an invitation is refused once its author is not an admin of the
--     account any more (section 6);
--   - an account with other members is refused;
--   - the data check covers the tables added after 019.
-- ============================================================
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID  -- the joined account_id
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  -- Lock the caller's profile: two redemptions by the same person run
  -- one after the other, and the second sees where the first left them.
  -- Before the invitation, because removing a member locks them in that
  -- order too (section 6) and the two must not deadlock.
  SELECT account_id INTO v_old_account_id
  FROM profiles
  WHERE user_id = v_caller_id
  FOR UPDATE;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  -- Section 6 deletes these when the author loses the role. This catches
  -- the ones it cannot: left from before 056, saved while the removal was
  -- running, or without an author because the login was deleted.
  IF NOT EXISTS (
    SELECT 1 FROM profiles
    WHERE user_id = v_inv.created_by_user_id
      AND account_id = v_inv.account_id
      AND account_role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'Invitation is no longer valid' USING ERRCODE = '22023';
  END IF;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  -- Edge case: the inviter sent themselves a link, or the
  -- caller is somehow already in the inviter's account.
  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  -- Lock the account being left. Every insert that references it takes
  -- a key-share lock on this row, so until we commit nobody can join it
  -- or add data to it, and the checks below still hold at the DELETE.
  SELECT owner_user_id INTO v_old_account_owner
  FROM accounts
  WHERE id = v_old_account_id
  FOR UPDATE;

  -- Safety: the caller must be the SOLE OWNER of their current
  -- account (i.e. their fresh personal account from signup or a
  -- prior removal). Any other state means they're either:
  --   - a member of another shared account (joining a second
  --     would silently orphan their access to the first), or
  --   - the owner of an account with teammates (deleting it would
  --     delete their profiles too).
  -- Either way, the safe answer is "make a different login".
  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  IF EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) THEN
    RAISE EXCEPTION 'Your account has other members; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  -- Belt: even if they own their account, refuse if it has any
  -- domain data — the DELETE below would take it along. Only tables a
  -- person fills in: deals, runs and logs come from one of these.
  -- quote_project_types is left out because 041 seeded a row into
  -- every account that existed then, empty ones included.
  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quote_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quotes WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  -- Move the profile first so the cascade-on-delete of the old
  -- account doesn't try to nuke this user's profile too.
  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  -- Clean up the personal account, empty and memberless by the checks
  -- above.
  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;

-- ============================================================
-- 3. ACCOUNTS — owner_user_id moves only through the transfer RPC
--
-- Same shape as enforce_profile_privilege_columns (034): RLS picks
-- rows, not columns, so a trigger guards the column. SECURITY INVOKER
-- on purpose: current_user must be the caller. The RPC runs as postgres
-- and the server as service_role, so both pass. The owner is refused
-- here too: a bare UPDATE would leave the roles on profiles behind.
-- ============================================================
CREATE OR REPLACE FUNCTION public.enforce_account_owner_column()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     AND current_user IN ('anon', 'authenticated')
  THEN
    RAISE EXCEPTION
      'owner_user_id cannot be changed directly; use transfer_account_ownership'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_account_owner_column() OWNER TO postgres;

DROP TRIGGER IF EXISTS enforce_account_owner_column ON public.accounts;
CREATE TRIGGER enforce_account_owner_column
  BEFORE UPDATE ON public.accounts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_account_owner_column();

-- ============================================================
-- 4. DEALS — deleting a chat unlinks its deal
-- ============================================================
ALTER TABLE deals
  DROP CONSTRAINT IF EXISTS deals_conversation_id_fkey,
  ADD CONSTRAINT deals_conversation_id_fkey
    FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    ON DELETE SET NULL;

-- ============================================================
-- 5. SHARED TABLES — deleting a login never deletes company data
--
-- Left on CASCADE, because the row is about the person and not the
-- company: profiles, member_presence, notifications and
-- push_subscriptions.
-- ============================================================
ALTER TABLE contacts
  DROP CONSTRAINT IF EXISTS contacts_user_id_fkey,
  ADD CONSTRAINT contacts_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE conversations
  DROP CONSTRAINT IF EXISTS conversations_user_id_fkey,
  ADD CONSTRAINT conversations_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE contact_notes
  DROP CONSTRAINT IF EXISTS contact_notes_user_id_fkey,
  ADD CONSTRAINT contact_notes_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE tags
  DROP CONSTRAINT IF EXISTS tags_user_id_fkey,
  ADD CONSTRAINT tags_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE custom_fields
  DROP CONSTRAINT IF EXISTS custom_fields_user_id_fkey,
  ADD CONSTRAINT custom_fields_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE whatsapp_config
  DROP CONSTRAINT IF EXISTS whatsapp_config_user_id_fkey,
  ADD CONSTRAINT whatsapp_config_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE message_templates
  DROP CONSTRAINT IF EXISTS message_templates_user_id_fkey,
  ADD CONSTRAINT message_templates_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE quick_replies
  DROP CONSTRAINT IF EXISTS quick_replies_user_id_fkey,
  ADD CONSTRAINT quick_replies_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE pipelines
  DROP CONSTRAINT IF EXISTS pipelines_user_id_fkey,
  ADD CONSTRAINT pipelines_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE deals
  DROP CONSTRAINT IF EXISTS deals_user_id_fkey,
  ADD CONSTRAINT deals_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE broadcasts
  DROP CONSTRAINT IF EXISTS broadcasts_user_id_fkey,
  ADD CONSTRAINT broadcasts_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE automations
  DROP CONSTRAINT IF EXISTS automations_user_id_fkey,
  ADD CONSTRAINT automations_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE automation_logs
  DROP CONSTRAINT IF EXISTS automation_logs_user_id_fkey,
  ADD CONSTRAINT automation_logs_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE automation_pending_executions
  DROP CONSTRAINT IF EXISTS automation_pending_executions_user_id_fkey,
  ADD CONSTRAINT automation_pending_executions_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE flows
  DROP CONSTRAINT IF EXISTS flows_user_id_fkey,
  ADD CONSTRAINT flows_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE flow_runs
  DROP CONSTRAINT IF EXISTS flow_runs_user_id_fkey,
  ADD CONSTRAINT flow_runs_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;

-- The drops above go by constraint name. If this database has one of
-- these foreign keys under another name, the old action would survive
-- next to the new one: stop and roll everything back instead.
DO $$
DECLARE
  v_left TEXT;
BEGIN
  SELECT string_agg(format('%s on %s', c.conname, c.conrelid::regclass), ', ')
  INTO v_left
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND (
      (c.confrelid = 'auth.users'::regclass
        AND c.confdeltype = 'c'
        AND c.conrelid = ANY (ARRAY[
          'contacts', 'conversations', 'contact_notes', 'tags',
          'custom_fields', 'whatsapp_config', 'message_templates',
          'quick_replies', 'pipelines', 'deals', 'broadcasts',
          'automations', 'automation_logs',
          'automation_pending_executions', 'flows', 'flow_runs'
        ]::regclass[]))
      OR (c.conrelid = 'deals'::regclass
        AND c.confrelid = 'conversations'::regclass
        AND c.confdeltype <> 'n')
    );

  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION '056: foreign keys still on their old action: %', v_left;
  END IF;
END $$;

-- ============================================================
-- 6. INVITATIONS — none outlives the admin role of its author
--
-- The app creates, lists and deletes invitations but never edits one;
-- redeem_invitation, which marks them used, runs as postgres.
-- ============================================================
REVOKE UPDATE ON account_invitations FROM anon, authenticated;

-- SECURITY INVOKER on purpose, as in section 3: the server
-- (service_role) may still name the author.
CREATE OR REPLACE FUNCTION public.sign_account_invitation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    NEW.created_by_user_id := auth.uid();
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.sign_account_invitation() OWNER TO postgres;

DROP TRIGGER IF EXISTS sign_account_invitation ON public.account_invitations;
CREATE TRIGGER sign_account_invitation
  BEFORE INSERT ON public.account_invitations
  FOR EACH ROW EXECUTE FUNCTION public.sign_account_invitation();

-- On profiles rather than inside remove_account_member, so that every way
-- of losing the role counts: removed, or changed to agent or viewer. An
-- owner who transfers the account stays admin and keeps theirs. Deleted,
-- like the Revoke button in Settings > Members does; the used ones stay
-- as the record of who came in.
CREATE OR REPLACE FUNCTION public.void_invitations_of_former_admin()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  DELETE FROM account_invitations
  WHERE account_id = OLD.account_id
    AND created_by_user_id = OLD.user_id
    AND accepted_at IS NULL;
  RETURN NULL;
END;
$$;

ALTER FUNCTION public.void_invitations_of_former_admin() OWNER TO postgres;

DROP TRIGGER IF EXISTS void_invitations_of_former_admin ON public.profiles;
CREATE TRIGGER void_invitations_of_former_admin
  AFTER UPDATE ON public.profiles
  FOR EACH ROW
  WHEN (
    OLD.account_role IN ('owner', 'admin')
    AND (
      NEW.account_id IS DISTINCT FROM OLD.account_id
      OR NEW.account_role NOT IN ('owner', 'admin')
    )
  )
  EXECUTE FUNCTION public.void_invitations_of_former_admin();

-- ============================================================
-- Deleting a teammate's login from now on
--
-- The dashboard refuses while the person still appears as the creator
-- of company rows. Hand those rows to the owner of the account they are
-- in, then delete the login as usual:
--
-- >>> reassign
-- DO $$
-- DECLARE
--   v_user UUID := '<user-id>';
--   v_table TEXT;
-- BEGIN
--   FOREACH v_table IN ARRAY ARRAY[
--     'contacts', 'conversations', 'contact_notes', 'tags',
--     'custom_fields', 'whatsapp_config', 'message_templates',
--     'quick_replies', 'pipelines', 'deals', 'broadcasts',
--     'automations', 'automation_logs',
--     'automation_pending_executions', 'flows', 'flow_runs'
--   ] LOOP
--     EXECUTE format(
--       'UPDATE %I t SET user_id = a.owner_user_id FROM accounts a
--        WHERE a.id = t.account_id AND t.user_id = $1', v_table)
--     USING v_user;
--   END LOOP;
-- END $$;
-- <<< reassign
--
-- Someone removed from Settings > Members, or who signed up on their
-- own, also owns a personal account, and accounts.owner_user_id has
-- refused the delete since 017. That account has to go first.
-- ============================================================
