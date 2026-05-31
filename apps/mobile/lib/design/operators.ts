// Operator brand catalog — Phase 3 of the operator-color system.
//
// Maps GTFS agency_id → brand identity (color, name, confidence). Phase
// 4 wires LineBadge and the other 5 rendering surfaces (results.tsx,
// trip.tsx, (home)/index.tsx) to call getOperatorBrand and apply the
// returned color. Phase 5 will add a per-device override editor that
// lets the developer tune values live without redeploying.
//
// The catalog covers all 37 agencies in the MoT GTFS feed. Entries
// without a researched brand color are NOT included; their names are
// retained in OPERATOR_NAMES so the Phase 5 override editor can list
// every agency by name and the rendering layer's "unknown agency"
// grey-fallback path handles them at the consumer side.
//
// Single colorway: light mode only. The mobile UI's primary surface
// is dark-themed and the operator pills sit on it directly. No dark/
// light variants — one hex per operator.
//
// Text color is auto-picked per entry for WCAG-AA-class contrast:
// the higher of (white-on-bg) or (black-on-bg) contrast wins. Most
// brand colors land cleanly in either camp; the Superbus deep-blue
// case (#1A4A8C) and Carmelit yellow (#F7B500) are the borderlines —
// both verified by eye to land on the correct side.

// ─── Types ───────────────────────────────────────────────────────────

export type OperatorBrand = {
  agency_id: string;
  name_he: string;
  name_en: string;
  color: string;       // hex, e.g. "#003478"
  text_color: string;  // "#FFFFFF" or "#0A0A0A", auto-picked for WCAG contrast
  // Optional secondary brand color (e.g. Israel Railways red on the
  // navy primary, Electra Afikim blue accent). Reserved for Phase 5+
  // — not consumed by Phase 4 rendering.
  secondary?: string;
  // Sub-brand pointer. When present, this agency's brand is the
  // PARENT's brand (color, secondary). Provided to keep the schema
  // self-documenting; Phase 4 rendering reads .color directly so
  // collapse already happens via the duplicated color value at
  // build time.
  parent_brand?: string;
  confidence: "high" | "medium" | "low";
};

// ─── Internal: WCAG text-contrast picker ─────────────────────────────

type RGB = { r: number; g: number; b: number };

function hexToRgb(hex: string): RGB {
  const m = hex.replace("#", "");
  return {
    r: parseInt(m.slice(0, 2), 16),
    g: parseInt(m.slice(2, 4), 16),
    b: parseInt(m.slice(4, 6), 16),
  };
}

/**
 * WCAG relative luminance for an sRGB color. Used to pick text color
 * (#0a0a0a vs #FFFFFF) for AA-class contrast.
 */
