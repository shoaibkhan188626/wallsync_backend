import { nasaAdapter } from "./nasa/nasaAdapter.js";
import { openverseAdapter } from "./openverse/openverseAdapter.js";
import { wikimediaAdapter } from "./wikimedia/wikimediaAdapter.js";
import { unsplashAdapter } from "./unsplash/unsplashAdapter.js";
import { articAdapter } from "./artic/articAdapter.js";
import { inaturalistAdapter } from "./inaturalist/inaturalistAdapter.js";
import { smithsonianAdapter } from "./smithsonian/smithsonianAdapter.js";
import { aiPackAdapter } from "./wallsyncAi/aiPackAdapter.js";
import { wallhavenAdapter } from "./wallhaven/wallhavenAdapter.js";
import { nexwallAdapter } from "./nexwall/nexwallAdapter.js";
import { pixabayAdapter } from "./pixabay/pixabayAdapter.js";
import { alphacodersAdapter } from "./alphacoders/alphacodersAdapter.js";
import { wallpaperscomAdapter } from "./wallpaperscom/wallpaperscomAdapter.js";
import { matchesToneColor, normalizeHexColor } from "../color/colorMath.js";
import { populateDominantColor } from "../color/dominantColor.js";

const ADAPTERS = {
  unsplash: unsplashAdapter,
  nasa: nasaAdapter,
  wikimedia: wikimediaAdapter,
  openverse: openverseAdapter,
  artic: articAdapter,
  inaturalist: inaturalistAdapter,
  smithsonian: smithsonianAdapter,
  "wallsync-ai": aiPackAdapter,
  wallhaven: wallhavenAdapter,
  nexwall: nexwallAdapter,
  pixabay: pixabayAdapter,
  alphacoders: alphacodersAdapter,
  wallpaperscom: wallpaperscomAdapter,
};

export function getProviderAdapter(providerName) {
  return ADAPTERS[String(providerName || "").toLowerCase()] || null;
}

export function isProviderConfigured(adapter, env) {
  return typeof adapter?.isConfigured === "function"
    ? Boolean(adapter.isConfigured(env))
    : Boolean(adapter);
}

/** Availability for /v1/config: ids and booleans only, never secrets. */
export function getProviderAvailability(env) {
  return Object.values(ADAPTERS).map((adapter) => {
    const available = isProviderConfigured(adapter, env);
    return { id: adapter.name, enabled: available, available };
  });
}

export function getActiveAdapters(env, requestedProvider = "all") {
  if (requestedProvider && requestedProvider !== "all") {
    const single = getProviderAdapter(requestedProvider);
    // An explicitly selected but unconfigured provider (missing
    // API key) must not silently return an empty collection;
    // aggregation reports it as not configured.
    return single && isProviderConfigured(single, env) ? [single] : [];
  }
  return Object.values(ADAPTERS).filter((adapter) =>
    typeof adapter.isConfigured === "function"
      ? adapter.isConfigured(env)
      : true,
  );
}


