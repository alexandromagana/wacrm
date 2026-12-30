-- ============================================================
-- 059_role_permissions.sql — each role does only what the app lets it
--
-- DEPLOY THE APP FIRST. The code that goes with this file sends messages
-- and saves the WhatsApp and AI settings with the service role. With older
-- code this breaks the inbox: the message goes out on WhatsApp and is not
-- saved.
--
-- The API routes check the role, but a signed-in user can also talk to the
-- database directly, and there RLS picks rows, not columns or meaning.
-- Every gap below was reproduced on migrations 001-058 before it was
-- closed.
--
--   1. An agent could write a message in a customer's name, sign one as a
--      colleague, and rewrite or delete what a customer said. The same
--      with reactions.
--
--   2. An admin could point the account at another WhatsApp number
--      without the check with Meta, and store an encrypted token or AI key
--      copied from another account, which the server would then use.
--
--   3. Any member, viewers included, could read the encrypted WhatsApp
--      token, AI keys, webhook secrets and API key hashes.
--
--   4. A viewer could upload, replace and delete the files of the inbox,
--      the flows and the quotes.
--
--   5. An admin could change when the account was created.
--
-- For 1 and 2 only the server writes now, so the RLS policies for those
-- writes no longer decide anything. They stay: giving the grants back is
-- all it takes to undo this file.
--
-- No row is changed. Run it as one transaction (the SQL editor and
-- `supabase db push` both do). Read-only checks for before and after are
-- in supabase/checks/059_role_permissions.sql.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. MESSAGES AND REACTIONS — written by the server
--
-- Deleting a contact or a chat still deletes its messages: a cascade runs
-- as the owner of the table, not as the user.
-- ============================================================
REVOKE INSERT, UPDATE, DELETE ON messages FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON message_reactions FROM anon, authenticated;

-- ============================================================
-- 2. WHATSAPP AND AI SETTINGS — written by the server, and read without
--    the secrets
--
-- Every column but the secret ones. A new column has to be granted here
-- too, or the settings screen can't read it.
-- ============================================================
REVOKE SELECT, INSERT, UPDATE, DELETE ON whatsapp_config FROM anon, authenticated;
GRANT SELECT (
  id, account_id, user_id, phone_number_id, waba_id, status,
  connected_at, registered_at, subscribed_apps_at, last_registration_error,
  created_at, updated_at
) ON whatsapp_config TO authenticated;

REVOKE SELECT, INSERT, UPDATE, DELETE ON ai_configs FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, provider, model, vision_model,
  reasoning_effort, vision_reasoning_effort, system_prompt, is_active,
  auto_reply_enabled, auto_reply_max_per_conversation, handoff_agent_id,
  created_at, updated_at
) ON ai_configs TO authenticated;

-- ============================================================
-- 3. WEBHOOKS AND API KEYS — the secret and the hash stay in the database
--
-- 057 already limited who writes them.
-- ============================================================
REVOKE SELECT ON webhook_endpoints FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, url, events, is_active, last_delivery_at,
  failure_count, created_at
) ON webhook_endpoints TO authenticated;

REVOKE SELECT ON api_keys FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, name, key_prefix, scopes, last_used_at,
  expires_at, revoked_at, created_at
) ON api_keys TO authenticated;

-- ============================================================
-- 4. FILES — viewers only look
--
-- Same folders as before (016, 020, 023, 041), plus the role. Reading
-- does not change. Replacing or deleting a quote file takes an admin, as
-- changing a quote template already does: the templates live there too.
-- ============================================================
DROP POLICY IF EXISTS "Members can upload chat media" ON storage.objects;
CREATE POLICY "Members can upload chat media"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'chat-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
        AND public.is_account_member(p.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS "Members can update chat media" ON storage.objects;
CREATE POLICY "Members can update chat media"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'chat-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
        AND public.is_account_member(p.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS "Members can delete chat media" ON storage.objects;
CREATE POLICY "Members can delete chat media"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'chat-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
        AND public.is_account_member(p.account_id, 'agent')
    )
  );

-- flow-media also accepts the user's own folder, the layout before 020.
DROP POLICY IF EXISTS "Members can upload flow media" ON storage.objects;
CREATE POLICY "Members can upload flow media"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'flow-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND (storage.foldername(name))[1]
            IN ('account-' || p.account_id::text, p.user_id::text)
        AND public.is_account_member(p.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS "Members can update flow media" ON storage.objects;
CREATE POLICY "Members can update flow media"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'flow-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND (storage.foldername(name))[1]
            IN ('account-' || p.account_id::text, p.user_id::text)
        AND public.is_account_member(p.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS "Members can delete flow media" ON storage.objects;
CREATE POLICY "Members can delete flow media"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'flow-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND (storage.foldername(name))[1]
            IN ('account-' || p.account_id::text, p.user_id::text)
        AND public.is_account_member(p.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS "Members can upload quote assets" ON storage.objects;
CREATE POLICY "Members can upload quote assets"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'quote-assets'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
        AND public.is_account_member(p.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS "Members can update quote assets" ON storage.objects;
CREATE POLICY "Members can update quote assets"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'quote-assets'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
        AND public.is_account_member(p.account_id, 'admin')
    )
  );

DROP POLICY IF EXISTS "Members can delete quote assets" ON storage.objects;
CREATE POLICY "Members can delete quote assets"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'quote-assets'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
        AND public.is_account_member(p.account_id, 'admin')
    )
  );

-- ============================================================
-- 5. ACCOUNTS — an admin edits the name and the currency
--
-- The two columns the app edits. enforce_account_owner_column (056) still
-- guards the owner, and set_updated_at needs no grant.
-- ============================================================
REVOKE UPDATE ON accounts FROM anon, authenticated;
GRANT UPDATE (name, default_currency) ON accounts TO authenticated;
