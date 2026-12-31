import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { normalizeUnsplashPhoto } from "../src/modules/providers/unsplash/unsplashAdapter.js";
import { mapInaturalistItem } from "../src/modules/providers/inaturalist/inaturalistAdapter.js";
import { mapArticItem } from "../src/modules/providers/artic/articAdapter.js";
import { mapOpenverseItem } from "../src/modules/providers/openverse/openverseAdapter.js";
import { mapNasaItem } from "../src/modules/providers/nasa/nasaAdapter.js";
import { mapWikimediaPage } from "../src/modules/providers/wikimedia/wikimediaAdapter.js";
import { mapSmithsonianItem } from "../src/modules/providers/smithsonian/smithsonianAdapter.js";
import { getPhotographerWallpapers } from "../src/modules/providers/providerRegistry.js";

// Photographer identity (source.photographerInfo) + works endpoint.
// Fixtures mirror live payloads checked 2026-12-15 for the keyless
// providers; Unsplash/Smithsonian are fixture-only (no keys here).

const UNSPLASH_PHOTO = {
  id: "abc123",
  width: 1200,
  height: 1800,
  description: "Mountain lake",
  color: "#224466",
  urls: {
    raw: "https://images.unsplash.com/photo-1?ixid=xyz",
    regular: "https://images.unsplash.com/photo-1?w=1080",
    full: "https://images.unsplash.com/photo-1?w=2000",
  },
  links: { download_location: "https://api.unsplash.com/photos/abc123/download" },
  user: {
    username: "janedoe",
    name: "Jane Doe",
    links: { html: "https://unsplash.com/@janedoe" },
    profile_image: { medium: "https://images.unsplash.com/profile-jane" },
  },
  tags: [{ title: "nature" }],
};

const INAT_OBSERVATION = {
  id: 101,
  uri: "https://www.inaturalist.org/observations/101",
  species_guess: "Owl",
  taxon: { name: "Strix aluco", preferred_common_name: "Tawny Owl" },
  user: {
    id: 5041202,
    login: "pav_johnsson",
    name: "Pav Johnsson",
    icon_url: "https://static.inaturalist.org/icons/5041202/medium.jpg",
  },
  photos: [
    {
      id: 1,
      license_code: "cc-by",
      url: "https://inaturalist-open-data.s3.amazonaws.com/photos/1/square.jpeg",
      original_dimensions: { width: 1200, height: 1600 },
    },
  ],
};

const ARTIC_ITEM = {
  id: 28560,
  title: "The Bedroom",
  image_id: "img-1",
  artist_id: 40610,
  artist_title: "Vincent van Gogh",
  is_public_domain: true,
  thumbnail: { width: 2000, height: 2600 },
  subject_titles: [],
  classification_titles: ["painting"],
};

const OPENVERSE_ITEM = {
  id: "ov-1",
  title: "Architecture",
  creator: "Mojmir Churavy",
  creator_url: "https://commons.wikimedia.org/wiki/User:Mojmir_Churavy",
  url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Arch.jpg",
  thumbnail: "https://api.openverse.org/v1/images/ov-1/thumb/",
  foreign_landing_url: "https://commons.wikimedia.org/wiki/File:Arch.jpg",
  license: "cc0",
  license_version: "1.0",
  width: 2000,
  height: 2600,
  tags: [{ name: "architecture" }],
};

function nasaItem({ photographer, center } = {}) {
  return {
    data: [
      {
        nasa_id: "PIA1",
        title: "Nebula",
        ...(photographer ? { photographer } : {}),
        ...(center ? { center } : {}),
        keywords: ["nebula"],
      },
    ],
    links: [
      {
        rel: "canonical",
        render: "image",
        href: "https://images-assets.nasa.gov/image/PIA1/PIA1~orig.jpg",
      },
      {
        rel: "alternate",
        render: "image",
        href: "https://images-assets.nasa.gov/image/PIA1/PIA1~medium.jpg",
      },
    ],
  };
}

