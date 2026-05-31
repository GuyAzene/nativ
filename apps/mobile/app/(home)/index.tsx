import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Path } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useQuery } from 'convex/react';
import { api } from '../../../convex/convex/_generated/api';
import { authClient } from '@/lib/auth-client';
import { colors, radii, spacing, typography } from '@/lib/design';
import {
  fetchNearbyStops,
  fetchUpcoming,
  minutesUntil,
  type NearbyStop as ApiStop,
  type UpcomingDeparture,
} from '@/lib/api';
import { useDeviceLocation, getFreshDeviceCoords } from '@/lib/location';
import { Chevron } from '@/components/Chevron';
import { LineBadge } from '@/components/LineBadge';
import { LiveDot } from '@/components/LiveDot';
import { ModeIcon } from '@/components/ModeIcon';
import { SectionHeader } from '@/components/SectionHeader';

const STOPS_RADIUS_M = 500;
const STOPS_LIMIT = 3;
const ARRIVALS_PER_LINE = 3;

// One row per route_short_name, with up to N nearest minute counts.
type DepartureGroup = {
  line: string;
  // GTFS agency_id + route_type from the FIRST departure of this line
  // group — used to pick operator color + badge shape for the row.
  // All departures in a group share route_short_name; in practice
  // they share agency_id too (same physical line). When mixed, the
  // first observation wins; the override editor (Phase 5+) is the
  // escape hatch for any visible mismatch.
  agency_id: string | null;
  route_type: number | null;
  headsign: string | null;
  routeLongName: string | null;
  // Next arrivals for this line. `live` marks a realtime (tracked)
  // vehicle, whose `min` counts down to the predicted arrival rather
  // than the schedule.
  arrivals: { min: number; live: boolean }[];
};

// MoT GTFS encodes headsigns as "city_station" (e.g. "תל אביב יפו_רכבת מרכז").
// Some are just a station name with no city. Split on the first underscore
// only — station segment may itself contain spaces or other characters.
//
// Defensive cleanup: a subset of rows in the live feed contain leaked
// CSV row data (commas + \r\n + extra columns) inside trip_headsign, e.g.
// "אוניברסיטת תא,1,125315,1\r\n16077,22664,...". Truncate at the first
// comma or line break before parsing so the visible label stays clean.
// The proper fix lives in infra/postgres/import.sql (CSV quoting), but
// until then we render only the meaningful prefix.
function cleanHeadsign(text: string): string {
  const cutAt = text.search(/[,\r\n]/);
  return (cutAt === -1 ? text : text.slice(0, cutAt)).trim();
}

