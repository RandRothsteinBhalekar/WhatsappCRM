-- ============================================================
-- 065_chat_retention.sql — clear chats without deleting contacts
--
-- 1. deals.conversation_id previously had no ON DELETE rule, so
--    deleting a conversation that a deal pointed at would fail.
--    A deal is a pipeline record for the contact; it must survive a
--    chat purge, so the link is cleared instead.
-- 2. accounts.chat_retention_days: how long an idle chat is kept
--    before the retention cron purges it. Contacts are never purged.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

ALTER TABLE deals
  DROP CONSTRAINT IF EXISTS deals_conversation_id_fkey;
ALTER TABLE deals
  ADD CONSTRAINT deals_conversation_id_fkey
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL;

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS chat_retention_days INTEGER NOT NULL DEFAULT 90;

ALTER TABLE accounts
  DROP CONSTRAINT IF EXISTS accounts_chat_retention_days_range;
ALTER TABLE accounts
  ADD CONSTRAINT accounts_chat_retention_days_range
  CHECK (chat_retention_days BETWEEN 7 AND 3650);
