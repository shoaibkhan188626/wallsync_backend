// Simulated latency benchmark (no network): a slow straggler provider
// beside fast providers that already fill the page, and a provider
// answering 429 with a long Retry-After. Run before/after perf changes:
//   node scripts/perf-benchmark.mjs
import { aggregateFromProviders } from "../src/modules/providers/aggregate.js";
import { fetchJson } from "../src/modules/providers/createProvider.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const item = (id) => ({
  id,
  source: { provider: "stub", previewUrl: `https://example.com/${id}.jpg` },
  metadata: { dominantColor: null },
});
const adapter = (name, impl) => ({ name, search: impl, getPopular: impl });

async function timed(label, fn) {
  const started = Date.now();
  const result = await fn();
  console.log(`${label}: ${Date.now() - started}ms`, result ?? "");
}

const fast = (name) =>
  adapter(name, async () => {
    await delay(200);
    return Array.from({ length: 10 }, (_, i) => item(`${name}_${i}`));
  });
const slow = adapter("slow", async ({ signal }) => {
  await delay(10000);
  return [item("slow_1")];
});

await timed("early-partial page (3 fast + 1 slow, pageSize 20)", async () => {
  const result = await aggregateFromProviders({
    env: {},
    mode: "popular",
    pageSize: 20,
    adaptersOverride: [fast("a"), fast("b"), fast("c"), slow],
  });
  return `items=${result.items.length} partial=${result.partial}`;
});

let calls = 0;
const rateLimited = async () => {
  calls += 1;
  return {
    ok: false,
    status: 429,
    headers: { get: () => "30" },
  };
};
await timed("429 Retry-After=30, two calls", async () => {
  for (let i = 0; i < 2; i += 1) {
    await fetchJson("openverse", "https://example.test", {
      fetchImpl: rateLimited,
    }).catch(() => {});
  }
  return `upstreamCalls=${calls}`;
});
process.exit(0);
