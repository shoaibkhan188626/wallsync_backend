import test from "node:test";
import assert from "node:assert/strict";
import { mapArticItem } from "../src/modules/providers/artic/articAdapter.js";
import { mapInaturalistItem } from "../src/modules/providers/inaturalist/inaturalistAdapter.js";
import {
  mapSmithsonianItem,
  smithsonianAdapter,
} from "../src/modules/providers/smithsonian/smithsonianAdapter.js";
import {
  getActiveAdapters,
  getProviderAdapter,
} from "../src/modules/providers/providerRegistry.js";

// Fixtures mirror the live payloads verified 2026-12-14.

const ARTIC_ITEM = {
  id: 11,
  title: "Self-Portrait",
  image_id: "7b7a6f39-1cd8-ea2f-9811-18b0e23edac0",
  artist_title: "Walter Shirlaw",
  is_public_domain: true,
  thumbnail: { width: 6125, height: 8002, alt_text: "Oil on canvas." },
  subject_titles: ["portraits"],
  classification_titles: ["painting"],
};

test("artic: public-domain work maps to proxied preview/original with CC0", () => {
  const wallpaper = mapArticItem(ARTIC_ITEM);
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.previewUrl,
    "https://wallsync-api.shoaibkhan.workers.dev/img/artic/7b7a6f39-1cd8-ea2f-9811-18b0e23edac0/843.jpg",
  );
  assert.equal(
    wallpaper.source.originalUrl,
    "https://wallsync-api.shoaibkhan.workers.dev/img/artic/7b7a6f39-1cd8-ea2f-9811-18b0e23edac0/1686.jpg",
  );
  assert.equal(wallpaper.license.type, "CC0 1.0 Public Domain");
  assert.equal(wallpaper.metadata.width, 6125);
  assert.equal(wallpaper.metadata.height, 8002);
});

test("artic: non-public-domain or imageless works are rejected", () => {
  assert.equal(mapArticItem({ ...ARTIC_ITEM, is_public_domain: false }), null);
  assert.equal(mapArticItem({ ...ARTIC_ITEM, image_id: null }), null);
  // Landscape art fails the portrait gate on real dimensions.
  assert.equal(
    mapArticItem({
      ...ARTIC_ITEM,
      thumbnail: { width: 8002, height: 6125 },
    }),
    null,
  );
});

const INAT_OBSERVATION = {
  id: 202565126,
  uri: "https://www.inaturalist.org/observations/202565126",
  species_guess: "Frosted Phoenix",
  taxon: {
    name: "Titanomis sisyrota",
    preferred_common_name: "Frosted Phoenix",
    iconic_taxon_name: "Insecta",
  },
  user: { login: "pav_johnsson", name: "Pav Johnsson" },
  photos: [
    {
      id: 357771622,
      license_code: "cc-by",
      url: "https://inaturalist-open-data.s3.amazonaws.com/photos/357771622/square.jpeg",
      original_dimensions: { width: 1200, height: 1600 },
      attribution: "(c) Pav Johnsson, some rights reserved (CC BY)",
    },
  ],
};

test("inaturalist: cc-by photo maps to medium/original with CC BY 4.0", () => {
  const wallpaper = mapInaturalistItem(INAT_OBSERVATION);
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.previewUrl,
    "https://inaturalist-open-data.s3.amazonaws.com/photos/357771622/medium.jpeg",
  );
  assert.equal(
    wallpaper.source.originalUrl,
    "https://inaturalist-open-data.s3.amazonaws.com/photos/357771622/original.jpeg",
  );
  assert.equal(wallpaper.license.type, "CC BY 4.0");
  assert.equal(wallpaper.metadata.title, "Frosted Phoenix");
  assert.ok(wallpaper.metadata.categories.includes("wildlife"));
});

test("inaturalist: NC/ND/missing photo licences are rejected fail-closed", () => {
  for (const license_code of ["cc-by-nc", "cc-by-nd", "cc-by-nc-sa", null]) {
    const observation = {
      ...INAT_OBSERVATION,
      photos: [{ ...INAT_OBSERVATION.photos[0], license_code }],
    };
    assert.equal(mapInaturalistItem(observation), null, String(license_code));
  }
});

