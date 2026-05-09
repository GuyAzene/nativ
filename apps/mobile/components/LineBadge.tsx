import { View, Text, StyleSheet } from 'react-native';
import {
  getOperatorBrand,
  type OperatorBrand,
} from '@/lib/design/operators';

// Operator-color rendering primitive. Phase 4 of the operator-color
// system. Reads `agency_id` from the catalog (mobile-bundled, see
// lib/design/operators.ts) and the GTFS `route_type` for shape, both
// surfaced server-side per leg/line. Falls back to a neutral grey
// pill when either field is missing or unrecognized.

// Grey fallback for unknown operators or missing agency_id. Same value
// the previous fallbackMeta returned, kept for visual continuity.
const GREY_FALLBACK_BG = '#6b7280';
const GREY_FALLBACK_TEXT = '#0a0a0a';

// Cable car (route_type=5) gets the rail-pill shape but a forced grey
// color until Phase 6 special-transport ships proper handling. The
// catalog has Carmelit and Cable Express entries but they're rare in
// rider-facing surfaces today; treating them as unknown until the
// special-transport phase keeps the UX consistent.
const CABLE_CAR_FORCE_GREY = true;

// ─── Shape helpers ───────────────────────────────────────────────────

export type LineShape = 'rail' | 'bus';

/**
 * Map GTFS route_type to badge shape.
 *
 *   2 (rail)            → rail pill (full radius)
 *   0 (light rail/tram) → rail pill (full radius)
 *   5 (cable car)       → rail pill, forced grey color
 *   3 (bus)             → bus rect (radius 6)
 *   715 (taxi/regional) → bus rect
 *   undefined / other   → bus rect (safest default)
 */
export function shapeForRouteType(rt: number | undefined): LineShape {
  if (rt === 2 || rt === 0 || rt === 5) return 'rail';
  return 'bus';
}

// Whether a route_type forces the grey fallback color regardless of
// catalog entry. Cable car is the only such case in Phase 4.
function forcesGreyFallback(rt: number | undefined): boolean {
  return CABLE_CAR_FORCE_GREY && rt === 5;
}

// ─── Component ───────────────────────────────────────────────────────

type Props = {
  // The displayed pill label — typically the line's GTFS
  // route_short_name. Required so unknown operators still display a
  // meaningful badge.
  route_short_name: string;
  // GTFS agency_id of the operating agency. Drives color via the
  // operators catalog. When undefined (or absent from catalog) the
  // badge falls back to grey.
  agency_id?: string;
  // GTFS route_type. Drives shape (rail-pill vs bus-rect). Defaults
  // to bus when undefined.
  route_type?: number;
  size?: number;
};

export function LineBadge({
  route_short_name,
  agency_id,
  route_type,
  size = 24,
}: Props) {
  const shape = shapeForRouteType(route_type);
  const isRail = shape === 'rail';

  let bg: string;
  let textColor: string;
  if (forcesGreyFallback(route_type)) {
    bg = GREY_FALLBACK_BG;
    textColor = GREY_FALLBACK_TEXT;
  } else {
    const brand: OperatorBrand | null = getOperatorBrand(agency_id);
    bg = brand?.color ?? GREY_FALLBACK_BG;
    textColor = brand?.text_color ?? GREY_FALLBACK_TEXT;
  }

  return (
    <View
      style={[
        styles.base,
        {
          minWidth: size,
          height: size,
          paddingHorizontal: isRail ? 0 : 7,
          borderRadius: isRail ? size / 2 : 6,
          backgroundColor: bg,
        },
      ]}
    >
      <Text
        style={[styles.label, { fontSize: size * 0.46, color: textColor }]}
        numberOfLines={1}
      >
        {route_short_name}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  base: {
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  label: {
    fontWeight: '700',
    letterSpacing: -0.16,
    includeFontPadding: false,
    textAlign: 'center',
  },
});