function relativeLuminance({ r, g, b }: RGB): number {
  const channel = (c: number) => {
    const cn = c / 255;
    return cn <= 0.03928 ? cn / 12.92 : Math.pow((cn + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/**
 * Pick the higher-contrast text color for a given background. Compares
 * (white-on-bg) and (black-on-bg) contrast ratios per WCAG 2.x, picks
 * the winner. Returns either #0A0A0A (near-black, less harsh than
 * pure black) or #FFFFFF.
 */
function contrastTextColor(bgHex: string): string {
  const bgL = relativeLuminance(hexToRgb(bgHex));
  const whiteContrast = (1 + 0.05) / (bgL + 0.05);
  const blackContrast = (bgL + 0.05) / (0 + 0.05);
  return whiteContrast >= blackContrast ? "#FFFFFF" : "#0A0A0A";
}

function makeBrand(input: {
  agency_id: string;
  name_he: string;
  name_en: string;
  color: string;
  secondary?: string;
  parent_brand?: string;
  confidence: "high" | "medium" | "low";
}): OperatorBrand {
  const color = input.color.toUpperCase();
  return {
    agency_id: input.agency_id,
    name_he: input.name_he,
    name_en: input.name_en,
    color,
    text_color: contrastTextColor(color),
    ...(input.secondary && { secondary: input.secondary.toUpperCase() }),
    ...(input.parent_brand && { parent_brand: input.parent_brand }),
    confidence: input.confidence,
  };
}

// ─── Catalog ─────────────────────────────────────────────────────────
//
// Entries with a researched color are present here. Entries WITHOUT a
// researched color (confidence 'low' in the source data) are NOT
// included — getOperatorBrand returns null for them and the caller's
// grey fallback fires. Their names are still tracked in OPERATOR_NAMES
// below so the Phase 5 override editor can list every agency in the
// feed regardless of whether it has a brand.
//
// Sub-brands (parent_brand: '...') carry their parent's color value
// duplicated. Rendering reads .color directly so collapse is already
// effective at build time without any runtime resolution.

export const OPERATORS: Record<string, OperatorBrand> = {
  "2": makeBrand({
    agency_id: "2",
    name_he: "רכבת ישראל",
    name_en: "Israel Railways",
    color: "#21236A",
    secondary: "#E2231A",
    confidence: "high",
  }),
  "3": makeBrand({
    agency_id: "3",
    name_he: "אגד",
    name_en: "Egged",
    color: "#008C3F",
    confidence: "high",
  }),
  "4": makeBrand({
    agency_id: "4",
    name_he: "אלקטרה אפיקים תחבורה",
    name_en: "Electra Afikim Transport",
    color: "#9ACA3C",
    secondary: "#0081C5",
    confidence: "high",
    parent_brand: "25",
  }),
  "5": makeBrand({
    agency_id: "5",
    name_he: "דן",
    name_en: "Dan",
    color: "#003478",
    confidence: "high",
  }),
  "6": makeBrand({
    agency_id: "6",
    name_he: "ש.א.מ",
    name_en: "UNBS Nazareth",
    color: "#E30613",
    confidence: "medium",
  }),
  "7": makeBrand({
    agency_id: "7",
    name_he: "נסיעות ותיירות",
    name_en: "NTT Buses",
    color: "#1B75BB",
    confidence: "medium",
  }),
  "8": makeBrand({
    agency_id: "8",
    name_he: "גי.בי.טורס",
    name_en: "GB Tours",
    color: "#003F87",
    confidence: "medium",
  }),
  // 10 — Eilot Regional Council — no researched color, OPERATORS skips.
  "14": makeBrand({
    agency_id: "14",
    name_he: "נתיב אקספרס",
    name_en: "Nateev Express",
    color: "#F7941D",
    confidence: "high",
  }),
  "15": makeBrand({
    agency_id: "15",
    name_he: "מטרופולין",
    name_en: "Metropoline",
    color: "#F7941D",
    confidence: "high",
  }),
  "16": makeBrand({
    agency_id: "16",
    name_he: "סופרבוס",
    name_en: "Superbus",
    color: "#1A4A8C",
    confidence: "high",
  }),
  "18": makeBrand({
    agency_id: "18",
    name_he: "קווים",
    name_en: "Kavim",
    color: "#00A0DF",
    confidence: "high",
  }),
  "20": makeBrand({
    agency_id: "20",
    name_he: "כרמלית",
    name_en: "Carmelit",
    color: "#F7B500",
    confidence: "high",
  }),
  "21": makeBrand({
    agency_id: "21",
    name_he: "כפיר",
    name_en: "Cfir / Jerusalem Light Rail",
    color: "#E30613",
    confidence: "high",
  }),
  "22": makeBrand({
    agency_id: "22",
    name_he: "תבל",
    name_en: "Tevel / TLV Red Line",
    color: "#E30613",
    confidence: "high",
  }),
  "23": makeBrand({
    agency_id: "23",
    name_he: "גלים",
    name_en: "Galim",
    color: "#00A6E2",
    confidence: "low",
  }),
  // 24 — Golan Regional Council — no researched color.
  "25": makeBrand({
    agency_id: "25",
    name_he: "אלקטרה אפיקים",
    name_en: "Electra Afikim",
    color: "#9ACA3C",
    secondary: "#0081C5",
    confidence: "high",
  }),
  "31": makeBrand({
    agency_id: "31",
    name_he: "דן בדרום",
    name_en: "Dan Badarom",
    color: "#003478",
    confidence: "high",
    parent_brand: "5",
  }),
  "32": makeBrand({
    agency_id: "32",
    name_he: "דן באר שבע",
    name_en: "Dan Beer Sheva",
    color: "#003478",
    confidence: "high",
    parent_brand: "5",
  }),
  "33": makeBrand({
    agency_id: "33",
    name_he: "כבל אקספרס",
    name_en: "Cable Express",
    color: "#F7941D",
    confidence: "medium",
    parent_brand: "14",
  }),
  "34": makeBrand({
    agency_id: "34",
    name_he: "תנופה",
    name_en: "Tnufa",
    color: "#00A6E2",
    confidence: "medium",
  }),
  "35": makeBrand({
    agency_id: "35",
    name_he: "בית שמש אקספרס",
    name_en: "Beit Shemesh Express",
    color: "#F7941D",
    confidence: "high",
    parent_brand: "14",
  }),
  "37": makeBrand({
    agency_id: "37",
    name_he: "אקסטרה",
    name_en: "Extra",
    color: "#8E2C8B",
    confidence: "medium",
  }),
  "38": makeBrand({
    agency_id: "38",
    name_he: "אקסטרה ירושלים",
    name_en: "Extra Jerusalem",
    color: "#8E2C8B",
    confidence: "medium",
    parent_brand: "37",
  }),
  "39": makeBrand({
    agency_id: "39",
    name_he: "דן נתיבים בעמ",
    name_en: "Dan Netivim",
    color: "#003478",
    confidence: "medium",
    parent_brand: "5",
  }),
  "40": makeBrand({
    agency_id: "40",
    name_he: "יונייטד טורס",
    name_en: "United Tours",
    color: "#003F87",
    confidence: "medium",
  }),
  // 42, 44, 45, 49, 50, 51 — East Jerusalem bus unions — no researched
  // colors. Listed in OPERATOR_NAMES.
  "91": makeBrand({
    agency_id: "91",
    name_he: "מוניות מטרו קו",
    name_en: "Metro-Kav Taxis",
    color: "#ED1C24",
    confidence: "medium",
  }),
  // 97, 98 — taxi services — no researched colors.
  "135": makeBrand({
    agency_id: "135",
    name_he: "דרך אגד עוטף ירושלים",
    name_en: "Egged Otef Yerushalayim",
    color: "#008C3F",
    confidence: "high",
    parent_brand: "3",
  }),
};

// ─── All 37 agency names (for Phase 5 override editor + diagnostics) ──
//
// Includes every agency in the MoT feed regardless of whether OPERATORS
// has an entry. Lets the override editor list everything by name; the
// editor can show a "no default — set a color to apply" hint for names
// that lack an OPERATORS entry.

export const OPERATOR_NAMES: Record<
  string,
  { name_he: string; name_en: string; in_catalog: boolean }
> = {
  "2": { name_he: "רכבת ישראל", name_en: "Israel Railways", in_catalog: true },
  "3": { name_he: "אגד", name_en: "Egged", in_catalog: true },
  "4": {
    name_he: "אלקטרה אפיקים תחבורה",
    name_en: "Electra Afikim Transport",
    in_catalog: true,
  },
  "5": { name_he: "דן", name_en: "Dan", in_catalog: true },
  "6": { name_he: "ש.א.מ", name_en: "UNBS Nazareth", in_catalog: true },
  "7": { name_he: "נסיעות ותיירות", name_en: "NTT Buses", in_catalog: true },
  "8": { name_he: "גי.בי.טורס", name_en: "GB Tours", in_catalog: true },
  "10": {
    name_he: "מועצה אזורית אילות",
    name_en: "Eilot Regional Council",
    in_catalog: false,
  },
  "14": { name_he: "נתיב אקספרס", name_en: "Nateev Express", in_catalog: true },
  "15": { name_he: "מטרופולין", name_en: "Metropoline", in_catalog: true },
  "16": { name_he: "סופרבוס", name_en: "Superbus", in_catalog: true },
  "18": { name_he: "קווים", name_en: "Kavim", in_catalog: true },
  "20": { name_he: "כרמלית", name_en: "Carmelit", in_catalog: true },
  "21": {
    name_he: "כפיר",
    name_en: "Cfir / Jerusalem Light Rail",
    in_catalog: true,
  },
  "22": {
    name_he: "תבל",
    name_en: "Tevel / TLV Red Line",
    in_catalog: true,
  },
  "23": { name_he: "גלים", name_en: "Galim", in_catalog: true },
  "24": {
    name_he: "מועצה אזורית גולן",
    name_en: "Golan Regional Council",
    in_catalog: false,
  },
  "25": {
    name_he: "אלקטרה אפיקים",
    name_en: "Electra Afikim",
    in_catalog: true,
  },
  "31": { name_he: "דן בדרום", name_en: "Dan Badarom", in_catalog: true },
  "32": { name_he: "דן באר שבע", name_en: "Dan Beer Sheva", in_catalog: true },
  "33": { name_he: "כבל אקספרס", name_en: "Cable Express", in_catalog: true },
  "34": { name_he: "תנופה", name_en: "Tnufa", in_catalog: true },
  "35": {
    name_he: "בית שמש אקספרס",
    name_en: "Beit Shemesh Express",
    in_catalog: true,
  },
  "37": { name_he: "אקסטרה", name_en: "Extra", in_catalog: true },
  "38": {
    name_he: "אקסטרה ירושלים",
    name_en: "Extra Jerusalem",
    in_catalog: true,
  },
  "39": {
    name_he: "דן נתיבים בעמ",
    name_en: "Dan Netivim",
    in_catalog: true,
  },
  "40": { name_he: "יונייטד טורס", name_en: "United Tours", in_catalog: true },
  "42": {
    name_he: "ירושלים-רמאללה איחוד",
    name_en: "Jerusalem-Ramallah Union",
    in_catalog: false,
  },
  "44": {
    name_he: "ירושלים-אבו-תור-ענאתא איחוד",
    name_en: "Abu Tor-Anata Union",
    in_catalog: false,
  },
  "45": {
    name_he: "ירושלים-אלווסט איחוד",
    name_en: "Al-Wast Union",
    in_catalog: false,
  },
  "49": {
    name_he: "ירושלים - עיסאוויה מחנה שעפאט איחוד",
    name_en: "Issawiya-Shuafat Union",
    in_catalog: false,
  },
  "50": {
    name_he: "ירושלים-דרום איחוד",
    name_en: "Jerusalem South Union",
    in_catalog: false,
  },
  "51": {
    name_he: "ירושלים-צור באהר איחוד",
    name_en: "Sur Bahir Union",
    in_catalog: false,
  },
  "91": {
    name_he: "מוניות מטרו קו",
    name_en: "Metro-Kav Taxis",
    in_catalog: true,
  },
  "97": {
    name_he: "אודליה מוניות בעמ",
    name_en: "Odelia Taxis",
    in_catalog: false,
  },
  "98": {
    name_he: "מוניות רב קווית 4-5",
    name_en: "Multi-Line Taxis",
    in_catalog: false,
  },
  "135": {
    name_he: "דרך אגד עוטף ירושלים",
    name_en: "Egged Otef Yerushalayim",
    in_catalog: true,
  },
};

// ─── Public API ──────────────────────────────────────────────────────

/**
 * Look up an operator's brand by GTFS agency_id. Returns null when the
 * agency_id is missing or absent from the catalog (caller renders the
 * grey fallback).
 *
 * For sub-brands (parent_brand set), the returned brand carries the
 * parent's color values directly — Phase 4 rendering doesn't need to
 * resolve through parent_brand at runtime. The duplicated values are
 * the source of truth for visual rendering.
 */
export function getOperatorBrand(
  agency_id: string | undefined,
): OperatorBrand | null {
  if (!agency_id) return null;
  return OPERATORS[agency_id] ?? null;
}