function wikimediaPage({ artist, license = "CC BY-SA 4.0", width = 2000, height = 2600 } = {}) {
  return {
    pageid: 42,
    title: "File:Mountain.jpg",
    imageinfo: [
      {
        url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Mountain.jpg",
        thumburl:
          "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Mountain.jpg/960px-Mountain.jpg",
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Mountain.jpg",
        width,
        height,
        extmetadata: {
          Artist: { value: artist },
          LicenseShortName: { value: license },
          ObjectName: { value: "Mountain" },
          Categories: { value: "Mountains" },
        },
      },
    ],
  };
}

function smithsonianRow({ artist, dataSource, access = "CC0" } = {}) {
  return {
    id: "row-1",
    title: "Specimen",
    content: {
      freetext: {
        name: artist ? [{ label: "Artist", content: artist }] : [],
      },
      indexedStructured: { topic: ["Botany"], object_type: ["Specimens"] },
      descriptiveNonRepeating: {
        record_ID: "nmnh_1",
        ...(dataSource ? { data_source: dataSource } : {}),
        record_link: "https://www.si.edu/object/1",
        online_media: {
          media: [
            {
              type: "Images",
              usage: { access },
              width: 2000,
              height: 2600,
              content: "https://ids.si.edu/ids/deliveryService/id/abc",
              thumbnail: "https://ids.si.edu/ids/deliveryService/id/abc/90",
            },
          ],
        },
      },
    },
  };
}

test("identity: unsplash username is api identity with payload avatar/profile", () => {
  const wallpaper = normalizeUnsplashPhoto(UNSPLASH_PHOTO);
  assert.equal(wallpaper.source.photographer, "Jane Doe");
  assert.deepEqual(wallpaper.source.photographerInfo, {
    id: "janedoe",
    name: "Jane Doe",
    profileUrl:
      "https://unsplash.com/@janedoe?utm_source=wallsync&utm_medium=referral",
    avatarUrl: "https://images.unsplash.com/profile-jane",
    support: "api",
  });
  // Reserved behaviour untouched.
  assert.equal(
    wallpaper.source.downloadUrl,
    "https://api.unsplash.com/photos/abc123/download",
  );

  const nameOnly = normalizeUnsplashPhoto({
    ...UNSPLASH_PHOTO,
    user: { name: "Jane Doe" },
  });
  assert.deepEqual(nameOnly.source.photographerInfo, {
    id: "Jane Doe",
    name: "Jane Doe",
    profileUrl: null,
    avatarUrl: null,
    support: "search",
  });

  const anonymous = normalizeUnsplashPhoto({ ...UNSPLASH_PHOTO, user: {} });
  assert.deepEqual(anonymous.source.photographerInfo, {
    id: null,
    name: null,
    profileUrl: null,
    avatarUrl: null,
    support: "unsupported",
  });
});

test("identity: inaturalist user id/login is api identity with payload avatar", () => {
  const wallpaper = mapInaturalistItem(INAT_OBSERVATION);
  assert.deepEqual(wallpaper.source.photographerInfo, {
    id: "5041202",
    name: "Pav Johnsson",
    profileUrl: "https://www.inaturalist.org/people/pav_johnsson",
    avatarUrl: "https://static.inaturalist.org/icons/5041202/medium.jpg",
    support: "api",
  });

  const loginOnly = mapInaturalistItem({
    ...INAT_OBSERVATION,
    user: { login: "pav_johnsson", name: "" },
  });
  assert.equal(loginOnly.source.photographerInfo.id, "pav_johnsson");
  assert.equal(loginOnly.source.photographerInfo.name, "pav_johnsson");
  assert.equal(loginOnly.source.photographerInfo.avatarUrl, null);

  const nameOnly = mapInaturalistItem({
    ...INAT_OBSERVATION,
    user: { name: "Pav Johnsson" },
  });
  assert.deepEqual(nameOnly.source.photographerInfo, {
    id: null,
    name: "Pav Johnsson",
    profileUrl: null,
    avatarUrl: null,
    support: "unsupported",
  });
});

