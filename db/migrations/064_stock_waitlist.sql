-- ============================================================
-- 064_stock_waitlist.sql — Restock notify subscriptions
--
-- When a customer asks to be notified about an out-of-stock
-- WooCommerce product, the AI auto-reply enrolls a row here.
-- A cron polls stock and notifies (template or in-window text).
--
-- Also adds optional restock template fields on woocommerce_configs.
-- Idempotent — safe to run multiple times.
-- ============================================================

CREATE TABLE IF NOT EXISTS stock_waitlist (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id       uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  conversation_id  uuid REFERENCES conversations(id) ON DELETE SET NULL,
  woo_product_id   bigint NOT NULL,
  product_name     text,
  permalink        text,
  status           text NOT NULL DEFAULT 'waiting'
                     CHECK (status IN ('waiting', 'notified', 'cancelled')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  notified_at      timestamptz
);

-- One open subscription per contact + product.
CREATE UNIQUE INDEX IF NOT EXISTS stock_waitlist_open_unique
  ON stock_waitlist (account_id, contact_id, woo_product_id)
  WHERE status = 'waiting';

CREATE INDEX IF NOT EXISTS stock_waitlist_waiting_idx
  ON stock_waitlist (account_id, status, woo_product_id)
  WHERE status = 'waiting';

ALTER TABLE stock_waitlist ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stock_waitlist_select ON stock_waitlist;
CREATE POLICY stock_waitlist_select ON stock_waitlist FOR SELECT
  USING (is_account_member(account_id));

DROP POLICY IF EXISTS stock_waitlist_insert ON stock_waitlist;
CREATE POLICY stock_waitlist_insert ON stock_waitlist FOR INSERT
  WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS stock_waitlist_update ON stock_waitlist;
CREATE POLICY stock_waitlist_update ON stock_waitlist FOR UPDATE
  USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS stock_waitlist_delete ON stock_waitlist;
CREATE POLICY stock_waitlist_delete ON stock_waitlist FOR DELETE
  USING (is_account_member(account_id, 'admin'));

CREATE OR REPLACE FUNCTION public.update_stock_waitlist_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS stock_waitlist_updated_at ON stock_waitlist;
CREATE TRIGGER stock_waitlist_updated_at
  BEFORE UPDATE ON stock_waitlist
  FOR EACH ROW
  EXECUTE FUNCTION public.update_stock_waitlist_updated_at();

ALTER TABLE woocommerce_configs
  ADD COLUMN IF NOT EXISTS restock_template_name text;

ALTER TABLE woocommerce_configs
  ADD COLUMN IF NOT EXISTS restock_template_language text NOT NULL DEFAULT 'en_US';
