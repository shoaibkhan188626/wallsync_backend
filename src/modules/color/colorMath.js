/**
 * Colour math for the tone/colour filters (Phase B).
 *
 * Everything here operates on one honest colour per wallpaper:
 * `metadata.dominantColor`, either provider-supplied (Unsplash
 * `color`) or extracted server-side as the mean colour of a small
 * preview thumbnail (see dominantColor.js for why the mean, not a
 * histogram mode). `null` means unknown and never matches a filter.
 *
 * Thresholds were tuned against a live pool of 111 extracted
 * wallpapers (keyless providers, popular feed, 2026-12-14):
 *  - relative luminance 0.18 admitted mid-grey paintings
 *    (e.g. mean #706b6d, luminance 0.151, reads as medium grey, not
 *    "dark"), so `dark` is capped at 0.15;
 *  - `amoled` at luminance <= 0.04 kept ~1 in 5 of that pool, almost
 *    all genuinely near-black space/art frames;
 *  - mean colours are desaturated by averaging, so the chromatic
 *    saturation floor is 0.15 (HSL) rather than the 0.25+ a
 *    histogram-mode colour could sustain — at 0.25 only 3/111 of the
 *    live pool counted as blue.
 */

export const TONES = ["all", "dark", "amoled"];
export const COLOR_FILTERS = [
  "black",
  "white",
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
];

export const THRESHOLDS = {
  // tone=dark: relative luminance (WCAG/sRGB) at or below this.
  // 0.15 ≈ a 42% sRGB grey; visibly dark overall, not mid-grey.
  DARK_MAX_LUMINANCE: 0.15,
  // tone=amoled: near-black overall. Luminance 0.04 ≈ 23% sRGB grey
  // as a *mean*, so most pixels sit far below that. Chroma (channel
  // spread) is capped instead of HSL saturation, which inflates
  // wildly near black (#0a1719 has HSL saturation 0.43 but is
  // visually near-black teal; its chroma is 0.06).
  AMOLED_MAX_LUMINANCE: 0.04,
  AMOLED_MAX_CHROMA: 0.2,
  // Achromatic: channel spread at or below this (<= ~18/255) or HSL
  // saturation at or below ACHROMATIC_MAX_SATURATION. Achromatic
  // colours only ever match black/white, never a chromatic bucket.
  ACHROMATIC_MAX_CHROMA: 0.07,
  ACHROMATIC_MAX_SATURATION: 0.1,
  // color=black / color=white: very dark / very light, and not
  // strongly tinted (a saturated navy is blue, not black).
  BLACK_MAX_LUMINANCE: 0.03,
  BLACK_MAX_CHROMA: 0.1,
  WHITE_MIN_LUMINANCE: 0.8,
  WHITE_MAX_CHROMA: 0.12,
  // Chromatic buckets need at least this HSL saturation; below it
  // the hue of a mean colour is noise, not a colour a user picked.
  CHROMATIC_MIN_SATURATION: 0.15,
  // Pink is light red/magenta: hue in the red-magenta arc and HSL
  // lightness at or above this (hot pink #ff69b4: lightness 0.71).
  PINK_MIN_LIGHTNESS: 0.6,
};

/** Normalize "#rgb" / "#rrggbb" (any case) to lowercase #rrggbb, else null. */
export function normalizeHexColor(raw) {
  if (typeof raw !== "string") return null;
  const match = raw.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) return null;
  let hex = match[1].toLowerCase();
  if (hex.length === 3) {
    hex = hex.split("").map((ch) => ch + ch).join("");
  }
  return `#${hex}`;
}