// route_long_name format: "originStation-originCity<->destStation-destCity-variant"
// Variant suffix is digits with an optional trailing # or Hebrew letter
// (e.g. "20", "1#", "2ך"). Cities never contain hyphens; stations do.
function parseRouteLongNameSide(
  side: string,
): { station: string; city: string } | null {
  const parts = side.split('-');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const looksLikeVariant = /^\d+[#ךא-תa-z]?$/i.test(last);
  if (looksLikeVariant && parts.length >= 3) {
    return {
      station: parts.slice(0, -2).join('-').trim(),
      city: parts[parts.length - 2].trim(),
    };
  }
  return {
    station: parts.slice(0, -1).join('-').trim(),
    city: parts[parts.length - 1].trim(),
  };
}

// When trip_headsign omits the city prefix, recover it from
// route_long_name by matching the headsign's station words against each
// endpoint's station; the side with the most shared 3+ char tokens is
// the destination. Returns null when the match is too weak.
function inferCityFromRouteLongName(
  headsignStation: string,
  routeLongName: string,
): string | null {
  const sides = routeLongName.split('<->');
  if (sides.length !== 2) return null;

  const tokens = headsignStation.split(/\s+/).filter((t) => t.length >= 3);
  if (tokens.length === 0) return null;

  let best: { city: string; score: number } | null = null;
  for (const side of sides) {
    const parsed = parseRouteLongNameSide(side);
    if (!parsed) continue;
    let score = 0;
    for (const t of tokens) if (parsed.station.includes(t)) score++;
    if (score > 0 && (!best || score > best.score)) {
      best = { city: parsed.city, score };
    }
  }
  return best?.city ?? null;
}

function parseHeadsign(
  text: string | null | undefined,
  routeLongName?: string | null,
): { city: string | null; station: string } {
  if (!text) return { city: null, station: '' };
  const cleaned = cleanHeadsign(text);
  const idx = cleaned.indexOf('_');
  if (idx !== -1) {
    return {
      city: cleaned.slice(0, idx).trim(),
      station: cleaned.slice(idx + 1).trim(),
    };
  }
  // No "_" in headsign — try inferring the city from route_long_name.
  const inferred = routeLongName
    ? inferCityFromRouteLongName(cleaned, routeLongName)
    : null;
  return { city: inferred, station: cleaned };
}

// Group sorted-asc departures by line; keep the headsign of the next
// arrival as the group's display headsign.
function groupByLine(deps: UpcomingDeparture[]): DepartureGroup[] {
  const groups = new Map<string, DepartureGroup>();
  for (const d of deps) {
    const line = d.route_short_name;
    if (!line) continue;
    // Realtime: count down to the live predicted arrival, not the
    // scheduled time.
    const live = d.realtime === true && !!d.predicted_arrival_time;
    const min = live
      ? Math.max(
          0,
          Math.round(
            (new Date(d.predicted_arrival_time!).getTime() - Date.now()) /
              60000,
          ),
        )
      : minutesUntil(d.departure_time);
    let group = groups.get(line);
    if (!group) {
      group = {
        line,
        agency_id: d.agency_id,
        route_type: d.route_type,
        headsign: d.trip_headsign,
        routeLongName: d.route_long_name,
        arrivals: [],
      };
      groups.set(line, group);
    }
    if (group.arrivals.length < ARRIVALS_PER_LINE) {
      group.arrivals.push({ min, live });
    }
  }
  // Sort groups by their nearest arrival.
  return Array.from(groups.values()).sort(
    (a, b) => (a.arrivals[0]?.min ?? Infinity) - (b.arrivals[0]?.min ?? Infinity),
  );
}

// ─── Screen ───────────────────────────────────────────────────────────

type DeparturesEntry = 'loading' | 'error' | UpcomingDeparture[];

export default function HomeTab() {
  const user = useQuery(api.auth.getCurrentUser);
  const displayName = user?.name ?? user?.email ?? 'there';
  const initial = (displayName[0] ?? '?').toUpperCase();
  const insets = useSafeAreaInsets();

  const location = useDeviceLocation();

  const [stops, setStops] = useState<ApiStop[] | null>(null);
  const [stopsError, setStopsError] = useState<string | null>(null);
  const [stopsRetryTick, setStopsRetryTick] = useState(0);

  const [expandedStopId, setExpandedStopId] = useState<string | null>(null);
  const [departuresByStopId, setDeparturesByStopId] = useState<
    Record<string, DeparturesEntry>
  >({});
  // Tracks which stop IDs currently have an in-flight upcoming fetch, so
  // rapid toggles don't kick off duplicates.
  const inflightUpcomingRef = useRef<Set<string>>(new Set());

  // Fetch nearby stops once we have coords. Re-runs on retry.
  useEffect(() => {
    if (location.status !== 'granted' || !location.coords) return;

    let cancelled = false;
    setStops(null);
    setStopsError(null);

    fetchNearbyStops(location.coords.lat, location.coords.lon, STOPS_RADIUS_M)
      .then((result) => {
        if (cancelled) return;
        setStops(result.slice(0, STOPS_LIMIT));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : 'Unknown error';
        console.error('[stops] fetch failed:', err);
        setStopsError(message);
      });

    return () => {
      cancelled = true;
    };
  }, [location.coords, location.status, stopsRetryTick]);

  // `silent`: skip the 'loading' transition and don't blow away cached
  // data on failure. Used by the 20s background refresh while a stop is
  // expanded, so the user keeps reading the existing rows uninterrupted.
  const loadUpcoming = useCallback((stopId: string, silent = false) => {
    if (inflightUpcomingRef.current.has(stopId)) return;
    inflightUpcomingRef.current.add(stopId);
    if (!silent) {
      setDeparturesByStopId((prev) => ({ ...prev, [stopId]: 'loading' }));
    }

    fetchUpcoming(stopId)
      .then((deps) => {
        setDeparturesByStopId((prev) => ({ ...prev, [stopId]: deps }));
      })
      .catch((err: unknown) => {
        console.error('[upcoming] fetch failed for', stopId, err);
        if (!silent) {
          setDeparturesByStopId((prev) => ({ ...prev, [stopId]: 'error' }));
        }
      })
      .finally(() => {
        inflightUpcomingRef.current.delete(stopId);
      });
  }, []);

  const onToggleStop = useCallback(
    (stopId: string) => {
      const isExpanding = expandedStopId !== stopId;
      setExpandedStopId(isExpanding ? stopId : null);
      if (isExpanding && departuresByStopId[stopId] === undefined) {
        loadUpcoming(stopId);
      }
    },
    [expandedStopId, departuresByStopId, loadUpcoming],
  );

  // As soon as nearby stops arrive, fire upcoming for each so line badges
  // and the "X lines" count appear on collapsed cards immediately. The
  // dedupe ref inside loadUpcoming + the undefined check below keep this
  // idempotent. departuresByStopId intentionally not in deps — we don't
  // want to re-fire after every individual load completes.
  useEffect(() => {
    if (!stops) return;
    for (const s of stops) {
      if (departuresByStopId[s.stop_id] === undefined) {
        loadUpcoming(s.stop_id);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stops, loadUpcoming]);

  const retryStops = useCallback(() => {
    setStopsRetryTick((t) => t + 1);
  }, []);

  const retryDepartures = useCallback(
    (stopId: string) => {
      setDeparturesByStopId((prev) => {
        const next = { ...prev };
        delete next[stopId];
        return next;
      });
      loadUpcoming(stopId);
    },
    [loadUpcoming],
  );

  // Pull-to-refresh: re-query device location FRESH (the watcher in
  // useDeviceLocation can be up to 30s stale or 50m off if the user
  // just moved; pull-to-refresh is the explicit "get me where I am
  // right now" gesture and should reflect that), then re-fetch nearby
  // stops against the fresh coords. Preserves the expanded stop's
  // existing rows so the user keeps reading, and lets the eager-load
  // effect repopulate the rest as soon as the new stops list lands.
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const fresh =
        (await getFreshDeviceCoords()) ?? location.coords;
      if (!fresh) return;
      const result = await fetchNearbyStops(
        fresh.lat,
        fresh.lon,
        STOPS_RADIUS_M,
      );
      const sliced = result.slice(0, STOPS_LIMIT);

      // Drop every cached departures entry except the currently-expanded
      // stop's, which we keep visible while a silent reload swaps in fresh
      // data. New stops in `sliced` get fetched by the eager-load effect.
      setDeparturesByStopId((prev) =>
        expandedStopId && Array.isArray(prev[expandedStopId])
          ? { [expandedStopId]: prev[expandedStopId] }
          : {},
      );
      setStops(sliced);
      setStopsError(null);

      if (
        expandedStopId &&
        sliced.some((s) => s.stop_id === expandedStopId)
      ) {
        loadUpcoming(expandedStopId, true);
      }
    } catch (err) {
      console.error('[stops] refresh failed:', err);
      Alert.alert(
        'Refresh failed',
        err instanceof Error ? err.message : 'Unknown error',
      );
    } finally {
      setRefreshing(false);
    }
  }, [location.coords, expandedStopId, loadUpcoming]);

  // Only attach the control when we have coords to refresh against —
  // a pull on the permission-denied or location-error screen does nothing
  // useful.
  const refreshControl =
    location.status === 'granted' && location.coords ? (
      <RefreshControl
        refreshing={refreshing}
        onRefresh={onRefresh}
        tintColor={colors.accent}
        colors={[colors.accent]}
      />
    ) : undefined;

  return (
    // Wrap the ScrollView in a safe-area padded View so the RefreshControl
    // spinner appears below the notch instead of at y=0 (where it would
    // sit under the dynamic island), and so the dark bg always fills the
    // full screen even when the content is short.
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        refreshControl={refreshControl}
      >
        <GreetingHeader name={displayName} initial={initial} />
        <SearchBar />

        <View style={styles.gap} />
        <SectionHeader label="Nearby" />

        <View style={styles.stopsList}>
          <NearbyContent
            location={location}
            stops={stops}
            stopsError={stopsError}
            onRetryStops={retryStops}
            expandedStopId={expandedStopId}
            onToggle={onToggleStop}
            departuresByStopId={departuresByStopId}
            onRetryDepartures={retryDepartures}
            onSilentRefresh={loadUpcoming}
          />
        </View>
      </ScrollView>
    </View>
  );
}