test("identity: artic artist_id is api, title-only is search, neither unsupported", () => {
  assert.deepEqual(mapArticItem(ARTIC_ITEM).source.photographerInfo, {
    id: "40610",
    name: "Vincent van Gogh",
    profileUrl: null,
    avatarUrl: null,
    support: "api",
  });
  const titleOnly = mapArticItem({ ...ARTIC_ITEM, artist_id: null });
  assert.deepEqual(titleOnly.source.photographerInfo, {
    id: "Vincent van Gogh",
    name: "Vincent van Gogh",
    profileUrl: null,
    avatarUrl: null,
    support: "search",
  });
  const anonymous = mapArticItem({
    ...ARTIC_ITEM,
    artist_id: null,
    artist_title: null,
  });
  assert.equal(anonymous.source.photographer, "Art Institute of Chicago");
  assert.deepEqual(anonymous.source.photographerInfo, {
    id: null,
    name: null,
    profileUrl: null,
    avatarUrl: null,
    support: "unsupported",
  });
});

test("identity: openverse creator is api identity, creator_url is profile", () => {
  assert.deepEqual(mapOpenverseItem(OPENVERSE_ITEM).source.photographerInfo, {
    id: "Mojmir Churavy",
    name: "Mojmir Churavy",
    profileUrl: "https://commons.wikimedia.org/wiki/User:Mojmir_Churavy",
    avatarUrl: null,
    support: "api",
  });
  const urlOnly = mapOpenverseItem({ ...OPENVERSE_ITEM, creator: null });
  assert.deepEqual(urlOnly.source.photographerInfo, {
    id: null,
    name: null,
    profileUrl: "https://commons.wikimedia.org/wiki/User:Mojmir_Churavy",
    avatarUrl: null,
    support: "unsupported",
  });
});

test("identity: nasa photographer/center is search, neither unsupported", () => {
  assert.deepEqual(
    mapNasaItem(nasaItem({ photographer: "NASA/Ben Smegelsky", center: "KSC" }))
      .source.photographerInfo,
    {
      id: "NASA/Ben Smegelsky",
      name: "NASA/Ben Smegelsky",
      profileUrl: null,
      avatarUrl: null,
      support: "search",
    },
  );
  assert.equal(
    mapNasaItem(nasaItem({ center: "JPL" })).source.photographerInfo.id,
    "JPL",
  );
  // No center/photographer: licence cannot be verified per
  // item, so the candidate fails closed instead of blanket
  // public-domain.
  assert.equal(mapNasaItem(nasaItem()), null);
});

test("identity: wikimedia artist is search with payload profile link", () => {
  const linked = mapWikimediaPage(
    wikimediaPage({
      artist:
        '<a href="//commons.wikimedia.org/wiki/User:Milan_Bali%C5%A1in" title="User:Milan BaliÃ…Â¡in">Milan BaliÃ…Â¡in</a>',
    }),
  );
  assert.deepEqual(linked.source.photographerInfo, {
    id: "Milan BaliÃ…Â¡in",
    name: "Milan BaliÃ…Â¡in",
    profileUrl: "https://commons.wikimedia.org/wiki/User:Milan_Bali%C5%A1in",
    avatarUrl: null,
    support: "search",
  });

  const plain = mapWikimediaPage(wikimediaPage({ artist: "Jane Doe" }));
  assert.equal(plain.source.photographerInfo.profileUrl, null);
  assert.equal(plain.source.photographerInfo.support, "search");

  for (const artist of ["Unknown author", "", undefined]) {
    const wallpaper = mapWikimediaPage(wikimediaPage({ artist }));
    assert.equal(wallpaper.source.photographerInfo.id, null, String(artist));
    assert.equal(
      wallpaper.source.photographerInfo.support,
      "unsupported",
      String(artist),
    );
  }
});

test("identity: smithsonian artist/data_source is search, neither unsupported", () => {
  assert.deepEqual(
    mapSmithsonianItem(smithsonianRow({ artist: "Jane Botanist" })).source
      .photographerInfo,
    {
      id: "Jane Botanist",
      name: "Jane Botanist",
      profileUrl: null,
      avatarUrl: null,
      support: "search",
    },
  );
  assert.equal(
    mapSmithsonianItem(smithsonianRow({ dataSource: "NMNH - Botany Dept." }))
      .source.photographerInfo.id,
    "NMNH - Botany Dept.",
  );
  assert.deepEqual(
    mapSmithsonianItem(smithsonianRow()).source.photographerInfo,
    {
      id: null,
      name: null,
      profileUrl: null,
      avatarUrl: null,
      support: "unsupported",
    },
  );
});

