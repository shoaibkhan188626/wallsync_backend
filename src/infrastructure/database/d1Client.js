export async function upsertWallpapers(env, wallpapers = []) {
  if (!env?.DB || wallpapers.length === 0) {
    return;
  }

  const statement = env.DB.prepare(
    `INSERT INTO wallpapers(
        id, provider, external_id, title, photographer, attribution_url,
        preview_url, original_url, download_url, license_type, license_url,
        attribution_required, width, height, orientation, categories, tags,
        moderation_status, quality_score, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, external_id) DO UPDATE SET
         title = excluded.title,
         photographer = excluded.photographer,
         attribution_url = excluded.attribution_url,
         preview_url = excluded.preview_url,
         original_url = excluded.original_url,
         download_url = excluded.download_url,
         license_type = excluded.license_type,
         license_url = excluded.license_url,
         attribution_required = excluded.attribution_required,
         width = excluded.width,
         height = excluded.height,
         orientation = excluded.orientation,
         categories = excluded.categories,
         tags = excluded.tags,
         moderation_status = CASE
           WHEN wallpapers.moderation_status IN ('approved', 'rejected', 'flagged')
             AND wallpapers.moderation_status != 'pending'
           THEN wallpapers.moderation_status
           ELSE excluded.moderation_status END,
         quality_score = CASE
           WHEN wallpapers.moderation_status IN ('rejected', 'flagged')
           THEN wallpapers.quality_score
           ELSE excluded.quality_score END,
         metadata_json = excluded.metadata_json
        `,
  );

  const batch = wallpapers.map((item) =>
    statement.bind(
      item.id,
      item.source.provider,
      item.source.externalId,
      item.metadata.title,
      item.source.photographer || null,
      item.source.attributionUrl || null,
      item.source.previewUrl,
      item.source.originalUrl,
      item.source.downloadUrl || item.source.originalUrl,
      item.license.type,
      item.license.url || null,
      item.license.attributionRequired ? 1 : 0,
      item.metadata.width ?? null,
      item.metadata.height ?? null,
      item.metadata.orientation || "unknown",
      JSON.stringify(item.metadata.categories || []),
      JSON.stringify(item.metadata.tags || []),
      item.moderation.status,
      item.moderation.qualityScore ?? 0,
      JSON.stringify({
        dominantColor: item.metadata?.dominantColor ?? null,
        photographerInfo: item.source?.photographerInfo ?? null,
        sourceUrl: item.source?.sourceUrl ?? null,
        contentClassification: item.moderation?.contentClassification ?? [],
        licenseCommercialUse: item.license?.commercialUse ?? null,
        licenseRedistributionAllowed:
          item.license?.redistributionAllowed ?? null,
        licenseVerifiedAt: item.license?.verifiedAt ?? null,
      }),
    ),
  );

  try {
    await env.DB.batch(batch);
  } catch (error) {
    // Do not swallow: log and rethrow so waitUntil surfaces the failure.
    console.error("[d1Client] Batch upsert failed:", error);
    throw error;
  }
}

/**
 * Read one catalogued wallpaper by provider + external id (the
 * details endpoint). Returns the wallpaper contract shape, or
 * null when D1 is unbound or the row does not exist. Extra
 * fields (photographerInfo, dominantColor, verifiedAt, sourceUrl,
 * contentClassification, licence flags) round-trip via
 * metadata_json; legacy rows without it get honest nulls.
 */
export async function getWallpaperByExternalId(env, provider, externalId) {
  if (!env?.DB) return null;
  const row = await env.DB.prepare(
    "SELECT * FROM wallpapers WHERE provider = ? AND external_id = ? AND moderation_status = 'approved'",
  )
    .bind(provider, externalId)
    .first();
  if (!row) return null;
  const parseList = (value) => {
    try {
      const parsed = JSON.parse(value || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  let extra = {};
  try { extra = JSON.parse(row.metadata_json || "{}"); } catch { extra = {}; }
  return {
    id: row.id,
    source: {
      provider: row.provider,
      externalId: row.external_id,
      previewUrl: row.preview_url,
      originalUrl: row.original_url,
      downloadUrl: row.download_url || row.original_url,
      photographer: row.photographer || null,
      photographerInfo: extra.photographerInfo || {
        id: null,
        name: row.photographer || null,
        profileUrl: null,
        avatarUrl: null,
        support: "unsupported",
      },
      attributionUrl: row.attribution_url || null,
      sourceUrl: extra.sourceUrl || row.attribution_url || null,
    },
    license: {
      type: row.license_type,
      url: row.license_url || null,
      attributionRequired: Boolean(row.attribution_required),
      verifiedAt: extra.licenseVerifiedAt ?? null,
      commercialUse: extra.licenseCommercialUse ?? null,
      redistributionAllowed: extra.licenseRedistributionAllowed ?? null,
    },
    metadata: {
      title: row.title,
      categories: parseList(row.categories),
      tags: parseList(row.tags),
      width: row.width ?? null,
      height: row.height ?? null,
      orientation: row.orientation || "unknown",
      dominantColor: extra.dominantColor ?? null,
    },
    moderation: {
      status: row.moderation_status,
      qualityScore: row.quality_score ?? 0,
      contentClassification: extra.contentClassification ?? [],
    },
  };
}