// ─── NearbyContent (state machine) ───────────────────────────────────

function NearbyContent({
  location,
  stops,
  stopsError,
  onRetryStops,
  expandedStopId,
  onToggle,
  departuresByStopId,
  onRetryDepartures,
  onSilentRefresh,
}: {
  location: ReturnType<typeof useDeviceLocation>;
  stops: ApiStop[] | null;
  stopsError: string | null;
  onRetryStops: () => void;
  expandedStopId: string | null;
  onToggle: (id: string) => void;
  departuresByStopId: Record<string, DeparturesEntry>;
  onRetryDepartures: (id: string) => void;
  onSilentRefresh: (id: string, silent?: boolean) => void;
}) {
  if (location.status === 'idle' || location.status === 'requesting') {
    return <StatusMessage spinner label="Getting your location" />;
  }

  if (location.status === 'denied') {
    const onPress = location.permanentlyDenied
      ? () => Linking.openSettings()
      : location.retry;
    const buttonLabel = location.permanentlyDenied ? 'Open Settings' : 'Try again';
    return (
      <StatusMessage
        label="Location access needed to find nearby stops"
        actionLabel={buttonLabel}
        onAction={onPress}
      />
    );
  }

  if (location.status === 'error') {
    return (
      <StatusMessage
        label={location.error ?? "Couldn't get your location"}
        actionLabel="Try again"
        onAction={location.retry}
      />
    );
  }

  if (stopsError) {
    return (
      <StatusMessage
        label="Couldn't load nearby stops"
        actionLabel="Try again"
        onAction={onRetryStops}
      />
    );
  }

  if (stops === null) {
    return <StatusMessage spinner label="Finding nearby stops" />;
  }

  if (stops.length === 0) {
    return (
      <StatusMessage label="No transit stops nearby. Try moving to a different area." />
    );
  }

  return (
    <>
      {stops.map((stop) => (
        <NearbyStop
          key={stop.stop_id}
          stop={stop}
          expanded={expandedStopId === stop.stop_id}
          onToggle={() => onToggle(stop.stop_id)}
          departures={departuresByStopId[stop.stop_id]}
          onRetryDepartures={() => onRetryDepartures(stop.stop_id)}
          onSilentRefresh={onSilentRefresh}
        />
      ))}
    </>
  );
}