export function rgbToHex(r, g, b) {
  const channel = (v) =>
    Math.min(255, Math.max(0, Math.round(v)))
      .toString(16)
      .padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

/** Parse a hex colour to {r,g,b} 0-255, or null when invalid/unknown. */
export function parseHexColor(raw) {
  const hex = normalizeHexColor(raw);
  if (!hex) return null;
  return {
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
  };
}

/** WCAG relative luminance of an sRGB colour, 0 (black) to 1 (white). */
export function relativeLuminance({ r, g, b }) {
  const linear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/**
 * HSL + chroma for an sRGB colour.
 * hue: 0-360 (0 when achromatic), saturation/lightness: 0-1 (HSL),
 * chroma: (max-min)/255, 0-1 — the saturation measure that stays
 * meaningful near black/white.
 */
export function hslOf({ r, g, b }) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const chroma = max - min;
  const lightness = (max + min) / 2;
  let hue = 0;
  if (chroma > 0) {
    if (max === rn) hue = 60 * (((gn - bn) / chroma) % 6);
    else if (max === gn) hue = 60 * ((bn - rn) / chroma + 2);
    else hue = 60 * ((rn - gn) / chroma + 4);
    if (hue < 0) hue += 360;
  }
  const saturation =
    chroma === 0 ? 0 : chroma / (1 - Math.abs(2 * lightness - 1));
  return { hue, saturation, lightness, chroma };
}

export function isAchromatic(rgb) {
  const { saturation, chroma } = hslOf(rgb);
  return (
    chroma <= THRESHOLDS.ACHROMATIC_MAX_CHROMA ||
    saturation <= THRESHOLDS.ACHROMATIC_MAX_SATURATION
  );
}

/**
 * tone match. `all`/absent matches everything (including unknown);
 * `dark`/`amoled` require a known colour. AMOLED is a strict subset
 * of dark by construction (0.04 < 0.15).
 */
export function matchesTone(hex, tone) {
  if (!tone || tone === "all") return true;
  const rgb = parseHexColor(hex);
  if (!rgb) return false;
  const luminance = relativeLuminance(rgb);
  if (tone === "dark") {
    return luminance <= THRESHOLDS.DARK_MAX_LUMINANCE;
  }
  if (tone === "amoled") {
    return (
      luminance <= THRESHOLDS.AMOLED_MAX_LUMINANCE &&
      hslOf(rgb).chroma <= THRESHOLDS.AMOLED_MAX_CHROMA
    );
  }
  return false;
}

/**
 * The single colour bucket a colour belongs to, or null when it is
 * a mid-grey / too desaturated to honestly call any of the nine.
 *
 * Hue ranges (degrees): red <15 or >=345, orange 15-45,
 * yellow 45-70, green 70-165, blue 165-255 (teal/cyan count as
 * blue), purple 255-345 (dark magenta counts as purple). Pink is
 * checked before red/purple: light (lightness >= 0.6) red/magenta
 * hues (300-360 or <20) are pink, however saturated.
 * Black/white are checked first and require very low/high
 * luminance with low chroma, so a saturated navy is blue and a
 * saturated cream is orange/yellow, not black/white.
 */
export function colorBucket(hex) {
  const rgb = parseHexColor(hex);
  if (!rgb) return null;
  const luminance = relativeLuminance(rgb);
  const { hue, saturation, lightness, chroma } = hslOf(rgb);

  if (
    luminance <= THRESHOLDS.BLACK_MAX_LUMINANCE &&
    chroma <= THRESHOLDS.BLACK_MAX_CHROMA
  ) {
    return "black";
  }
  if (
    luminance >= THRESHOLDS.WHITE_MIN_LUMINANCE &&
    chroma <= THRESHOLDS.WHITE_MAX_CHROMA
  ) {
    return "white";
  }
  if (isAchromatic(rgb) || saturation < THRESHOLDS.CHROMATIC_MIN_SATURATION) {
    return null;
  }
  const inPinkArc = hue >= 300 || hue < 20;
  if (inPinkArc && lightness >= THRESHOLDS.PINK_MIN_LIGHTNESS) {
    return "pink";
  }
  if (hue < 15 || hue >= 345) return "red";
  if (hue < 45) return "orange";
  if (hue < 70) return "yellow";
  if (hue < 165) return "green";
  if (hue < 255) return "blue";
  return "purple";
}

/** color match. Absent matches everything; unknown never matches. */
export function matchesColor(hex, color) {
  if (!color) return true;
  return colorBucket(hex) === color;
}

/** Combined filter: tone AND color must both match. */
export function matchesToneColor(hex, tone, color) {
  return matchesTone(hex, tone) && matchesColor(hex, color);
}
