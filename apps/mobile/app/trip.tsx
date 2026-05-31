import { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import Svg, { Circle, Defs, Path, Pattern, Rect } from 'react-native-svg';
import {
  colors,
  radii,
  spacing,
  typography,
} from '@/lib/design';
import { getOperatorBrand } from '@/lib/design/operators';
import { LineBadge } from '@/components/LineBadge';
import { ModeIcon } from '@/components/ModeIcon';
import { IsraelRailLogo } from '@/components/icons/IsraelRailLogo';
import { delayMinutes, formatDelay, formatDuration, formatTime } from '@/lib/format';
import { LiveDot } from '@/components/LiveDot';
import type { IntermediateStop, Itinerary, PlanLeg } from '@/lib/api';

// ─── Row model ───────────────────────────────────────────────────────
//
// MOTIS gives us a flat list of legs (walks + transit). The screen
// frames the journey with synthesised endpoint rows at top and bottom,
// so the timeline reads as: origin → walk → ride → walk → ride → walk →
// destination, even though MOTIS only returns the middle five.

type EndpointTag = 'now' | 'arrive';

type TimelineRow =
  | {
      kind: 'endpoint';
      label: string;
      time: string;
      tag: EndpointTag;
    }
  | {
      kind: 'walk';
      minutes: number;
      distanceM?: number;
      to?: string;
    }
  | {
      kind: 'transit';
      line: string | undefined;
      mode: string;
      // GTFS operator + route_type from the leg (server-enriched in
      // PlanLeg). Drive operator-color rendering on the leg badge,
      // ALSO picker, and timeline accent. The ALSO picker uses this
      // primary leg's agency_id as a best-effort color for alternates
      // — alternates on the same leg almost always share corridor +
      // operator. Per-alternate agency_id would require a bigger
      // server-side enrichment (alternate_lines as full LineInfo
      // objects); deferred from Phase 4 scope.
      agency_id?: string;
      route_type?: number;
      headsign?: string;
      boardStop: string;
      boardTime: string;
      alightStop: string;
      alightTime: string;
      minutes: number;
      // Realtime (from MOTIS GTFS-RT). When realtime, board/alight times
      // are live predictions; the delays (live minus scheduled, minutes)
      // drive the "X min late" label. Unset on scheduled-only legs.
      realtime?: boolean;
      boardDelay?: number | null;
      alightDelay?: number | null;
      stops: IntermediateStop[];
      // Other lines that physically serve this same (board → alight)
      // hop. Filtered to "presentable" entries (short codes / known
      // palette) so we don't try to render the long polluted rail
      // route_long_name as a pill.
      alternates: string[];
      // Subset of alternates that came from server enrichment
      // (slot.lines[i].source === 'enriched'). The ALSO picker
      // disables tap on these — they indicate "this line also
      // operates here" but lack a specific upcoming variant for
      // the rider to navigate to. Empty when no enrichment fired
      // for this slot OR on the v1 emergency-rollback path.
      enrichedAlternates: Set<string>;
      // Per-line agency_id and route_type lookup. Drives operator
      // color + shape per ALSO chip, and for the primary badge when
      // selectedLine differs from the leg's primary route_short_name
      // (rider tapped an alternate). Falls back to leg-level agency
      // when the lookup is empty (legacy bundles, walk legs).
      lineAgency: Record<string, string>;
      lineRouteType: Record<string, number>;
      // Per-line headsign lookup. Drives the destination text shown
      // next to the line badge so it follows the rider's selected
      // line (tapping ALSO chip "24" updates the destination from
      // the primary 126's headsign to 24's). Falls back to the leg's
      // primary headsign when the per-line value is missing (legacy
      // bundles, enriched lines that lacked a window-relevant trip).
      lineHeadsign: Record<string, string | null>;
    };

function buildRows(
  itinerary: Itinerary,
  fromLabel: string,
  toLabel: string,
  // Per-leg line union from the card's transit_slots (v2) or the
  // mobile-side aggregator (v1). When provided, this is the
  // authoritative line union for the ALSO picker. When absent (e.g.
  // an older bundle that didn't pass it), falls back to
  // leg.alternate_lines so the ALSO picker still surfaces something.
  linesByLeg?: string[][],
  // Per-leg subset of linesByLeg that came from server enrichment.
  // Drives the disable-tap behavior in the ALSO picker.
  enrichedLinesByLeg?: string[][],
  // Per-leg map: route_short_name -> agency_id. Drives operator
  // color per chip in the ALSO picker, and primary badge color
  // when the rider taps an alternate.
  lineAgencyByLeg?: Record<string, string>[],
  lineRouteTypeByLeg?: Record<string, number>[],
  // Per-leg map: route_short_name -> headsign. Drives per-line
  // destination text in the trip-detail header. Mirrors the agency
  // / route_type maps' shape; missing entries fall back to the
  // leg's leg-level headsign.
  lineHeadsignByLeg?: Record<string, string | null>[],
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  rows.push({
    kind: 'endpoint',
    label: fromLabel,
    time: formatTime(itinerary.start_time),
    tag: 'now',
  });
  itinerary.legs.forEach((leg, legIdx) => {
    if (leg.mode.toUpperCase() === 'WALK') {
      rows.push({
        kind: 'walk',
        // Round but never lower than 1 — even a few-second walk reads
        // as "Walk 1 min" rather than "Walk 0 min".
        minutes: Math.max(1, Math.round(leg.duration_seconds / 60)),
        distanceM: leg.distance_m,
        to: leg.to.name,
      });
    } else {
      // Prefer the explicit linesByLeg union (set up at navigation
      // time from card.transit_slots); fall back to the leg's
      // alternate_lines if the caller didn't pass linesByLeg. Either
      // way, filter out the primary line and any unpresentable
      // entries (e.g. the long Hebrew route_long_name MOTIS surfaces
      // for rail legs that have an empty short_name).
      const linesUnion =
        linesByLeg?.[legIdx] ?? leg.alternate_lines ?? [];
      const alts = linesUnion.filter(
        (l) => l !== leg.route_short_name && isPresentableLine(l),
      );
      // Build the enriched-alternates Set from the parallel array.
      // Filter to only short_names that actually appear in alts — a
      // defensive guard against shape drift between linesByLeg and
      // enrichedLinesByLeg. Empty when not provided (legacy bundle
      // shape or v1 path).
      const enrichedAltsArr = enrichedLinesByLeg?.[legIdx] ?? [];
      const enrichedAlternates = new Set(
        enrichedAltsArr.filter((l) => alts.includes(l)),
      );
      const lineAgency = lineAgencyByLeg?.[legIdx] ?? {};
      const lineRouteType = lineRouteTypeByLeg?.[legIdx] ?? {};
      const lineHeadsign = lineHeadsignByLeg?.[legIdx] ?? {};
      rows.push({
        kind: 'transit',
        line: leg.route_short_name,
        mode: leg.mode,
        agency_id: leg.agency_id,
        route_type: leg.route_type,
        lineAgency,
        lineRouteType,
        lineHeadsign,
        // For rail-like modes the headsign and route_long_name are
        // both polluted with the long origin<->dest route descriptor.
        // Skip them; the destination is rendered separately from the
        // (clean) alight stop name.
        headsign: isRailMode(leg.mode)
          ? undefined
          : leg.headsign ?? leg.route_long_name ?? undefined,
        boardStop: leg.from.name,
        boardTime: formatTime(leg.start_time),
        alightStop: leg.to.name,
        alightTime: formatTime(leg.end_time),
        minutes: Math.max(1, Math.round(leg.duration_seconds / 60)),
        realtime: leg.realtime === true,
        boardDelay: delayMinutes(leg.scheduled_start_time, leg.start_time),
        alightDelay: delayMinutes(leg.scheduled_end_time, leg.end_time),
        stops: leg.intermediate_stops ?? [],
        alternates: alts,
        enrichedAlternates,
      });
    }
  });
  rows.push({
    kind: 'endpoint',
    label: toLabel,
    time: formatTime(itinerary.end_time),
    tag: 'arrive',
  });
  return rows;
}

// Timeline accent / intermediate-stop dot color. Driven by the leg's
// operator (agency_id) — falls back to the generic accent color for
// legs without resolved agency (synth legs, sync skew, unknown
// operators).
function transitColor(agency_id: string | undefined): string {
  return getOperatorBrand(agency_id)?.color ?? colors.accent;
}

function formatDistance(m: number | undefined): string | null {
  if (!m) return null;
  if (m < 1000) return `${Math.round(m)}m`;
  return `${(m / 1000).toFixed(1)}km`;
}

// MoT rail routes have empty route_short_name and a long route_long_name
// that MOTIS surfaces in its place — values like
// "הרצליה-הרצליה<->ירושלים/יצחק נבון-ירושלים". Pill-rendering those is
// what breaks the trip card. A line value is presentable as a badge
// only if it's short enough to fit (route numbers are 1-4 digits + an
// optional letter).
function isPresentableLine(line: string): boolean {
  return line.length <= 6;
}

function isRailMode(mode: string): boolean {
  const m = mode.toUpperCase();
  return (
    m === 'RAIL' ||
    m === 'REGIONAL_RAIL' ||
    m === 'TRAIN' ||
    m === 'SUBWAY' ||
    m === 'TRAM' ||
    m === 'LIGHT_RAIL'
  );
}

// Mode-string → glyph kind. Used as the FALLBACK rendering path for
// transit legs that have no presentable route_short_name (typically
// rail with the long Hebrew descriptive name MOTIS surfaces). Stays
// here as the leg-level mode dispatch; LineInfo-driven shape (per
// route_type) lives in shapeForRouteType inside LineBadge.
function glyphKindForMode(mode: string): 'bus' | 'rail' | 'lightRail' {
  const m = mode.toUpperCase();
  if (m === 'RAIL' || m === 'REGIONAL_RAIL' || m === 'TRAIN' || m === 'SUBWAY') {
    return 'rail';
  }
  if (m === 'TRAM' || m === 'LIGHT_RAIL') return 'lightRail';
  return 'bus';
}

// ─── Screen ──────────────────────────────────────────────────────────

export default function TripScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { data, fromLabel, toLabel } = useLocalSearchParams<{
    data: string;
    fromLabel?: string;
    toLabel?: string;
  }>();

  // Data param is one of:
  //   - { rep: Itinerary; linesByLeg: string[][];
  //       enrichedLinesByLeg?: string[][] }
  //     — current shape emitted by results.tsx. linesByLeg carries
  //     the per-leg full line union for the ALSO picker;
  //     enrichedLinesByLeg flags which entries came from server
  //     enrichment (tap-disabled in the ALSO row).
  //   - Itinerary — legacy shape (older bundles, fallback)
  // Try the wrapped shape first; fall back to raw itinerary.
  const parsed = useMemo<{
    itinerary: Itinerary | null;
    linesByLeg: string[][] | undefined;
    enrichedLinesByLeg: string[][] | undefined;
    lineAgencyByLeg: Record<string, string>[] | undefined;
    lineRouteTypeByLeg: Record<string, number>[] | undefined;
    lineHeadsignByLeg: Record<string, string | null>[] | undefined;
  }>(() => {
    if (!data) {
      return {
        itinerary: null,
        linesByLeg: undefined,
        enrichedLinesByLeg: undefined,
        lineAgencyByLeg: undefined,
        lineRouteTypeByLeg: undefined,
        lineHeadsignByLeg: undefined,
      };
    }
    try {
      const obj = JSON.parse(data) as
        | {
            rep: Itinerary;
            linesByLeg?: string[][];
            enrichedLinesByLeg?: string[][];
            lineAgencyByLeg?: Record<string, string>[];
            lineRouteTypeByLeg?: Record<string, number>[];
            lineHeadsignByLeg?: Record<string, string | null>[];
          }
        | Itinerary;
      if (obj && typeof obj === 'object' && 'rep' in obj) {
        return {
          itinerary: obj.rep,
          linesByLeg: obj.linesByLeg,
          enrichedLinesByLeg: obj.enrichedLinesByLeg,
          lineAgencyByLeg: obj.lineAgencyByLeg,
          lineRouteTypeByLeg: obj.lineRouteTypeByLeg,
          lineHeadsignByLeg: obj.lineHeadsignByLeg,
        };
      }
      return {
        itinerary: obj as Itinerary,
        linesByLeg: undefined,
        enrichedLinesByLeg: undefined,
        lineAgencyByLeg: undefined,
        lineRouteTypeByLeg: undefined,
        lineHeadsignByLeg: undefined,
      };
    } catch {
      return {
        itinerary: null,
        linesByLeg: undefined,
        enrichedLinesByLeg: undefined,
        lineAgencyByLeg: undefined,
        lineRouteTypeByLeg: undefined,
        lineHeadsignByLeg: undefined,
      };
    }
  }, [data]);
  const itinerary = parsed.itinerary;

  const [mapOpen, setMapOpen] = useState(true);

  if (!itinerary) {
    return (
      <View style={[styles.root, { paddingTop: insets.top }]}>
        <Header onBack={() => router.back()} />
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>Trip data missing.</Text>
        </View>
      </View>
    );
  }

  const fromName = fromLabel ?? itinerary.legs[0]?.from.name ?? 'Origin';
  const toName =
    toLabel ?? itinerary.legs[itinerary.legs.length - 1]?.to.name ?? 'Destination';
  const rows = buildRows(
    itinerary,
    fromName,
    toName,
    parsed.linesByLeg,
    parsed.enrichedLinesByLeg,
    parsed.lineAgencyByLeg,
    parsed.lineRouteTypeByLeg,
    parsed.lineHeadsignByLeg,
  );
  const totalDur = formatDuration(itinerary.duration_seconds);
  const arrival = formatTime(itinerary.end_time);
  const xfers = itinerary.transfers;

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <View style={styles.headerTop}>
          <Pressable
            onPress={() => router.back()}
            hitSlop={12}
            style={({ pressed }) => [
              styles.headerIconBtn,
              pressed && { opacity: 0.6 },
            ]}
          >
            <BackIcon />
          </Pressable>
          <View style={styles.headerSummary}>
            <Text style={styles.routeText} numberOfLines={1}>
              {fromName} → {toName}
            </Text>
            <View style={styles.durationRow}>
              <Text style={styles.duration}>{totalDur}</Text>
              <Text style={styles.arrive}>arrive {arrival}</Text>
              {xfers > 0 && (
                <Text style={styles.transfersDim}>
                  · {xfers} transfer{xfers > 1 ? 's' : ''}
                </Text>
              )}
            </View>
          </View>
          <Pressable
            hitSlop={8}
            style={({ pressed }) => [
              styles.headerIconBtn,
              pressed && { opacity: 0.6 },
            ]}
          >
            <DotsIcon />
          </Pressable>
        </View>

        {mapOpen && <RouteMiniMap rows={rows} />}

        <Pressable
          onPress={() => setMapOpen(!mapOpen)}
          style={({ pressed }) => [
            styles.mapToggle,
            pressed && { opacity: 0.6 },
          ]}
        >
          <Text style={styles.mapToggleText}>
            {mapOpen ? 'HIDE MAP ▴' : 'SHOW MAP ▾'}
          </Text>
        </Pressable>
      </View>

      <ScrollView
        style={styles.body}
        contentContainerStyle={[
          styles.bodyContent,
          { paddingBottom: insets.bottom + 120 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <Timeline rows={rows} />
      </ScrollView>

      <View
        style={[
          styles.bottomBar,
          { paddingBottom: insets.bottom + spacing.lg },
        ]}
      >
        <Pressable
          style={({ pressed }) => [
            styles.startBtn,
            pressed && { opacity: 0.85 },
          ]}
        >
          <Text style={styles.startBtnText}>Start trip</Text>
        </Pressable>
        <Pressable
          style={({ pressed }) => [
            styles.iconChip,
            pressed && { opacity: 0.7 },
          ]}
        >
          <BookmarkIcon />
        </Pressable>
        <Pressable
          style={({ pressed }) => [
            styles.iconChip,
            pressed && { opacity: 0.7 },
          ]}
        >
          <ShareIcon />
        </Pressable>
      </View>
    </View>
  );
}

// ─── Header (used only for the error path) ───────────────────────────

function Header({ onBack }: { onBack: () => void }) {
  return (
    <View style={styles.headerTop}>
      <Pressable
        onPress={onBack}
        hitSlop={12}
        style={({ pressed }) => [
          styles.headerIconBtn,
          pressed && { opacity: 0.6 },
        ]}
      >
        <BackIcon />
      </Pressable>
      <View style={{ flex: 1 }} />
      <View style={styles.headerIconBtn} />
    </View>
  );
}

// ─── Mini-map placeholder ────────────────────────────────────────────
//
// Drawn as a stylised horizontal route — origin on the left, destination
// on the right, leg segments laid out by relative duration, walks
// dashed, transit segments coloured by line. Intentionally simple
// because there's no real map yet; the panel just hints at the shape
// of the trip.

function RouteMiniMap({ rows }: { rows: TimelineRow[] }) {
  // Anything other than the synthesised endpoints contributes a segment.
  const segments = rows.filter(
    (r): r is Exclude<TimelineRow, { kind: 'endpoint' }> => r.kind !== 'endpoint',
  );
  const totalMinutes =
    segments.reduce((s, l) => s + (l.minutes || 5), 0) || 1;

  let acc = 0;
  return (
    <View style={styles.miniMap}>
      <Svg
        width="100%"
        height="100%"
        viewBox="0 0 360 120"
        preserveAspectRatio="none"
      >
        <Defs>
          <Pattern
            id="dgrid"
            width={20}
            height={20}
            patternUnits="userSpaceOnUse"
          >
            <Path
              d="M20 0 L0 0 L0 20"
              fill="none"
              stroke="rgba(255,255,255,0.04)"
              strokeWidth={1}
            />
          </Pattern>
        </Defs>
        <Rect width={360} height={120} fill="url(#dgrid)" />
        {segments.map((seg, i) => {
          const startX = 30 + (acc / totalMinutes) * 300;
          acc += seg.minutes || 5;
          const endX = 30 + (acc / totalMinutes) * 300;
          const yMid = 60 + Math.sin(i * 1.3) * 18;
          const yStart = i === 0 ? 60 : 60 + Math.sin((i - 1) * 1.3) * 18;
          const yEnd =
            i === segments.length - 1 ? 60 : 60 + Math.sin(i * 1.3) * 18;
          const isWalk = seg.kind === 'walk';
          const color = isWalk
            ? colors.textMute
            : transitColor(seg.agency_id);
          return (
            <Path
              key={i}
              d={`M ${startX} ${yStart} Q ${(startX + endX) / 2} ${yMid - 25} ${endX} ${yEnd}`}
              stroke={color}
              strokeWidth={3}
              fill="none"
              strokeLinecap="round"
              strokeDasharray={isWalk ? '3 4' : undefined}
            />
          );
        })}
        <Circle
          cx={30}
          cy={60}
          r={6}
          fill={colors.bg}
          stroke={colors.text}
          strokeWidth={2.5}
        />
        <Circle
          cx={330}
          cy={60}
          r={6}
          fill={colors.accent}
          stroke={colors.bg}
          strokeWidth={2.5}
        />
      </Svg>
      <Text style={styles.miniMapLabelLeft}>NOW</Text>
      <Text style={styles.miniMapLabelRight}>ARRIVE</Text>
    </View>
  );
}

// ─── Timeline ────────────────────────────────────────────────────────

function Timeline({ rows }: { rows: TimelineRow[] }) {
  return (
    <View>
      {rows.map((row, i) => (
        <RowView key={i} row={row} isLast={i === rows.length - 1} />
      ))}
    </View>
  );
}

function RowView({ row, isLast }: { row: TimelineRow; isLast: boolean }) {
  const color =
    row.kind === 'transit' ? transitColor(row.agency_id) : colors.textMute;

  return (
    <View style={styles.timelineRow}>
      {/* Spine: dot + connector going down to the next row. */}
      <View style={styles.spine}>
        {!isLast && (
          <View
            style={[
              styles.spineConnector,
              {
                top: row.kind === 'endpoint' ? 14 : 0,
                left: row.kind === 'transit' ? 9 : 10,
                width: row.kind === 'transit' ? 4 : 2,
                backgroundColor: color,
                opacity: row.kind === 'walk' ? 0.65 : 1,
              },
            ]}
          />
        )}
        <View
          style={[
            styles.spineDot,
            {
              backgroundColor: row.kind === 'endpoint' ? color : colors.bg,
              borderColor: color,
            },
          ]}
        />
      </View>

      {/* Body: kind-specific content. */}
      <View
        style={[
          styles.rowBody,
          { paddingBottom: isLast ? 0 : spacing.lg },
        ]}
      >
        {row.kind === 'endpoint' && <EndpointBody row={row} />}
        {row.kind === 'walk' && <WalkBody row={row} />}
        {row.kind === 'transit' && <TransitBody row={row} />}
      </View>
    </View>
  );
}

function EndpointBody({
  row,
}: {
  row: Extract<TimelineRow, { kind: 'endpoint' }>;
}) {
  return (
    <View>
      <Text style={styles.endpointLabel} numberOfLines={2}>
        {row.label}
      </Text>
      <Text style={styles.endpointTime}>
        {row.time} · {row.tag}
      </Text>
    </View>
  );
}

function WalkBody({
  row,
}: {
  row: Extract<TimelineRow, { kind: 'walk' }>;
}) {
  const dist = formatDistance(row.distanceM);
  return (
    <View style={styles.walkRow}>
      <View style={styles.walkHeading}>
        <WalkIcon />
        <Text style={styles.walkPrimary}>Walk {row.minutes} min</Text>
        {dist && <Text style={styles.walkSecondary}>· {dist}</Text>}
      </View>
      {row.to && (
        <Text style={styles.walkDestination} numberOfLines={1}>
          to {row.to}
        </Text>
      )}
    </View>
  );
}

function TransitBody({
  row,
}: {
  row: Extract<TimelineRow, { kind: 'transit' }>;
}) {
  // Picked + alternates, deduped, in display order. The currently
  // "selected" line is what the primary badge + spine color reflect.
  // Default to the picked line; user can tap an alternate to switch.
  // Stops list isn't refetched — alternates that physically serve the
  // same (board, alight) hop almost always share the corridor's stop
  // pattern, so the picked trip's stops are a good approximation.
  const allLines = useMemo(() => {
    const out: string[] = [];
    if (row.line && isPresentableLine(row.line)) out.push(row.line);
    for (const a of row.alternates) {
      if (!out.includes(a)) out.push(a);
    }
    return out;
  }, [row.line, row.alternates]);
  const initialSelected =
    row.line && isPresentableLine(row.line)
      ? row.line
      : allLines[0] ?? null;
  const [selectedLine, setSelectedLine] = useState<string | null>(
    initialSelected,
  );
  // Per-line agency / route_type lookups. Each ALSO chip + the
  // primary badge use the agency of whatever line is *currently*
  // showing (primary = selectedLine, ALSO = the chip's own line).
  // Falls back to the leg's primary agency when the per-line lookup
  // is empty (legacy bundle shape, walk legs that shouldn't reach
  // here, or any line not present in the slot's lines map).
  const agencyForLine = (l: string) =>
    row.lineAgency[l] ?? row.agency_id;
  const routeTypeForLine = (l: string) =>
    row.lineRouteType[l] ?? row.route_type;
  // Per-line headsign lookup. The `in` check distinguishes "we have
  // a per-line entry but it's null/empty" (don't fall back, the
  // server told us this line has no in-window headsign) from "we
  // don't have a per-line entry" (legacy bundle, fall back to the
  // leg-level headsign so we still render something useful).
  const headsignForLine = (l: string): string | undefined => {
    if (l in row.lineHeadsign) {
      return row.lineHeadsign[l] ?? undefined;
    }
    return row.headsign;
  };
  // Timeline accent + intermediate-stop dot follow the SELECTED line's
  // operator color. When the rider taps an alternate, the dot shifts
  // to that operator too — every visible representation of the
  // selected line stays consistent in color.
  const selectedAgency = selectedLine
    ? agencyForLine(selectedLine)
    : row.agency_id;
  const selectedRouteType = selectedLine
    ? routeTypeForLine(selectedLine)
    : row.route_type;
  const dotColor = transitColor(selectedAgency);
  // Destination text mirrors the badge: tapping an ALSO chip switches
  // the headsign too, so "126 → תל אביב יפו" becomes "24 → רמת השרון"
  // when the rider picks 24. Rail keeps using the alight-stop name
  // (rail headsigns are the polluted long route_long_name).
  const selectedHeadsign = selectedLine
    ? headsignForLine(selectedLine)
    : row.headsign;
  const headsignText = isRailMode(row.mode)
    ? row.alightStop // for rail, the destination station IS the headsign
    : parseBusHeadsign(selectedHeadsign);

  return (
    <View style={styles.transitCard}>
      <View style={styles.transitHeader}>
        {selectedLine ? (
          <LineBadge
            route_short_name={selectedLine}
            agency_id={selectedAgency}
            route_type={selectedRouteType}
            size={26}
          />
        ) : (
          <RailModeBadge mode={row.mode} />
        )}
        <Text style={styles.transitArrow}>→</Text>
        <Text style={styles.transitHeadsign} numberOfLines={1}>
          {headsignText}
        </Text>
        {row.realtime && <LiveDot size={7} />}
      </View>

      {allLines.length > 1 && (
        <View style={styles.alternatesRow}>
          <Text style={styles.alternatesLabel}>Also</Text>
          {allLines.map((l) => {
            const isSelected = l === selectedLine;
            // All chips are tappable. Tapping just calls
            // setSelectedLine — no navigation, no MOTIS-variant
            // dependency. Enriched lines (slot.lines[i].source ===
            // 'enriched') are still tracked via row.enrichedAlternates
            // for future use (e.g. a "+next departure HH:MM" hint
            // would differentiate enriched from MOTIS lines), but
            // the data flag is preserved without gating
            // interactivity.
            //
            // Per-line operator color: each chip carries its own
            // agency_id from slot.lines (Phase 2 server data). Fixes
            // the Phase 4 compromise where every chip inherited the
            // primary leg's agency, miscoloring Dan lines (25, 125)
            // on Metropoline-primary cards (24, 126) and vice versa.
            return (
              <Pressable
                key={l}
                onPress={() => setSelectedLine(l)}
                style={({ pressed }) => [
                  styles.alternateChip,
                  isSelected && styles.alternateChipSelected,
                  pressed && { opacity: 0.7 },
                ]}
              >
                <LineBadge
                  route_short_name={l}
                  agency_id={agencyForLine(l)}
                  route_type={routeTypeForLine(l)}
                  size={20}
                />
              </Pressable>
            );
          })}
        </View>
      )}

      <View style={styles.transitStopRow}>
        <View style={styles.transitStopMain}>
          <Text style={styles.transitSectionLabel}>Board</Text>
          <Text style={styles.transitStopName} numberOfLines={2}>
            {row.boardStop}
          </Text>
        </View>
        <View style={styles.transitTimeBlock}>
          {row.realtime ? (
            <>
              <View style={styles.liveTimeRow}>
                <LiveDot size={6} />
                <Text style={[styles.transitTime, { color: colors.ok }]}>
                  {row.boardTime}
                </Text>
              </View>
              <Text
                style={[
                  styles.transitSubtle,
                  {
                    color:
                      row.boardDelay != null && row.boardDelay > 0
                        ? colors.warn
                        : colors.ok,
                    fontWeight: '600',
                  },
                ]}
              >
                {formatDelay(row.boardDelay ?? null) ?? 'Live'}
              </Text>
            </>
          ) : (
            <>
              <Text style={styles.transitTime}>{row.boardTime}</Text>
              <Text style={styles.transitSubtle}>scheduled</Text>
            </>
          )}
        </View>
      </View>

      <View style={styles.transitStopsBlock}>
        <Text style={styles.transitStopsHeader}>
          {row.stops.length > 0
            ? `${row.stops.length} stop${row.stops.length === 1 ? '' : 's'} · ${row.minutes} min`
            : `${row.minutes} min on board`}
        </Text>
        {row.stops.map((stop, i) => (
          <View key={`${stop.stop_id}-${i}`} style={styles.transitStopItem}>
            <View
              style={[styles.transitStopDot, { backgroundColor: dotColor }]}
            />
            <Text
              style={styles.transitStopItemName}
              numberOfLines={1}
            >
              {stop.stop_name}
            </Text>
            <Text style={styles.transitStopItemTime}>
              {formatGtfsHms(stop.arrival_time)}
            </Text>
          </View>
        ))}
      </View>

      <View style={styles.transitStopRow}>
        <View style={styles.transitStopMain}>
          <Text style={styles.transitSectionLabel}>Get off</Text>
          <Text style={styles.transitStopName} numberOfLines={2}>
            {row.alightStop}
          </Text>
        </View>
        <Text
          style={[styles.transitTime, row.realtime && { color: colors.ok }]}
        >
          {row.alightTime}
        </Text>
      </View>
    </View>
  );
}

// Format a GTFS "HH:MM:SS" (HH may exceed 24 for the rolling service
// day) as a clock-readable "HH:MM". 25:30:00 → 01:30.
function formatGtfsHms(hms: string): string {
  const [h, m] = hms.split(':');
  const hh = Number(h) % 24;
  return `${String(hh).padStart(2, '0')}:${m}`;
}

// Used when the leg has no presentable line label (typically rail —
// MoT rail routes have empty short_name and a long descriptive
// long_name). For heavy rail we render the official Israel Railways
// mark on a white chip, matching how Moovit / Google Maps display
// operator branding on transit cards. Tram / light rail and bus
// fallbacks keep the generic mode icon.
function RailModeBadge({ mode }: { mode: string }) {
  const kind = glyphKindForMode(mode);
  if (kind === 'rail') {
    // White chip with the Israel Railways mark, color from the
    // operator catalog (agency_id 2). Falls back to the legacy
    // hardcoded navy if the catalog entry is somehow missing.
    const railColor = getOperatorBrand('2')?.color ?? '#21236a';
    return (
      <View
        style={[
          styles.modeFallback,
          { backgroundColor: '#f5f4f2', paddingHorizontal: 6 },
        ]}
      >
        <IsraelRailLogo width={22} height={11} color={railColor} />
      </View>
    );
  }
  const bg = kind === 'lightRail' ? '#ff6a3d' : '#6b7280';
  return (
    <View style={[styles.modeFallback, { backgroundColor: bg }]}>
      <ModeIcon kind={kind} size={16} color="#0a0a0a" />
    </View>
  );
}

// Israeli MoT bus headsigns are encoded as "city_station"
// (e.g. "תל אביב יפו_רכבת מרכז"). Show the city — that's the direction
// information the rider actually wants. Trims leaked CSV junk too.
function parseBusHeadsign(text: string | undefined): string {
  if (!text) return 'In service';
  const cutAt = text.search(/[,\r\n]/);
  const cleaned = (cutAt === -1 ? text : text.slice(0, cutAt)).trim();
  const idx = cleaned.indexOf('_');
  return idx === -1 ? cleaned : cleaned.slice(0, idx).trim();
}

// ─── Inline icons ────────────────────────────────────────────────────

function BackIcon() {
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
      <Path
        d="M15 18 L9 12 L15 6"
        stroke={colors.text}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function DotsIcon() {
  return (
    <Svg width={20} height={20} viewBox="0 0 24 24" fill="none">
      <Circle cx={6} cy={12} r={2} fill={colors.textDim} />
      <Circle cx={12} cy={12} r={2} fill={colors.textDim} />
      <Circle cx={18} cy={12} r={2} fill={colors.textDim} />
    </Svg>
  );
}

function WalkIcon() {
  return (
    <Svg width={14} height={14} viewBox="0 0 16 16" fill="none">
      <Circle cx={9} cy={3} r={1.5} fill={colors.textDim} />
      <Path
        d="M9 5 L7 9 L5 11 M9 5 L11 8 L13 9 M9 5 L9 9 L7 14 M9 9 L11 14"
        stroke={colors.textDim}
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function BookmarkIcon() {
  return (
    <Svg width={18} height={18} viewBox="0 0 24 24" fill="none">
      <Path
        d="M19 21 L12 16 L5 21 V5 a2 2 0 0 1 2 -2 H17 a2 2 0 0 1 2 2 Z"
        stroke={colors.text}
        strokeWidth={1.8}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function ShareIcon() {
  return (
    <Svg width={18} height={18} viewBox="0 0 24 24" fill="none">
      <Circle
        cx={6}
        cy={12}
        r={3}
        stroke={colors.text}
        strokeWidth={1.8}
      />
      <Circle
        cx={18}
        cy={6}
        r={3}
        stroke={colors.text}
        strokeWidth={1.8}
      />
      <Circle
        cx={18}
        cy={18}
        r={3}
        stroke={colors.text}
        strokeWidth={1.8}
      />
      <Path
        d="M8.5 10.5 L15.5 7.5 M8.5 13.5 L15.5 16.5"
        stroke={colors.text}
        strokeWidth={1.8}
        strokeLinecap="round"
      />
    </Svg>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },

  // Header
  header: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerTop: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerIconBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerSummary: {
    flex: 1,
    paddingHorizontal: spacing.sm,
    minWidth: 0,
  },
  routeText: {
    ...typography.caption,
    color: colors.textDim,
  },
  durationRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.sm,
    marginTop: 2,
    flexWrap: 'wrap',
  },
  duration: {
    ...typography.monoLarge,
    color: colors.text,
  },
  arrive: {
    ...typography.tiny,
    fontSize: 12,
    color: colors.textDim,
  },
  transfersDim: {
    ...typography.tiny,
    color: colors.textMute,
  },

  // Mini-map
  miniMap: {
    marginTop: spacing.md,
    height: 120,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    overflow: 'hidden',
  },
  miniMapLabelLeft: {
    position: 'absolute',
    left: 12,
    bottom: 8,
    ...typography.tiny,
    fontFamily: typography.fontFamily.mono,
    fontSize: 10,
    color: colors.textMute,
    letterSpacing: 0.5,
  },
  miniMapLabelRight: {
    position: 'absolute',
    right: 12,
    bottom: 8,
    ...typography.tiny,
    fontFamily: typography.fontFamily.mono,
    fontSize: 10,
    color: colors.accent,
    letterSpacing: 0.5,
  },

  mapToggle: {
    marginTop: spacing.sm,
    paddingVertical: 4,
    alignItems: 'center',
  },
  mapToggleText: {
    ...typography.sectionHeader,
    fontSize: 11,
    color: colors.textMute,
  },

  // Body
  body: {
    flex: 1,
  },
  bodyContent: {
    paddingTop: spacing.lg,
    paddingHorizontal: spacing.lg,
  },

  errorBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  errorText: {
    ...typography.caption,
    color: colors.textDim,
  },

  // Timeline row
  timelineRow: {
    flexDirection: 'row',
    gap: 14,
  },
  spine: {
    position: 'relative',
    width: 22,
    flexShrink: 0,
  },
  spineConnector: {
    position: 'absolute',
    bottom: -2,
    borderRadius: 2,
  },
  spineDot: {
    position: 'absolute',
    top: 4,
    left: 4,
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 3,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
  },

  // Endpoint
  endpointLabel: {
    ...typography.bodyEmphasis,
    fontWeight: '600',
    color: colors.text,
  },
  endpointTime: {
    ...typography.tiny,
    fontFamily: typography.fontFamily.mono,
    color: colors.textDim,
    marginTop: 2,
  },

  // Walk
  walkRow: {
    paddingVertical: 4,
  },
  walkHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  walkPrimary: {
    ...typography.caption,
    fontWeight: '500',
    color: colors.text,
  },
  walkSecondary: {
    ...typography.tiny,
    fontFamily: typography.fontFamily.mono,
    color: colors.textMute,
  },
  walkDestination: {
    ...typography.tiny,
    fontSize: 12,
    color: colors.textDim,
    marginTop: 3,
  },

  // Transit card
  transitCard: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    overflow: 'hidden',
  },
  transitHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
  },
  transitArrow: {
    ...typography.caption,
    color: colors.textDim,
  },
  transitHeadsign: {
    flex: 1,
    ...typography.caption,
    fontWeight: '500',
    color: colors.text,
  },
  transitStopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  transitStopMain: {
    flex: 1,
    minWidth: 0,
  },
  transitStopName: {
    ...typography.body,
    fontWeight: '500',
    color: colors.text,
    marginTop: 2,
  },
  transitTimeBlock: {
    alignItems: 'flex-end',
  },
  liveTimeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  transitTime: {
    ...typography.monoMedium,
    color: colors.text,
  },
  transitSubtle: {
    ...typography.tiny,
    color: colors.textDim,
    marginTop: 2,
  },
  transitSectionLabel: {
    ...typography.sectionHeader,
    fontSize: 11,
    color: colors.textMute,
  },
  transitStopsBlock: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: 'rgba(255,255,255,0.02)',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.border,
  },
  transitStopsHeader: {
    ...typography.tiny,
    fontSize: 12,
    color: colors.textDim,
    marginBottom: 4,
  },
  transitStopItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 5,
  },
  transitStopDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    opacity: 0.6,
    marginLeft: 4,
  },
  transitStopItemName: {
    ...typography.tiny,
    fontSize: 12.5,
    color: colors.textDim,
    flex: 1,
  },
  transitStopItemTime: {
    ...typography.tiny,
    fontFamily: typography.fontFamily.mono,
    fontSize: 11,
    color: colors.textMute,
  },

  // Alternates picker — small horizontal row under the line/headsign.
  alternatesRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
  },
  alternatesLabel: {
    ...typography.tiny,
    fontSize: 11,
    color: colors.textMute,
    letterSpacing: 0.4,
    textTransform: 'uppercase',
    fontWeight: '600',
  },
  alternateChip: {
    padding: 3,
    borderRadius: radii.sm,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  alternateChipSelected: {
    borderColor: colors.text,
  },

  // Mode fallback (no LineBadge match)
  modeFallback: {
    paddingHorizontal: 8,
    height: 26,
    borderRadius: 6,
    backgroundColor: '#6b7280',
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeFallbackText: {
    color: '#0a0a0a',
    fontWeight: '700',
    fontSize: 12,
    letterSpacing: -0.16,
  },

  // Bottom action bar
  bottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.bg,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  startBtn: {
    flex: 1,
    height: 52,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  startBtnText: {
    ...typography.bodyEmphasis,
    color: '#0a0a0a',
    fontWeight: '600',
    fontSize: 15,
  },
  iconChip: {
    width: 52,
    height: 52,
    borderRadius: radii.md,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