function StatusMessage({
  label,
  spinner,
  actionLabel,
  onAction,
}: {
  label: string;
  spinner?: boolean;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <View style={styles.statusBox}>
      {spinner && <ActivityIndicator color={colors.accent} />}
      <Text style={styles.statusText}>{label}</Text>
      {actionLabel && onAction && (
        <Pressable
          onPress={onAction}
          style={({ pressed }) => [
            styles.statusButton,
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={styles.statusButtonText}>{actionLabel}</Text>
        </Pressable>
      )}
    </View>
  );
}

// ─── GreetingHeader ──────────────────────────────────────────────────

function GreetingHeader({ name, initial }: { name: string; initial: string }) {
  const hour = new Date().getHours();
  const greet =
    hour < 5 ? 'Good night'
    : hour < 12 ? 'Good morning'
    : hour < 18 ? 'Good afternoon'
    : 'Good evening';

  const onAvatarPress = () => {
    Alert.alert('Account', undefined, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: () => authClient.signOut(),
      },
    ]);
  };

  return (
    <View style={styles.greetRow}>
      <View>
        <Text style={styles.greetSmall}>
          {greet}, {name}
        </Text>
        <Text style={styles.greetTitle}>Where to?</Text>
      </View>
      <Pressable
        onPress={onAvatarPress}
        style={({ pressed }) => [styles.avatar, pressed && { opacity: 0.7 }]}
      >
        <Text style={styles.avatarText}>{initial}</Text>
      </Pressable>
    </View>
  );
}

