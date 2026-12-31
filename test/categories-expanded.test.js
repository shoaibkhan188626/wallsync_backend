import test from "node:test";
import assert from "node:assert/strict";
import {
  WALLPAPER_CATEGORIES,
  CATEGORY_FEED_QUERIES,
  CATEGORY_PROVIDER_ALLOWLIST,
} from "../src/shared/constants.js";
import { CATEGORY_KEYWORDS, extractCategories } from "../src/modules/moderation/qualityFilter.js";
import { wallpaperscomSlug } from "../src/modules/providers/wallpaperscom/wallpaperscomAdapter.js";

const NEW = ["minimal","amoled","city","ocean","mountains","flowers","forest","beach","technology","sports","food","art","gradient","neon","retro","music","islamic","winter","autumn","superhero"];

test("expanded categories: every shelf wired end to end", () => {
  for (const id of NEW) {
    assert.ok(WALLPAPER_CATEGORIES.includes(id), id);
    assert.ok(CATEGORY_FEED_QUERIES[id], `query ${id}`);
    assert.ok(CATEGORY_PROVIDER_ALLOWLIST[id]?.size >= 3, `allowlist ${id}`);
    assert.ok(CATEGORY_KEYWORDS[id]?.includes(id), `keywords ${id}`);
    assert.ok(wallpaperscomSlug({ category: id }), `slug ${id}`);
    assert.ok(extractCategories([id]).includes(id), `classifier ${id}`);
  }
  assert.equal(WALLPAPER_CATEGORIES.length, 30);
  // No franchise names in any feed query (IP guard).
  for (const q of Object.values(CATEGORY_FEED_QUERIES)) {
    assert.doesNotMatch(q, /marvel|dc comics|batman|spiderman|naruto|pokemon/i);
  }
});
