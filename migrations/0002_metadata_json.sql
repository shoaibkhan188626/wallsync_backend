-- Existing D1 databases: run once before deploying code that
-- writes metadata_json.
ALTER TABLE wallpapers ADD COLUMN metadata_json TEXT;
