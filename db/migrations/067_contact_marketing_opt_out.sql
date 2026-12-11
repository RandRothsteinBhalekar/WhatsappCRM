-- Promotional opt-out for WhatsApp contacts (STOP / unsubscribe).
-- Broadcasts skip contacts with marketing_opt_out_at set.

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS marketing_opt_out_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_contacts_marketing_opt_out
  ON contacts (account_id)
  WHERE marketing_opt_out_at IS NOT NULL;
