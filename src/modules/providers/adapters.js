import { nasaAdapter } from "./nasa/nasaAdapter.js";
import { openverseAdapter } from "./openverse/openverseAdapter.js";
import { wikimediaAdapter } from "./wikimedia/wikimediaAdapter.js";
import { unsplashAdapter } from "./unsplash/unsplashAdapter.js";
import { articAdapter } from "./artic/articAdapter.js";
import { inaturalistAdapter } from "./inaturalist/inaturalistAdapter.js";
import { smithsonianAdapter } from "./smithsonian/smithsonianAdapter.js";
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
};

export function getProviderAdapter(providerName) {
  return ADAPTERS[String(providerName || "").toLowerCase()] || null;
}

export function getActiveAdapters(env, requestedProvider = "all") {
  if (requestedProvider && requestedProvider !== "all") {
    const single = getProviderAdapter(requestedProvider);
    return single ? [single] : [];
  }
  return Object.values(ADAPTERS).filter((adapter) =>
    typeof adapter.isConfigured === "function"
      ? adapter.isConfigured(env)
      : true,
  );
}

