CREATE TABLE IF NOT EXISTS wallpapers (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    title TEXT NOT NULL,
    photographer TEXT,
    attribution_url TEXT,
    preview_url TEXT NOT NULL,
    original_url TEXT NOT NULL,
    download_url TEXT,
    license_type TEXT NOT NULL,
    license_url TEXT,
    attribution_required INTEGER NOT NULL DEFAULT 1,
    width INTEGER, -- NULL when provider does not report real dimensions
    height INTEGER,
    orientation TEXT NOT NULL DEFAULT 'unknown',
    categories TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    moderation_status TEXT NOT NULL DEFAULT 'pending',
    quality_score REAL DEFAULT 0,
    metadata_json TEXT, -- dominantColor/photographerInfo/sourceUrl/classification/licence flags
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(provider, external_id)
);

CREATE INDEX IF NOT EXISTS idx_wallpapers_provider ON wallpapers(provider);
CREATE INDEX IF NOT EXISTS idx_wallpapers_status ON wallpapers(moderation_status);