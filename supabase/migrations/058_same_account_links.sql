-- ============================================================
-- 058_same_account_links.sql — a row only links to rows of its account
--
-- RLS checks the account a row says it belongs to, not the account of
-- the rows it points at. Whoever knew the id of another company's contact
-- could link it from their own account, and the server, which reads past
-- RLS, handed back its name and phone. A deal placed on another company's
-- stage could not be seen there, and that stage could not be deleted.
-- Reproduced on migrations 001-056 before it was closed.
--
--   1. Where the row has an account_id, the foreign key carries it. The
--      constraint names do not change: the API resolves embeds by them.
--   2. Where it has none, or the link goes through a parent, a trigger
--      compares the two sides and refuses.
--   3. Chats and deals are assigned only to members.
--
-- No row is changed. If one already crosses accounts, section 1 fails
-- and everything rolls back; the checks file finds it. The app needs no
-- new code.
--
-- Run it as one transaction (the SQL editor and `supabase db push` both
-- do). Read-only checks for before and after are in
-- supabase/checks/058_same_account_links.sql.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

-- The ALTER TABLEs below lock tables the WhatsApp webhook writes to. Give
-- up after 5 s and roll back rather than queue live traffic; then just
-- run it again.
SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. FOREIGN KEYS that carry the account
--
-- SET NULL names its column: account_id is NOT NULL and has to stay.
-- ============================================================
CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_id_account
  ON contacts(id, account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_id_account
  ON conversations(id, account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quote_project_types_id_account
  ON quote_project_types(id, account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quote_templates_id_account
  ON quote_templates(id, account_id);

ALTER TABLE conversations
  DROP CONSTRAINT IF EXISTS conversations_contact_id_fkey,
  ADD CONSTRAINT conversations_contact_id_fkey
    FOREIGN KEY (contact_id, account_id)
    REFERENCES contacts(id, account_id) ON DELETE CASCADE;

ALTER TABLE contact_notes
  DROP CONSTRAINT IF EXISTS contact_notes_contact_id_fkey,
  ADD CONSTRAINT contact_notes_contact_id_fkey
    FOREIGN KEY (contact_id, account_id)
    REFERENCES contacts(id, account_id) ON DELETE CASCADE;

ALTER TABLE deals
  DROP CONSTRAINT IF EXISTS deals_contact_id_fkey,
  ADD CONSTRAINT deals_contact_id_fkey
    FOREIGN KEY (contact_id, account_id)
    REFERENCES contacts(id, account_id) ON DELETE SET NULL (contact_id),
  DROP CONSTRAINT IF EXISTS deals_conversation_id_fkey,
  ADD CONSTRAINT deals_conversation_id_fkey
    FOREIGN KEY (conversation_id, account_id)
    REFERENCES conversations(id, account_id) ON DELETE SET NULL (conversation_id);

ALTER TABLE quotes
  DROP CONSTRAINT IF EXISTS quotes_contact_id_fkey,
  ADD CONSTRAINT quotes_contact_id_fkey
    FOREIGN KEY (contact_id, account_id)
    REFERENCES contacts(id, account_id) ON DELETE SET NULL (contact_id),
  DROP CONSTRAINT IF EXISTS quotes_project_type_id_fkey,
  ADD CONSTRAINT quotes_project_type_id_fkey
    FOREIGN KEY (project_type_id, account_id)
    REFERENCES quote_project_types(id, account_id) ON DELETE SET NULL (project_type_id),
  DROP CONSTRAINT IF EXISTS quotes_template_id_fkey,
  ADD CONSTRAINT quotes_template_id_fkey
    FOREIGN KEY (template_id, account_id)
    REFERENCES quote_templates(id, account_id) ON DELETE SET NULL (template_id);

-- ============================================================
-- 2. LINKS THROUGH A PARENT
--
-- SECURITY INVOKER is enough: rows of another account are hidden from a
-- signed-in user, so the lookup finds nothing and refuses; the service
-- role sees both sides and compares them. The error is the same whether
-- the other row exists or not.
-- ============================================================
CREATE OR REPLACE FUNCTION public.require_same_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_same BOOLEAN;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'contact_tags' THEN
      v_same := EXISTS (
        SELECT 1 FROM contacts c JOIN tags t ON t.account_id = c.account_id
        WHERE c.id = NEW.contact_id AND t.id = NEW.tag_id);
    WHEN 'contact_custom_values' THEN
      v_same := EXISTS (
        SELECT 1 FROM contacts c JOIN custom_fields f ON f.account_id = c.account_id
        WHERE c.id = NEW.contact_id AND f.id = NEW.custom_field_id);
    WHEN 'broadcast_recipients' THEN
      v_same := EXISTS (
        SELECT 1 FROM contacts c JOIN broadcasts b ON b.account_id = c.account_id
        WHERE c.id = NEW.contact_id AND b.id = NEW.broadcast_id);
    WHEN 'messages' THEN
      v_same := EXISTS (
        SELECT 1 FROM messages m
        WHERE m.id = NEW.reply_to_message_id
          AND m.conversation_id = NEW.conversation_id);
    WHEN 'deals' THEN
      v_same := EXISTS (
        SELECT 1 FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id
        WHERE s.id = NEW.stage_id
          AND p.id = NEW.pipeline_id
          AND p.account_id = NEW.account_id);
  END CASE;

  IF NOT v_same THEN
    RAISE EXCEPTION 'This % row points at a row it cannot be linked to', TG_TABLE_NAME
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.require_same_account() OWNER TO postgres;

DROP TRIGGER IF EXISTS require_same_account ON public.contact_tags;
CREATE TRIGGER require_same_account
  BEFORE INSERT OR UPDATE ON public.contact_tags
  FOR EACH ROW EXECUTE FUNCTION public.require_same_account();

DROP TRIGGER IF EXISTS require_same_account ON public.contact_custom_values;
CREATE TRIGGER require_same_account
  BEFORE INSERT OR UPDATE OF contact_id, custom_field_id
  ON public.contact_custom_values
  FOR EACH ROW EXECUTE FUNCTION public.require_same_account();

-- The WHEN lets the foreign key clear the link when the contact, or the
-- message replied to, is deleted.
DROP TRIGGER IF EXISTS require_same_account ON public.broadcast_recipients;
CREATE TRIGGER require_same_account
  BEFORE INSERT OR UPDATE OF contact_id, broadcast_id
  ON public.broadcast_recipients
  FOR EACH ROW
  WHEN (NEW.contact_id IS NOT NULL)
  EXECUTE FUNCTION public.require_same_account();

-- Not on conversation_id: merge_duplicate_conversations (036) moves the
-- messages of a chat one by one, and a reply can move before its parent.
DROP TRIGGER IF EXISTS require_same_account ON public.messages;
CREATE TRIGGER require_same_account
  BEFORE INSERT OR UPDATE OF reply_to_message_id ON public.messages
  FOR EACH ROW
  WHEN (NEW.reply_to_message_id IS NOT NULL)
  EXECUTE FUNCTION public.require_same_account();

DROP TRIGGER IF EXISTS require_same_account ON public.deals;
CREATE TRIGGER require_same_account
  BEFORE INSERT OR UPDATE OF account_id, pipeline_id, stage_id ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.require_same_account();

-- ============================================================
-- 3. ASSIGNEES are members
--
-- Assigning notifies the person, with the customer's name. An outsider is
-- not an error here: the bot pauses itself and hands the chat over in a
-- single UPDATE, and an automation can still name someone who left. The
-- rest of the write goes through and whoever had the row keeps it.
-- ============================================================
CREATE OR REPLACE FUNCTION public.keep_assignee_in_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_TABLE_NAME = 'conversations' THEN
    IF NOT EXISTS (
      SELECT 1 FROM profiles
      WHERE user_id = NEW.assigned_agent_id AND account_id = NEW.account_id
    ) THEN
      NEW.assigned_agent_id :=
        CASE WHEN TG_OP = 'UPDATE' THEN OLD.assigned_agent_id END;
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM profiles
    WHERE id = NEW.assigned_to AND account_id = NEW.account_id
  ) THEN
    NEW.assigned_to := CASE WHEN TG_OP = 'UPDATE' THEN OLD.assigned_to END;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.keep_assignee_in_account() OWNER TO postgres;

DROP TRIGGER IF EXISTS keep_assignee_in_account ON public.conversations;
CREATE TRIGGER keep_assignee_in_account
  BEFORE INSERT OR UPDATE OF assigned_agent_id ON public.conversations
  FOR EACH ROW
  WHEN (NEW.assigned_agent_id IS NOT NULL)
  EXECUTE FUNCTION public.keep_assignee_in_account();

DROP TRIGGER IF EXISTS keep_assignee_in_account ON public.deals;
CREATE TRIGGER keep_assignee_in_account
  BEFORE INSERT OR UPDATE OF assigned_to ON public.deals
  FOR EACH ROW
  WHEN (NEW.assigned_to IS NOT NULL)
  EXECUTE FUNCTION public.keep_assignee_in_account();
