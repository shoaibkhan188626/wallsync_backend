import test from "node:test";
import assert from "node:assert/strict";
import {
  isAllowedPreviewUrl,
  previewProxyUrl,
  withProxiedPreviews,
} from "../src/shared/previewProxy.js";
import app from "../src/index.js";

test("preview proxy: only allowlisted https provider hosts", () => {
  assert.equal(isAllowedPreviewUrl("https://images.unsplash.com/photo-1?w=400"), true);
  assert.equal(isAllowedPreviewUrl("https://thumb.wikimedia.org/a/b.jpg"), true);
  for (const bad of [
    "https://evil.example/a.jpg",
    "https://images.unsplash.com.evil.example/a.jpg",
    "http://images.unsplash.com/photo-1",
    "https://user:pass@images.unsplash.com/photo-1",
    "https://images.unsplash.com:8443/photo-1",
    "https://169.254.169.254/latest/meta-data/",
    "",
    null,
  ]) assert.equal(isAllowedPreviewUrl(bad), false, String(bad));
});

test("preview proxy: rewrite keeps original URL encoded, others untouched", () => {
  const origin = "https://wallsync-api.shoaibkhan.workers.dev";
  const items = withProxiedPreviews([
    { id: "a", source: { previewUrl: "https://images.unsplash.com/photo-1?ixid=XYZ&w=400" } },
    { id: "b", source: { previewUrl: "https://e.com/p.jpg" } },
    { id: "c", source: { previewUrl: `${origin}/img/artic/x/843.jpg` } },
  ], origin);
  assert.ok(items[0].source.previewUrl.startsWith(`${origin}/img/preview?u=`));
  assert.ok(decodeURIComponent(items[0].source.previewUrl.split("u=")[1]).includes("ixid=XYZ"));
  assert.equal(items[1].source.previewUrl, "https://e.com/p.jpg");
  assert.equal(items[2].source.previewUrl, `${origin}/img/artic/x/843.jpg`);
  assert.equal(previewProxyUrl("https://e.com/p.jpg", origin), "https://e.com/p.jpg");
});

test("preview proxy route: disallowed target 404 without fetch", async () => {
  const res = await app.request("/img/preview?u=" + encodeURIComponent("https://evil.example/a.jpg"));
  assert.equal(res.status, 404);
});