// ─── SearchBar ───────────────────────────────────────────────────────

function SearchBar() {
  const router = useRouter();
  return (
    <View style={styles.searchWrap}>
      <Pressable
        onPress={() => router.push('/search')}
        style={({ pressed }) => [
          styles.searchBar,
          pressed && { backgroundColor: colors.panelHi },
        ]}
      >
        <SearchIcon size={16} color={colors.textDim} />
        <Text style={styles.searchPlaceholder}>Plan a trip</Text>
        <View style={styles.kbd}>
          <Text style={styles.kbdText}>A→B</Text>
        </View>
      </Pressable>
    </View>
  );
}

// ─── NearbyStop ─────────────────────────────────────────────────────

function NearbyStop({
  stop,
  expanded,
  onToggle,
  departures,
  onRetryDepartures,
  onSilentRefresh,
}: {
  stop: ApiStop;
  expanded: boolean;
  onToggle: () => void;
  departures: DeparturesEntry | undefined;
  onRetryDepartures: () => void;
  onSilentRefresh: (id: string, silent?: boolean) => void;
}) {
  // While this stop is expanded:
  //   - 30s tick forces a re-render so minutesUntil() recomputes against
  //     the wall clock and the displayed counts decay live.
  //   - 60s silent refetch swaps in fresh data without disturbing the UI.
  // Both intervals stop on collapse and on unmount via the effect cleanup.
  const [, tickClock] = useState(0);
  useEffect(() => {
    if (!expanded) return;
    const tick = setInterval(() => tickClock((n) => n + 1), 15_000);
    // The SIRI snapshot regenerates roughly every 30s and a late bus's
    // predicted arrival climbs as its delay grows. Refetching only every
    // 60s left the phone showing a stale (lower) prediction while the
    // reference board had already moved on — the "off by a couple minutes,
    // always low" symptom. Poll at 20s so predicted times track the feed.
    const refresh = setInterval(() => onSilentRefresh(stop.stop_id, true), 20_000);
    return () => {
      clearInterval(tick);
      clearInterval(refresh);
    };
  }, [expanded, onSilentRefresh, stop.stop_id]);

  // Until we add a /lines endpoint, derive distinct lines for this stop
  // from whatever departures we've already loaded. Empty before
  // expansion. Each entry carries agency_id + route_type for the
  // operator-colored badge — taken from the first departure observed
  // for that route_short_name (operator + mode are stable per line).
  const lines = useMemo(() => {
    if (!Array.isArray(departures)) return [];
    const seen = new Map<
      string,
      { line: string; agency_id: string | null; route_type: number | null }
    >();
    for (const d of departures) {
      if (!d.route_short_name) continue;
      if (seen.has(d.route_short_name)) continue;
      seen.set(d.route_short_name, {
        line: d.route_short_name,
        agency_id: d.agency_id,
        route_type: d.route_type,
      });
    }
    return Array.from(seen.values());
  }, [departures]);

  // Rider-visible station number = stop_code from the physical
  // bus-stop sign. Falls back to stop_id when the feed didn't populate
  // a code so the card still shows a stable identifier.
  const idLabel = `#${stop.stop_code ?? stop.stop_id}`;

  return (
    <View style={styles.stopCard}>
      <Pressable onPress={onToggle} style={styles.stopHeader}>
        <View style={styles.stopIconCircle}>
          <ModeIcon kind="bus" size={16} color={colors.text} />
        </View>
        <View style={styles.stopMain}>
          <View style={styles.stopNameRow}>
            <Text style={styles.stopName} numberOfLines={1}>
              {stop.stop_name}
            </Text>
          </View>
          <View style={styles.stopMetaRow}>
            <Text style={styles.stopMeta}>{idLabel}</Text>
            {lines.length > 0 && (
              <>
                <Text style={[styles.stopMeta, { opacity: 0.5 }]}>·</Text>
                <Text style={styles.stopMeta}>{lines.length} lines</Text>
              </>
            )}
          </View>
        </View>
        <View style={styles.stopRight}>
          <View style={styles.stopBadges}>
            {lines.slice(0, 3).map((l) => (
              <LineBadge
                key={l.line}
                route_short_name={l.line}
                agency_id={l.agency_id ?? undefined}
                route_type={l.route_type ?? undefined}
                size={20}
              />
            ))}
          </View>
          <RotatingChevron expanded={expanded} />
        </View>
      </Pressable>

      {expanded && (
        <View style={styles.stopBody}>
          <DeparturesList
            departures={departures}
            onRetry={onRetryDepartures}
          />
        </View>
      )}
    </View>
  );
}

