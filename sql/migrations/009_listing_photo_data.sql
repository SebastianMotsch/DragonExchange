-- Apply after 003_listing_photos.sql. Hosts like Render's free tier wipe the
-- uploads folder on every restart, so each photo's bytes are also kept here.
-- /uploads/<name> serves the file from disk when present, otherwise from this column.
BEGIN;
ALTER TABLE public.listing_photos ADD COLUMN IF NOT EXISTS data BYTEA;
COMMIT;
