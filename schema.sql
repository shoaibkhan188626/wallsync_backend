CREATE TABLE IF NOT EXISTS(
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
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    orientation TEXT NOT NULL DEFAULT 'portrait',
    categories TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    moderation_status TEXT NOT NULL DEFAULT 'approved',
    quality_score REAL DEFAULT 0.9,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(provider, external_id)
);

CREATE INDEX IF NOT EXISTS idx_wallpapers_provider ON wallpapers(provider);
CREATE INDEX OF NOT EXISTS idx_wallpapers_status ON wallpapers(moderation_status);