function DeparturesList({
  departures,
  onRetry,
}: {
  departures: DeparturesEntry | undefined;
  onRetry: () => void;
}) {
  if (departures === undefined || departures === 'loading') {
    return (
      <View style={styles.departuresLoading}>
        <ActivityIndicator color={colors.textDim} />
      </View>
    );
  }

  if (departures === 'error') {
    return (
      <Pressable onPress={onRetry} style={styles.departuresError}>
        <Text style={styles.departuresErrorText}>
          Couldn&apos;t load departures · Tap to retry
        </Text>
      </Pressable>
    );
  }

  if (departures.length === 0) {
    return (
      <View style={styles.departuresLoading}>
        <Text style={styles.statusText}>No upcoming departures</Text>
      </View>
    );
  }

  const groups = groupByLine(departures);

  return (
    <>
      {groups.map((g, i) => (
        <DepartureRow
          key={g.line}
          group={g}
          isLast={i === groups.length - 1}
        />
      ))}
    </>
  );
}

function RotatingChevron({ expanded }: { expanded: boolean }) {
  const rotation = useSharedValue(expanded ? 90 : 0);

  useEffect(() => {
    rotation.value = withTiming(expanded ? 90 : 0, { duration: 250 });
  }, [expanded, rotation]);

  const style = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return (
    <Animated.View style={style}>
      <Chevron />
    </Animated.View>
  );
}

function DepartureRow({
  group,
  isLast,
}: {
  group: DepartureGroup;
  isLast: boolean;
}) {
  const { city, station } = parseHeadsign(group.headsign, group.routeLongName);
  const [first, ...rest] = group.arrivals;
  const isNow = first?.min === 0;

  return (
    <View style={[styles.departureRow, !isLast && styles.departureRowDivider]}>
      <LineBadge
        route_short_name={group.line}
        agency_id={group.agency_id ?? undefined}
        route_type={group.route_type ?? undefined}
        size={22}
      />

      {/* Destination column. Reserves the same vertical room whether we
          render two stacked lines (city + station) or one centered line. */}
      <View style={styles.departureMain}>
        {city ? (
          <>
            <Text style={styles.departureCity} numberOfLines={1}>
              {city}
            </Text>
            <Text style={styles.departureStation} numberOfLines={1}>
              {station}
            </Text>
          </>
        ) : (
          <Text style={styles.departureStationOnly} numberOfLines={1}>
            {station}
          </Text>
        )}
      </View>

      {/* ETA cluster: nearest big, next two small trailing. */}
      <View style={styles.departureEta}>
        <View style={styles.departureEtaPrimary}>
          {first?.live && <LiveDot size={7} />}
          <Text
            style={[
              styles.departureMin,
              {
                color: first?.live
                  ? colors.ok
                  : isNow
                  ? colors.accent
                  : colors.text,
              },
            ]}
          >
            {isNow ? 'now' : first?.min}
          </Text>
          {!isNow && first !== undefined && (
            <Text style={styles.departureMinUnit}>min</Text>
          )}
        </View>
        {rest.length > 0 && (
          <View style={styles.departureEtaTrailRow}>
            {rest.map((a, i) => (
              <Text
                key={i}
                style={[
                  styles.departureEtaTrail,
                  a.live && { color: colors.ok, fontWeight: '600' },
                ]}
              >
                {a.min}
                {i < rest.length - 1 ? ' · ' : ''}
              </Text>
            ))}
          </View>
        )}
      </View>
    </View>
  );
}

