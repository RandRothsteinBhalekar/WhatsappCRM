-- ============================================================
-- 066_catalogue_image_vectors.sql — visual index for photo matching
--
-- One row per catalogue image crop: a local image-model embedding and
-- the average ground colour (CIE Lab) of that crop. The server builds
-- the index in the background and reads it to match customer photos
-- to products. Only the server reads this table, so RLS is on with no
-- client policies.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

CREATE TABLE IF NOT EXISTS catalogue_image_vectors (
  store_url   TEXT NOT NULL,
  image_url   TEXT NOT NULL,
  model       TEXT NOT NULL,
  crop        TEXT NOT NULL,
  embedding   REAL[] NOT NULL,
  color_lab   REAL[] NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_url, image_url, model, crop)
);

CREATE INDEX IF NOT EXISTS idx_catalogue_image_vectors_store_model
  ON catalogue_image_vectors (store_url, model);

ALTER TABLE catalogue_image_vectors ENABLE ROW LEVEL SECURITY;
