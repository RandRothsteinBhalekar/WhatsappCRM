-- Raise the per-conversation auto-reply cap from 20 to 200.
-- The settings field, the save API, and this CHECK must stay in
-- lockstep with AUTO_REPLY_MAX_PER_CONVERSATION_LIMIT.
--
-- Idempotent — safe to run more than once.

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'ai_configs'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%auto_reply_max_per_conversation%'
  LOOP
    EXECUTE format('ALTER TABLE public.ai_configs DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_auto_reply_max_per_conversation_check
  CHECK (auto_reply_max_per_conversation BETWEEN 1 AND 200);