// ─── Inline icons ───────────────────────────────────────────────────

function SearchIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Circle cx="7" cy="7" r="4.5" stroke={color} strokeWidth={1.6} />
      <Path d="M10.5 10.5 L14 14" stroke={color} strokeWidth={1.6} strokeLinecap="round" />
    </Svg>
  );
}

// ─── Styles ─────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    // flexGrow ensures the inner content fills the visible scroll area
    // even when the actual content is shorter — keeps the bg coherent and
    // makes the pull-to-refresh gesture target the entire screen.
    flexGrow: 1,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xxl,
  },
  gap: {
    height: spacing.xl,
  },

  // Greeting
  greetRow: {
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  greetSmall: {
    ...typography.caption,
    color: colors.textDim,
  },
  greetTitle: {
    ...typography.title,
    color: colors.text,
    marginTop: 2,
  },
  avatar: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    ...typography.bodyEmphasis,
    color: '#0a0a0a',
    fontWeight: '600',
  },

  // Search
  searchWrap: {
    paddingHorizontal: spacing.xl,
  },
  searchBar: {
    height: 52,
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  searchPlaceholder: {
    ...typography.body,
    color: colors.textDim,
  },
  kbd: {
    marginLeft: 'auto',
    paddingVertical: 2,
    paddingHorizontal: 6,
    borderWidth: 1,
    borderColor: colors.borderHi,
    borderRadius: 4,
  },
  kbdText: {
    ...typography.tiny,
    fontFamily: typography.fontFamily.mono,
    color: colors.textDim,
  },

  // Status / empty / error
  statusBox: {
    paddingVertical: spacing.xxl,
    alignItems: 'center',
    gap: spacing.md,
  },
  statusText: {
    ...typography.caption,
    color: colors.textDim,
    textAlign: 'center',
    paddingHorizontal: spacing.xl,
  },
  statusButton: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.sm,
    backgroundColor: colors.accentDim,
  },
  statusButtonText: {
    ...typography.bodyEmphasis,
    fontSize: 13,
    color: colors.accent,
  },

  // Nearby stops
  stopsList: {
    paddingHorizontal: spacing.xl,
    gap: 10,
  },
  stopCard: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    overflow: 'hidden',
  },
  stopHeader: {
    padding: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  stopIconCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.04)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopMain: {
    flex: 1,
    minWidth: 0,
  },
  stopNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stopName: {
    ...typography.bodyEmphasis,
    fontSize: 14.5,
    color: colors.text,
    flexShrink: 1,
  },
  stopMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 3,
  },
  stopMeta: {
    ...typography.monoSmall,
    fontSize: 11,
    color: colors.textMute,
  },
  stopRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  stopBadges: {
    flexDirection: 'row',
    gap: 4,
  },
  stopBody: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  departureRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: 10,
    // Tall enough to hold a stacked city+station; one-line stations center
    // vertically inside this same height so all rows match.
    minHeight: 56,
  },
  departureRowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  departureMain: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
  },
  departureCity: {
    ...typography.tiny,
    fontSize: 11,
    color: colors.textDim,
    marginBottom: 1,
  },
  departureStation: {
    ...typography.bodyEmphasis,
    fontSize: 14,
    color: colors.text,
  },
  departureStationOnly: {
    ...typography.bodyEmphasis,
    fontSize: 14,
    color: colors.text,
  },
  departureEta: {
    alignItems: 'flex-end',
    justifyContent: 'center',
    minWidth: 64,
  },
  departureEtaPrimary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  departureMin: {
    ...typography.monoLarge,
    fontSize: 22,
  },
  departureMinUnit: {
    ...typography.tiny,
    fontSize: 11,
    color: colors.textDim,
  },
  departureEtaTrailRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    marginTop: 2,
  },
  departureEtaTrail: {
    ...typography.monoSmall,
    fontSize: 11,
    color: colors.textMute,
  },
  departuresLoading: {
    paddingVertical: spacing.xl,
    alignItems: 'center',
  },
  departuresError: {
    paddingVertical: spacing.lg,
    alignItems: 'center',
  },
  departuresErrorText: {
    ...typography.caption,
    color: colors.warn,
  },
});
