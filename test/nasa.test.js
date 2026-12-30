import test from "node:test";
import assert from "node:assert/strict";
import { mapNasaItem } from "../src/modules/providers/nasa/nasaAdapter.js";
import { thumbnailUrlFor } from "../src/modules/color/dominantColor.js";

// Fixtures mirror the live images-api.nasa.gov search payload
// verified 2026-12-15 (9712113, PIA12865): every rendition is in
// `links` — canonical ~orig, alternates ~large/~medium/~small,
// preview ~thumb.
const link = (rel, href) => ({ rel, render: "image", href });
const base = "https://images-assets.nasa.gov/image/9712113/9712113";
const FULL_LINKS = [
  link("alternate", `${base}~medium.jpg`),
  link("alternate", `${base}~small.jpg`),
  link("preview", `${base}~thumb.jpg`),
  link("alternate", `${base}~large.jpg`),
  link("canonical", `${base}~orig.jpg`),
];
const nasaItem = (links) => ({
  data: [
    {
      nasa_id: "9712113",
      title: "Nebula",
      center: "GSFC",
      keywords: ["nebula", "galaxy"],
    },
  ],
  links,
});

test("nasa: canonical is the original, small is the grid preview", () => {
  const wallpaper = mapNasaItem(nasaItem(FULL_LINKS));
  assert.ok(wallpaper);
  assert.equal(wallpaper.source.originalUrl, `${base}~orig.jpg`);
  assert.equal(wallpaper.source.downloadUrl, `${base}~orig.jpg`);
  assert.equal(wallpaper.source.previewUrl, `${base}~small.jpg`);
  // Dimensions are not in the payload and are never fabricated.
  assert.equal(wallpaper.metadata.width, null);
  assert.equal(wallpaper.metadata.height, null);
});

test("nasa: no canonical falls back to largest alternate by suffix", () => {
  const withoutCanonical = FULL_LINKS.filter((l) => l.rel !== "canonical");
  const wallpaper = mapNasaItem(nasaItem(withoutCanonical));
  assert.equal(wallpaper.source.originalUrl, `${base}~large.jpg`);
  assert.equal(wallpaper.source.previewUrl, `${base}~small.jpg`);

  const smallOnly = [
    link("alternate", `${base}~small.jpg`),
    link("preview", `${base}~thumb.jpg`),
  ];
  const small = mapNasaItem(nasaItem(smallOnly));
  assert.equal(small.source.originalUrl, `${base}~small.jpg`);
  assert.equal(small.source.previewUrl, `${base}~small.jpg`);

  const thumbOnly = [link("preview", `${base}~thumb.jpg`)];
  const thumb = mapNasaItem(nasaItem(thumbOnly));
  assert.equal(thumb.source.originalUrl, `${base}~thumb.jpg`);
  assert.equal(thumb.source.previewUrl, `${base}~thumb.jpg`);
});

test("nasa: https and displayable-image enforcement", () => {
  // A canonical TIFF the app cannot apply is skipped for the
  // largest JPEG rendition.
  const tifCanonical = [
    link("canonical", `${base}~orig.tif`),
    link("alternate", `${base}~large.jpg`),
    link("preview", `${base}~thumb.jpg`),
  ];
  assert.equal(
    mapNasaItem(nasaItem(tifCanonical)).source.originalUrl,
    `${base}~large.jpg`,
  );

  // http links are never served; an https alternate wins over an
  // http canonical.
  const httpCanonical = [
    link("canonical", "http://images-assets.nasa.gov/image/9712113/9712113~orig.jpg"),
    link("alternate", `${base}~large.jpg`),
  ];
  assert.equal(
    mapNasaItem(nasaItem(httpCanonical)).source.originalUrl,
    `${base}~large.jpg`,
  );
  assert.equal(
    mapNasaItem(
      nasaItem([link("preview", "http://images-assets.nasa.gov/x~thumb.jpg")]),
    ),
    null,
  );

  // Non-image links (captions etc.) are ignored.
  const withCaption = [
    { rel: "captions", href: `${base}~orig.srt` },
    ...FULL_LINKS,
  ];
  assert.equal(
    mapNasaItem(nasaItem(withCaption)).source.originalUrl,
    `${base}~orig.jpg`,
  );
  assert.equal(mapNasaItem(nasaItem([])), null);
  assert.equal(mapNasaItem({ data: [{}], links: FULL_LINKS }), null);
});

test("nasa: colour extraction derives the thumb rendition", () => {
  // Preview is ~medium for sharpness; extraction only needs the
  // mean colour, so it fetches the small ~thumb of the same asset.
  assert.equal(
    thumbnailUrlFor({ source: { previewUrl: `${base}~medium.jpg` } }),
    `${base}~thumb.jpg`,
  );
  assert.equal(
    thumbnailUrlFor({ source: { previewUrl: `${base}~thumb.jpg` } }),
    `${base}~thumb.jpg`,
  );
});
