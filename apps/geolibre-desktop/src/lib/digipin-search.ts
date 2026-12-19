/**
 * Pure TypeScript India Post DIGIPIN v1 cell resolver for GeoLibre place search
 * and `?digipin=` URL links.
 *
 * Covers the official India Post 4×4 hierarchical domain
 * `[2.5..38.5°N, 63.5..99.5°E]` across Levels 1..10 (down to ~3.8 m cells),
 * with a strict unprefixed guard so short words (`KL`), Indian PINs (`110001`),
 * and space-separated coordinates (`28 77`) are never misclassified as DIGIPINs.
 */

export const DIGIPIN_BOUNDS = {
  minLat: 2.5,
  maxLat: 38.5,
  minLon: 63.5,
  maxLon: 99.5,
} as const;

export const DIGIPIN_GRID: readonly (readonly [string, string, string, string])[] = [
  ["F", "C", "9", "8"],
  ["J", "3", "2", "7"],
  ["K", "4", "5", "6"],
  ["L", "M", "P", "T"],
] as const;

const DIGIPIN_MAX_LEVEL = 10;
const DIGIPIN_CELL_MAP = new Map<string, readonly [number, number]>(
  DIGIPIN_GRID.flatMap((row, r) => row.map((ch, c) => [ch, [r, c]] as const)),
);

/** A resolved India Post DIGIPIN cell: canonical code, center, bounds, and outline. */
export interface DigipinCellMatch {
  /** Compact 1..10 uppercase DIGIPIN code (`39J49LL8T4`). */
  code: string;
  /** Standard `3-4-3` display format (`39J-49LL-8T4`). */
  displayCode: string;
  /** Precision level (1..10). */
  level: number;
  /** Cell center latitude in signed decimal degrees. */
  lat: number;
  /** Cell center longitude in signed decimal degrees. */
  lon: number;
  /** Cell bounding box `[minLon, minLat, maxLon, maxLat]`. */
  bbox: [number, number, number, number];
  /** Closed polygon ring of `[lon, lat]` positions outlining the cell. */
  boundary: [number, number][];
}

export function formatDigipinDisplay(code: string): string {
  if (code.length <= 3) return code;
  if (code.length <= 7) return `${code.slice(0, 3)}-${code.slice(3)}`;
  return `${code.slice(0, 3)}-${code.slice(3, 7)}-${code.slice(7)}`;
}

/** Encode WGS84 `(lat, lon)` inside official India Post DIGIPIN bounds into Levels 1..10. */
export function encodeDigipin(lat: number, lon: number, level = DIGIPIN_MAX_LEVEL): string | null {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isInteger(level) ||
    level < 1 ||
    level > DIGIPIN_MAX_LEVEL ||
    lat < DIGIPIN_BOUNDS.minLat ||
    lat > DIGIPIN_BOUNDS.maxLat ||
    lon < DIGIPIN_BOUNDS.minLon ||
    lon > DIGIPIN_BOUNDS.maxLon
  ) {
    return null;
  }

  let minLat: number = DIGIPIN_BOUNDS.minLat;
  let maxLat: number = DIGIPIN_BOUNDS.maxLat;
  let minLon: number = DIGIPIN_BOUNDS.minLon;
  let maxLon: number = DIGIPIN_BOUNDS.maxLon;
  let code = "";

  for (let l = 1; l <= level; l += 1) {
    const latDiv = (maxLat - minLat) / 4;
    const lonDiv = (maxLon - minLon) / 4;

    let row = 3;
    let nextMaxLat = maxLat;
    let nextMinLat = maxLat - latDiv;
    for (let r = 0; r < 4; r += 1) {
      if (lat >= nextMinLat && lat <= nextMaxLat) {
        row = r;
        break;
      }
      nextMaxLat = nextMinLat;
      nextMinLat = nextMaxLat - latDiv;
    }

    let col = 3;
    let nextMinLon = minLon;
    let nextMaxLon = minLon + lonDiv;
    for (let c = 0; c < 4; c += 1) {
      if (lon >= nextMinLon && lon <= nextMaxLon) {
        col = c;
        break;
      }
      nextMinLon = nextMaxLon;
      nextMaxLon = nextMinLon + lonDiv;
    }

    code += DIGIPIN_GRID[row][col];
    minLat = nextMinLat;
    maxLat = nextMaxLat;
    minLon = nextMinLon;
    maxLon = nextMaxLon;
  }
  return code;
}

