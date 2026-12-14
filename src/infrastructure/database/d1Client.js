export async function upsertWallpapers(env, wallpapers = []) {
  if (!env?.DB || wallpapers.length === 0) {
    return;
  }

  const statement = env.DB.prepare(
    `INSERT INTO wallpapers(
        id, provider, external_id, title, photographer, attribution_url,
        preview_url, original_url, download_url, license_type, license_url,
        attribution_required, width, height, orientation, categories, tags,
        moderation_status, quality_score
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
         moderation_status = excluded.moderation_status,
         quality_score = excluded.quality_score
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