test("inaturalist: picks the licensed photo when the first is NC", () => {
  const observation = {
    ...INAT_OBSERVATION,
    photos: [
      { ...INAT_OBSERVATION.photos[0], id: 1, license_code: "cc-by-nc" },
      { ...INAT_OBSERVATION.photos[0], id: 2, license_code: "cc0" },
    ],
  };
  const wallpaper = mapInaturalistItem(observation);
  assert.ok(wallpaper);
  assert.equal(wallpaper.license.type, "CC0 1.0 Public Domain");
});

const SMITHSONIAN_ROW = {
  id: "ld1-1643408198388-1643408228278-0",
  title: "Eriochloa contracta Hitchc.",
  unitCode: "NMNHBOTANY",
  content: {
    freetext: {
      name: [{ label: "Artist", content: "Jane Botanist" }],
    },
    indexedStructured: {
      topic: ["Botany", "Plants"],
      object_type: ["Specimens"],
    },
    descriptiveNonRepeating: {
      guid: "http://n2t.net/ark:/65665/3dc7d61f6-55bd-42fd-a931-4f6e69414917",
      title: { label: "title", content: "Eriochloa contracta Hitchc." },
      record_ID: "nmnhbotany_16062443",
      data_source: "NMNH - Botany Dept.",
      record_link:
        "http://n2t.net/ark:/65665/3dc7d61f6-55bd-42fd-a931-4f6e69414917",
      metadata_usage: { access: "CC0" },
      online_media: {
        media: [
          {
            id: "media:NMNH-04289098",
            type: "Images",
            usage: { access: "CC0" },
            width: 6896,
            height: 8960,
            content:
              "https://ids.si.edu/ids/deliveryService/id/ark:/65665/m31d4da985f0564840abbf2e5ee2f1efc2",
            thumbnail:
              "https://ids.si.edu/ids/deliveryService/id/ark:/65665/m31d4da985f0564840abbf2e5ee2f1efc2/90",
          },
        ],
      },
    },
  },
};

test("smithsonian: CC0 media maps with 1280px preview derivative", () => {
  const wallpaper = mapSmithsonianItem(SMITHSONIAN_ROW);
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.previewUrl,
    "https://ids.si.edu/ids/deliveryService/id/ark:/65665/m31d4da985f0564840abbf2e5ee2f1efc2/1280",
  );
  assert.equal(
    wallpaper.source.originalUrl,
    "https://ids.si.edu/ids/deliveryService/id/ark:/65665/m31d4da985f0564840abbf2e5ee2f1efc2",
  );
  assert.equal(wallpaper.license.type, "CC0 1.0 Public Domain");
  assert.equal(wallpaper.source.photographer, "Jane Botanist");
});

test("smithsonian: non-CC0 media and missing media are rejected", () => {
  const restricted = structuredClone(SMITHSONIAN_ROW);
  restricted.content.descriptiveNonRepeating.online_media.media[0].usage.access =
    "Usage conditions apply";
  assert.equal(mapSmithsonianItem(restricted), null);

  const noMedia = structuredClone(SMITHSONIAN_ROW);
  delete noMedia.content.descriptiveNonRepeating.online_media;
  assert.equal(mapSmithsonianItem(noMedia), null);
});

test("smithsonian: env-gated without SMITHSONIAN_API_KEY", async () => {
  assert.equal(smithsonianAdapter.isConfigured({}), false);
  assert.equal(
    smithsonianAdapter.isConfigured({ SMITHSONIAN_API_KEY: "k" }),
    true,
  );
  assert.deepEqual(
    await smithsonianAdapter.search({ query: "portrait", env: {} }),
    [],
  );
  const activeWithoutKey = getActiveAdapters({}).map((a) => a.name);
  assert.ok(!activeWithoutKey.includes("smithsonian"));
  assert.ok(activeWithoutKey.includes("artic"));
  assert.ok(activeWithoutKey.includes("inaturalist"));
  const activeWithKey = getActiveAdapters({
    SMITHSONIAN_API_KEY: "k",
  }).map((a) => a.name);
  assert.ok(activeWithKey.includes("smithsonian"));
  assert.equal(getProviderAdapter("smithsonian"), smithsonianAdapter);
});