// --- Endpoint tests with a mocked provider fetch ---

const ctx = { waitUntil() {}, passThroughOnException() {} };

async function withFetch(handler, run) {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url, options) => {
    urls.push(String(url));
    return handler(new URL(String(url)), options);
  };
  try {
    return await run(urls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

test("endpoint: unknown provider is 400, unsupported identity is 200 empty", async () => {
  const unknown = await app.request(
    "/v1/photographers/pexels/someone/wallpapers",
    {},
    {},
    ctx,
  );
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error.code, "UNKNOWN_PROVIDER");

  await withFetch(
    () => {
      throw new Error("provider must not be called for unsupported identity");
    },
    async () => {
      for (const path of [
        "/v1/photographers/inaturalist/Pav%20Johnsson/wallpapers",
        "/v1/photographers/artic/null/wallpapers",
        "/v1/photographers/nasa/%20/wallpapers",
      ]) {
        const response = await app.request(path, {}, {}, ctx);
        assert.equal(response.status, 200, path);
        const body = await response.json();
        assert.deepEqual(body.data.items, [], path);
        assert.equal(body.data.hasMore, false, path);
        assert.equal(body.data.photographer.support, "unsupported", path);
        assert.equal(body.data.photographer.name, null, path);
        assert.equal(body.data.photographer.avatarUrl, null, path);
      }
    },
  );
});

test("endpoint: artic artist_id works, gate/licence applied, pagination honest", async () => {
  const good = (n) => ({
    ...ARTIC_ITEM,
    id: 1000 + n,
    image_id: `img-${n}`,
  });
  await withFetch(
    (url) => {
      assert.equal(
        url.searchParams.get("query[bool][must][1][term][artist_id]"),
        "40610",
      );
      const page = Number(url.searchParams.get("page"));
      if (page === 1) {
        return jsonResponse({
          data: [
            ...Array.from({ length: 8 }, (_, i) => good(i)),
            { ...good(90), is_public_domain: false },
            { ...good(91), thumbnail: { width: 2600, height: 2000 } },
          ],
        });
      }
      if (page === 2) {
        return jsonResponse({ data: [good(20), good(21), good(22)] });
      }
      return jsonResponse({ data: [] });
    },
    async () => {
      const first = await app.request(
        "/v1/photographers/artic/40610/wallpapers?page=1&pageSize=6",
        {},
        {},
        ctx,
      );
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      assert.equal(firstBody.data.items.length, 6);
      assert.equal(firstBody.data.hasMore, true);
      assert.equal(firstBody.data.page, 1);
      assert.equal(firstBody.data.pageSize, 6);
      assert.deepEqual(firstBody.data.photographer, {
        provider: "artic",
        id: "40610",
        name: "Vincent van Gogh",
        profileUrl: null,
        avatarUrl: null,
        support: "api",
      });
      assert.equal(
        firstBody.data.items[0].source.photographerInfo.support,
        "api",
      );

      const second = await app.request(
        "/v1/photographers/artic/40610/wallpapers?page=2&pageSize=6",
        {},
        {},
        ctx,
      );
      const secondBody = await second.json();
      // 11 survivors total: page 2 carries the remaining 5,
      // including the item that was page 1's hasMore sentinel.
      assert.equal(secondBody.data.items.length, 5);
      assert.equal(secondBody.data.hasMore, false);
    },
  );
});

test("endpoint: inaturalist by login, per-photo licence rechecked", async () => {
  const observation = (n, license = "cc-by", width = 1200, height = 1600) => ({
    ...INAT_OBSERVATION,
    id: 200 + n,
    photos: [
      {
        id: n,
        license_code: license,
        url: `https://inaturalist-open-data.s3.amazonaws.com/photos/${n}/square.jpeg`,
        original_dimensions: { width, height },
      },
    ],
  });
  await withFetch(
    (url) => {
      assert.equal(url.searchParams.get("user_id"), "pav_johnsson");
      assert.equal(
        url.searchParams.get("photo_license"),
        "cc0,cc-by,cc-by-sa",
      );
      if (Number(url.searchParams.get("page")) > 1) {
        return jsonResponse({ results: [] });
      }
      return jsonResponse({
        results: [
          observation(1),
          observation(2, "cc-by-nc"),
          observation(3, "cc-by", 1600, 1200),
          observation(4, "cc0"),
        ],
      });
    },
    async () => {
      const response = await app.request(
        "/v1/photographers/inaturalist/pav_johnsson/wallpapers?pageSize=6",
        {},
        {},
        ctx,
      );
      const body = await response.json();
      assert.equal(body.data.items.length, 2);
      assert.equal(body.data.hasMore, false);
      assert.deepEqual(body.data.photographer, {
        provider: "inaturalist",
        id: "pav_johnsson",
        name: "Pav Johnsson",
        profileUrl: "https://www.inaturalist.org/people/pav_johnsson",
        avatarUrl: "https://static.inaturalist.org/icons/5041202/medium.jpg",
        support: "api",
      });
    },
  );
});

test("endpoint: openverse creator filter without q, exact creator only", async () => {
  const item = (n, creator, license = "cc0") => ({
    ...OPENVERSE_ITEM,
    id: `ov-${n}`,
    creator,
    license,
    license_version: "1.0",
  });
  await withFetch(
    (url) => {
      assert.equal(url.searchParams.get("creator"), "Mojmir Churavy");
      assert.equal(url.searchParams.get("q"), null);
      if (Number(url.searchParams.get("page")) > 1) {
        return jsonResponse({ results: [] });
      }
      return jsonResponse({
        results: [
          item(1, "Mojmir Churavy"),
          item(2, "Someone Else"),
          item(3, "Mojmir Churavy", "by-nc"),
          item(4, "Mojmir Churavy"),
        ],
      });
    },
    async () => {
      const response = await app.request(
        "/v1/photographers/openverse/Mojmir%20Churavy/wallpapers?pageSize=6",
        {},
        {},
        ctx,
      );
      const body = await response.json();
      assert.equal(body.data.items.length, 2);
      assert.equal(body.data.photographer.support, "api");
      assert.equal(
        body.data.photographer.profileUrl,
        "https://commons.wikimedia.org/wiki/User:Mojmir_Churavy",
      );
      assert.equal(body.data.photographer.avatarUrl, null);
    },
  );
});

test("endpoint: nasa photographer credit with encoded slash, search support", async () => {
  await withFetch(
    (url) => {
      assert.equal(
        url.searchParams.get("photographer"),
        "NASA/Ben Smegelsky",
      );
      if (Number(url.searchParams.get("page")) > 1) {
        return jsonResponse({ collection: { items: [] } });
      }
      const mine = nasaItem({ photographer: "NASA/Ben Smegelsky", center: "KSC" });
      mine.data[0].nasa_id = "MINE1";
      const other = nasaItem({ photographer: "NASA/Other", center: "KSC" });
      other.data[0].nasa_id = "OTHER1";
      return jsonResponse({ collection: { items: [mine, other] } });
    },
    async () => {
      const response = await app.request(
        "/v1/photographers/nasa/NASA%2FBen%20Smegelsky/wallpapers?pageSize=6",
        {},
        {},
        ctx,
      );
      const body = await response.json();
      assert.equal(body.data.items.length, 1);
      assert.equal(body.data.items[0].id, "nasa_MINE1");
      assert.deepEqual(body.data.photographer, {
        provider: "nasa",
        id: "NASA/Ben Smegelsky",
        name: "NASA/Ben Smegelsky",
        profileUrl: null,
        avatarUrl: null,
        support: "search",
      });
    },
  );
});

test("endpoint: nasa center id falls back to center search", async () => {
  await withFetch(
    (url) => {
      if (url.searchParams.get("photographer") === "JPL") {
        const other = nasaItem({ photographer: "Someone", center: "ARC" });
        return jsonResponse({ collection: { items: [other] } });
      }
      assert.equal(url.searchParams.get("center"), "JPL");
      if (Number(url.searchParams.get("page")) > 1) {
        return jsonResponse({ collection: { items: [] } });
      }
      const mine = nasaItem({ center: "JPL" });
      mine.data[0].nasa_id = "JPL1";
      return jsonResponse({ collection: { items: [mine] } });
    },
    async (urls) => {
      const response = await app.request(
        "/v1/photographers/nasa/JPL/wallpapers?pageSize=6",
        {},
        {},
        ctx,
      );
      const body = await response.json();
      assert.equal(body.data.items.length, 1);
      assert.equal(body.data.photographer.name, "JPL");
      assert.ok(urls.some((u) => u.includes("center=JPL")));
    },
  );
});

test("endpoint: wikimedia quoted artist search, exact artist + licence gate", async () => {
  await withFetch(
    (url) => {
      assert.ok(
        url.searchParams.get("gsrsearch").includes('"Milan BaliÃ…Â¡in"'),
        url.searchParams.get("gsrsearch"),
      );
      if (Number(url.searchParams.get("gsroffset")) > 0) {
        return jsonResponse({ query: { pages: {} } });
      }
      const mine = wikimediaPage({
        artist:
          '<a href="//commons.wikimedia.org/wiki/User:Milan_Bali%C5%A1in">Milan BaliÃ…Â¡in</a>',
      });
      const other = wikimediaPage({ artist: "Someone Else" });
      other.pageid = 43;
      const nc = wikimediaPage({
        artist: "Milan BaliÃ…Â¡in",
        license: "CC BY-NC 4.0",
      });
      nc.pageid = 44;
      return jsonResponse({
        query: { pages: { 42: mine, 43: other, 44: nc } },
      });
    },
    async () => {
      const response = await app.request(
        `/v1/photographers/wikimedia/${encodeURIComponent("Milan BaliÃ…Â¡in")}/wallpapers?pageSize=6`,
        {},
        {},
        ctx,
      );
      const body = await response.json();
      assert.equal(body.data.items.length, 1);
      assert.equal(body.data.photographer.support, "search");
      assert.equal(
        body.data.photographer.profileUrl,
        "https://commons.wikimedia.org/wiki/User:Milan_Bali%C5%A1in",
      );
    },
  );
});

test("endpoint: unsplash user photos (fixture), orientation + gate", async () => {
  const photo = (n, height = 1800) => ({
    ...UNSPLASH_PHOTO,
    id: `photo-${n}`,
    height,
    width: height === 1800 ? 1200 : 1800,
  });
  await withFetch(
    (url) => {
      assert.equal(url.pathname, "/users/janedoe/photos");
      assert.equal(url.searchParams.get("orientation"), "portrait");
      if (Number(url.searchParams.get("page")) > 1) return jsonResponse([]);
      return jsonResponse([photo(1), photo(2, 900), photo(3)]);
    },
    async () => {
      const response = await app.request(
        "/v1/photographers/unsplash/janedoe/wallpapers?pageSize=6",
        {},
        { UNSPLASH_ACCESS_KEY: "test-key" },
        ctx,
      );
      const body = await response.json();
      assert.equal(body.data.items.length, 2);
      assert.deepEqual(body.data.photographer, {
        provider: "unsplash",
        id: "janedoe",
        name: "Jane Doe",
        profileUrl:
          "https://unsplash.com/@janedoe?utm_source=wallsync&utm_medium=referral",
        avatarUrl: "https://images.unsplash.com/profile-jane",
        support: "api",
      });
    },
  );
});

test("endpoint: smithsonian name search post-filtered, CC0 only (fixture)", async () => {
  await withFetch(
    (url) => {
      assert.ok(url.searchParams.get("q").includes("Jane Botanist"));
      assert.ok(url.searchParams.get("q").includes("media_usage:CC0"));
      if (Number(url.searchParams.get("start")) > 0) {
        return jsonResponse({ response: { rows: [] } });
      }
      const mine = smithsonianRow({ artist: "Jane Botanist" });
      const other = smithsonianRow({ artist: "Someone Else" });
      other.id = "row-2";
      other.content.descriptiveNonRepeating.record_ID = "nmnh_2";
      const restricted = smithsonianRow({
        artist: "Jane Botanist",
        access: "Usage conditions apply",
      });
      restricted.id = "row-3";
      restricted.content.descriptiveNonRepeating.record_ID = "nmnh_3";
      return jsonResponse({ response: { rows: [mine, other, restricted] } });
    },
    async () => {
      const response = await app.request(
        "/v1/photographers/smithsonian/Jane%20Botanist/wallpapers?pageSize=6",
        {},
        { SMITHSONIAN_API_KEY: "test-key" },
        ctx,
      );
      const body = await response.json();
      assert.equal(body.data.items.length, 1);
      assert.equal(body.data.photographer.support, "search");
      assert.equal(body.data.photographer.name, "Jane Botanist");
    },
  );
});

test("endpoint: provider failure is empty provider-failure page with warning", async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    await withFetch(
      () => jsonResponse({ error: "not found" }, 404),
      async () => {
        const response = await app.request(
          "/v1/photographers/artic/999999/wallpapers?pageSize=6",
          {},
          {},
          ctx,
        );
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.data.items, []);
        assert.equal(body.data.hasMore, false);
        assert.equal(body.data.partial, undefined, "complete failure is not partial");
        assert.equal(body.data.stopReason, "provider-failure");
        assert.equal(body.data.allProvidersFailed, true);
        assert.deepEqual(body.data.providerWarnings, [
          { provider: "artic", message: "Provider request failed" },
        ]);
        // Api support with no payload: name is not echoed/fabricated.
        assert.equal(body.data.photographer.name, null);
        assert.equal(body.data.photographer.support, "api");
      },
    );
  } finally {
    console.error = originalError;
  }
});