/**
 * Parse a DIGIPIN string into its canonical cell match.
 *
 * When `allowShortUnprefixed` is `false` (default for place search), unprefixed
 * inputs require either a 10-character code (with at least one letter or
 * hyphen/dot separator, never a space-separated coordinate pair) or a
 * hyphen/dot-separated code of length >= 4 containing at least one DIGIPIN
 * letter. Explicit `DIGIPIN:` prefixes (and `?digipin=` URL links) accept
 * Levels 1..10 directly.
 */
export function parseDigipinCell(
  input: string,
  options: { allowShortUnprefixed?: boolean } = {},
): DigipinCellMatch | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const explicitPrefix = /^digipin\s*:\s*/i.test(trimmed);
  let body = explicitPrefix ? trimmed.replace(/^digipin\s*:\s*/i, "").trim() : trimmed;
  if (!body) return null;

  // Reject decimal/space coordinate pairs (e.g. `28 77`, `28.6239 77.23`) unless prefixed.
  if (!explicitPrefix && /^\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/.test(body)) {
    return null;
  }

  body = body.replace(/\./g, "-");
  if (/^-|-$|--/.test(body)) return null;
  if (!/^[23456789CFJKLMPT\s-]+$/i.test(body)) return null;

  const compact = body.replace(/[\s-]+/g, "").toUpperCase();
  if (compact.length < 1 || compact.length > DIGIPIN_MAX_LEVEL) return null;
  for (let i = 0; i < compact.length; i += 1) {
    if (!DIGIPIN_CELL_MAP.has(compact[i])) return null;
  }

  if (!explicitPrefix && !options.allowShortUnprefixed) {
    const hasLetter = /[CFJKLMPT]/.test(compact);
    const hasHardSep = /[-.]/.test(trimmed);
    const hasSpaceSep = /\s/.test(trimmed);
    if (compact.length === DIGIPIN_MAX_LEVEL) {
      if (!hasLetter && !hasHardSep) return null;
    } else if (!(compact.length >= 4 && hasLetter && (hasHardSep || hasSpaceSep))) {
      return null;
    }
  }

  let minLat: number = DIGIPIN_BOUNDS.minLat;
  let maxLat: number = DIGIPIN_BOUNDS.maxLat;
  let minLon: number = DIGIPIN_BOUNDS.minLon;
  let maxLon: number = DIGIPIN_BOUNDS.maxLon;

  for (let i = 0; i < compact.length; i += 1) {
    const cell = DIGIPIN_CELL_MAP.get(compact[i]);
    if (!cell) return null;
    const [row, col] = cell;
    const latDiv = (maxLat - minLat) / 4;
    const lonDiv = (maxLon - minLon) / 4;
    const newMaxLat = maxLat - row * latDiv;
    minLat = newMaxLat - latDiv;
    maxLat = newMaxLat;
    const newMinLon = minLon + col * lonDiv;
    maxLon = newMinLon + lonDiv;
    minLon = newMinLon;
  }

  const bbox: [number, number, number, number] = [minLon, minLat, maxLon, maxLat];
  const boundary: [number, number][] = [
    [minLon, minLat],
    [maxLon, minLat],
    [maxLon, maxLat],
    [minLon, maxLat],
    [minLon, minLat],
  ];

  return {
    code: compact,
    displayCode: formatDigipinDisplay(compact),
    level: compact.length,
    lat: (minLat + maxLat) / 2,
    lon: (minLon + maxLon) / 2,
    bbox,
    boundary,
  };
}