test("endpoint: cached page served from KV with photographer intact", async () => {
  const store = new Map();
  store.set(
    "v13:photographer:artic:40610:p1:s20",
    JSON.stringify({
      items: [{ id: "artic_1" }],
      hasMore: true,
      providersAttempted: ["artic"],
      providersFailed: [],
      allProvidersFailed: false,
      photographer: {
        provider: "artic",
        id: "40610",
        name: "Vincent van Gogh",
        profileUrl: null,
        avatarUrl: null,
        support: "api",
      },
      // Current-format entry (WS48 legacy expiry).
      cacheStoredAt: Date.now(),
      cacheFreshUntil: Date.now() + 900_000,
      cacheStaleUntil: Date.now() + 4_500_000,
    }),
  );
  const env = {
    CACHE: {
      get: async (key) => store.get(key) ?? null,
      put: async (key, value) => store.set(key, value),
    },
  };
  await withFetch(
    () => {
      throw new Error("cache hit must not call the provider");
    },
    async () => {
      const response = await app.request(
        "/v1/photographers/artic/40610/wallpapers",
        {},
        env,
        ctx,
      );
      const body = await response.json();
      assert.equal(body.meta.cached, true);
      assert.equal(body.data.items[0].id, "artic_1");
      assert.equal(body.data.photographer.name, "Vincent van Gogh");
      assert.equal(body.data.hasMore, true);
      assert.deepEqual(body.meta.providersAttempted, ["artic"]);
      assert.deepEqual(body.data.providersFailed, []);
      assert.equal(body.meta.allProvidersFailed, false);
    },
  );
});

test("registry: deadline returns collected items as partial, failure warns", async () => {
  const item = {
    id: "artic_1",
    source: {
      photographer: "Vincent van Gogh",
      photographerInfo: {
        id: "40610",
        name: "Vincent van Gogh",
        profileUrl: null,
        avatarUrl: null,
        support: "api",
      },
    },
  };
  const slowAdapter = {
    name: "artic",
    photographerSupport: () => "api",
    getPhotographerWallpapers: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve([item]), {
          once: true,
        });
      }),
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    const partial = await getPhotographerWallpapers({
      provider: "artic",
      id: "40610",
      pageSize: 6,
      env: {},
      adapterOverride: slowAdapter,
      deadlineMs: 30,
    });
    assert.equal(partial.items.length, 1);
    assert.equal(partial.partial, true);
    assert.deepEqual(partial.errors, [
      { provider: "artic", message: "Provider request timed out" },
    ]);
    assert.equal(partial.photographer.name, "Vincent van Gogh");
  } finally {
    console.error = originalError;
  }
});
