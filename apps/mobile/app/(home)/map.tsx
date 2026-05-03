import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import MapView, { Marker, type Region } from 'react-native-maps';
import Svg, { Circle, Path } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, radii, spacing, typography } from '@/lib/design';
import { fetchNearbyStops, type NearbyStop } from '@/lib/api';
import { useDeviceLocation } from '@/lib/location';
import { ModeIcon } from '@/components/ModeIcon';

// Above this latitudeDelta we consider the user "zoomed out" — we stop
// fetching and show a hint instead. 0.018 ≈ a 2km-tall viewport.
const ZOOM_THRESHOLD = 0.018;

// Hard cap so a slightly oversized viewport never asks the API for more
// than a 1km radius.
const MAX_RADIUS_M = 1000;

// Floor: at very high zoom the half-diagonal can collapse to ~30m, which
// would return ~zero stops even though several are visually close. 150m
// keeps the result useful without over-fetching.
const MIN_RADIUS_M = 150;

// Multiplier on the visible half-diagonal: pre-fetch a margin around the
// viewport so a small pan (under SKIP_FETCH_DISTANCE_M) doesn't blink a
// stop out at the edge, and so corner stops actually fit inside the
// (circular) radius the API uses.
const RADIUS_MARGIN = 1.5;

// Wait for the user's pan/zoom to settle before firing a fetch.
const FETCH_DEBOUNCE_MS = 350;

// Skip the next fetch if the new center is within this many meters of the
// previous fetch (and the radius is unchanged) — it would return the same
// stops.
const SKIP_FETCH_DISTANCE_M = 50;

// Default if location isn't granted yet — central Tel Aviv.
const ISRAEL_CENTER = { latitude: 32.0853, longitude: 34.7818 };

// Initial viewport: ~1km tall, aspect-ish wide.
const INITIAL_LAT_DELTA = 0.009;
const INITIAL_LON_DELTA = 0.005;


// Pan boundaries: Israel + West Bank + Gaza + Golan Heights, with a
// small breathing margin. We clamp manually in onRegionChangeComplete
// because setMapBoundaries() isn't bridged by the react-native-maps
// build that Expo Go ships with.
const PAN_BOUNDS_NE = { latitude: 33.45, longitude: 36.0 };
const PAN_BOUNDS_SW = { latitude: 29.4, longitude: 34.2 };

// ~100m tolerance so a snap-back animation that lands at, say,
// 33.4500003 (after rounding) doesn't trigger an immediate re-snap and
// trap the user at the boundary.
const BOUNDS_TOLERANCE = 0.001;

function isOutsideBounds(region: Region): boolean {
  return (
    region.latitude < PAN_BOUNDS_SW.latitude - BOUNDS_TOLERANCE ||
    region.latitude > PAN_BOUNDS_NE.latitude + BOUNDS_TOLERANCE ||
    region.longitude < PAN_BOUNDS_SW.longitude - BOUNDS_TOLERANCE ||
    region.longitude > PAN_BOUNDS_NE.longitude + BOUNDS_TOLERANCE
  );
}

function clampToBounds(region: Region): Region {
  return {
    ...region,
    latitude: Math.min(
      PAN_BOUNDS_NE.latitude,
      Math.max(PAN_BOUNDS_SW.latitude, region.latitude),
    ),
    longitude: Math.min(
      PAN_BOUNDS_NE.longitude,
      Math.max(PAN_BOUNDS_SW.longitude, region.longitude),
    ),
  };
}

// Equirectangular distance in meters. Accurate enough at non-polar
// latitudes for sub-km checks.
function approxMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const dLat = (b.latitude - a.latitude) * 111_000;
  const dLon =
    (b.longitude - a.longitude) * 111_000 * Math.cos((a.latitude * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

export default function MapTab() {
  const insets = useSafeAreaInsets();
  const location = useDeviceLocation();
  const mapRef = useRef<MapView>(null);

  const [stops, setStops] = useState<NearbyStop[]>([]);
  const [zoomedOut, setZoomedOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [mapReady, setMapReady] = useState(false);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastFetchRef = useRef<{
    center: { latitude: number; longitude: number };
    radius: number;
  } | null>(null);
  // Snap once to the user when their coords first arrive — afterwards we
  // never override their pan.
  const hasCenteredOnUserRef = useRef(false);

  const initialRegion: Region = useMemo(
    () => ({
      latitude: location.coords?.lat ?? ISRAEL_CENTER.latitude,
      longitude: location.coords?.lon ?? ISRAEL_CENTER.longitude,
      latitudeDelta: INITIAL_LAT_DELTA,
      longitudeDelta: INITIAL_LON_DELTA,
    }),
    // Capture coords at first render only; later updates are handled by
    // the auto-center effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const performFetch = useCallback((region: Region) => {
    // Too zoomed out — clear pins, show the hint, abort any in-flight.
    if (region.latitudeDelta > ZOOM_THRESHOLD) {
      setZoomedOut(true);
      setStops((prev) => (prev.length === 0 ? prev : []));
      lastFetchRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    setZoomedOut(false);

    // Cover the visible viewport's diagonal, not just half its height.
    // The API takes a circular radius, so corners need to fit inside the
    // circle or stops at the edges silently drop out. Then add a margin
    // so a small pan keeps the previous markers visible.
    const halfHeightM = (region.latitudeDelta / 2) * 111_000;
    const halfWidthM =
      (region.longitudeDelta / 2) *
      111_000 *
      Math.cos((region.latitude * Math.PI) / 180);
    const halfDiagonalM = Math.hypot(halfHeightM, halfWidthM);
    const radius = Math.min(
      MAX_RADIUS_M,
      Math.max(MIN_RADIUS_M, Math.ceil(halfDiagonalM * RADIUS_MARGIN)),
    );
    const center = { latitude: region.latitude, longitude: region.longitude };

    // Same window as last fetch — no point hitting the API again.
    const last = lastFetchRef.current;
    if (
      last &&
      last.radius === radius &&
      approxMeters(last.center, center) < SKIP_FETCH_DISTANCE_M
    ) {
      return;
    }

    // Cancel any earlier in-flight request before starting a new one.
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    fetchNearbyStops(center.latitude, center.longitude, radius, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        // Merge in place: reuse existing entries (by stop_id) so React
        // keeps the same Marker instance across fetches and the pin
        // doesn't unmount/remount (which would re-snapshot and visibly
        // blink). Drop entries no longer in the result, append truly new.
        setStops((prev) => {
          const newIds = new Set(result.map((s) => s.stop_id));
          const kept = prev.filter((s) => newIds.has(s.stop_id));
          const keptIds = new Set(kept.map((s) => s.stop_id));
          const added = result.filter((s) => !keptIds.has(s.stop_id));
          return added.length === 0 && kept.length === prev.length
            ? prev
            : [...kept, ...added];
        });
        setError(null);
        lastFetchRef.current = { center, radius };
      })
      .catch((err: unknown) => {
        // Caller-aborted — we triggered it, so stay silent.
        if (controller.signal.aborted) return;
        console.error('[map] fetch failed:', err);
        setError("Couldn't load stops");
      })
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setLoading(false);
        }
      });
  }, []);

  const onRegionChangeComplete = useCallback(
    (region: Region) => {
      // Snap back if the user dragged outside the country box. The
      // animation triggers another onRegionChangeComplete with the
      // clamped region, which then proceeds normally.
      if (isOutsideBounds(region) && mapRef.current) {
        mapRef.current.animateToRegion(clampToBounds(region), 200);
        return;
      }
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        performFetch(region);
      }, FETCH_DEBOUNCE_MS);
    },
    [performFetch],
  );

  const onMapReady = useCallback(() => {
    setMapReady(true);
  }, []);

  // Initial setup: fires once both prerequisites are true — the native
  // map has done its first layout AND location has resolved. Animates to
  // the user and kicks off the first fetch in a single shot. Guarded by
  // hasCenteredOnUserRef so it only happens once per mount.
  // Doing this in a single combined effect (rather than separate
  // mapReady-only and coords-only effects) avoids a race where one fetch
  // gets silently deduped by the other.
  useEffect(() => {
    if (hasCenteredOnUserRef.current) return;
    if (!mapReady || !location.coords || !mapRef.current) return;
    hasCenteredOnUserRef.current = true;
    const region: Region = {
      latitude: location.coords.lat,
      longitude: location.coords.lon,
      latitudeDelta: INITIAL_LAT_DELTA,
      longitudeDelta: INITIAL_LON_DELTA,
    };
    mapRef.current.animateToRegion(region, 500);
    performFetch(region);
  }, [mapReady, location.coords, performFetch]);

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      abortRef.current?.abort();
    };
  }, []);

  // Recenter on user + reset orientation + zoom to a stop-visible scale,
  // all in ONE animateCamera call. Two parallel animations (e.g.,
  // animateToRegion + animateCamera) end up fighting each other: the
  // partial-Camera call picks up a default altitude that overrides the
  // region's zoom and snaps the map to country level. Specifying every
  // field explicitly avoids that. We pass both `altitude` (iOS) and
  // `zoom` (Android) so the same call works on both platforms.
  const onRecenter = useCallback(() => {
    if (!location.coords || !mapRef.current) return;
    mapRef.current.animateCamera(
      {
        center: {
          latitude: location.coords.lat,
          longitude: location.coords.lon,
        },
        heading: 0,
        pitch: 0,
        altitude: 1500,
        zoom: 15,
      },
      { duration: 400 },
    );
  }, [location.coords]);

  return (
    <View style={styles.root}>
      <MapView
        ref={mapRef}
        style={StyleSheet.absoluteFill}
        initialRegion={initialRegion}
        showsUserLocation
        showsMyLocationButton={false}
        // Strip Apple Maps' default chrome — businesses, 3D buildings,
        // traffic, indoor maps, compass — so transit pins are the only
        // visual noise on the canvas.
        showsPointsOfInterest={false}
        showsBuildings={false}
        showsTraffic={false}
        showsIndoors={false}
        showsCompass={false}
        // Cap how far the user can zoom out. Country/region scale is
        // about as wide as is useful for transit; deeper zoom-out was
        // crashing Apple Maps' tile renderer.
        minZoomLevel={8}
        onMapReady={onMapReady}
        onRegionChangeComplete={onRegionChangeComplete}
      >
        {stops.map((s) => (
          <StopMarker key={s.stop_id} stop={s} />
        ))}
      </MapView>

      {error && (
        <View style={[styles.pillTop, { top: insets.top + 12 }]}>
          <Text style={styles.pillText}>{error}</Text>
        </View>
      )}

      {loading && !error && (
        <View
          style={[
            styles.loadingTopRight,
            { top: insets.top + 12, right: spacing.lg },
          ]}
        >
          <ActivityIndicator size="small" color={colors.accent} />
        </View>
      )}

      {zoomedOut && (
        <View style={[styles.pillBottom, { bottom: insets.bottom + 24 }]}>
          <Text style={styles.pillText}>Zoom in to see stops</Text>
        </View>
      )}

      <Pressable
        onPress={onRecenter}
        disabled={!location.coords}
        style={({ pressed }) => [
          styles.fab,
          { bottom: insets.bottom + 24, right: spacing.lg },
          !location.coords && { opacity: 0.4 },
          pressed && { opacity: 0.7 },
        ]}
        hitSlop={8}
      >
        <Svg width={22} height={22} viewBox="0 0 20 20" fill="none">
          <Circle cx="10" cy="10" r="2.4" fill={colors.accent} />
          <Circle cx="10" cy="10" r="6.5" stroke={colors.text} strokeWidth={1.6} />
          <Path
            d="M10 0.8 L10 3.5 M10 16.5 L10 19.2 M0.8 10 L3.5 10 M16.5 10 L19.2 10"
            stroke={colors.text}
            strokeWidth={1.6}
            strokeLinecap="round"
          />
        </Svg>
      </Pressable>

      {/* If the user denied location, the blue dot won't appear and the
          initial region falls back to Israel center. Surface a small
          permission nudge so the screen isn't silently broken. */}
      {location.status === 'denied' && (
        <Pressable
          onPress={
            location.permanentlyDenied
              ? () => Linking.openSettings()
              : location.retry
          }
          style={({ pressed }) => [
            styles.pillBottom,
            { bottom: insets.bottom + 24 },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={styles.pillText}>
            Location off ·{' '}
            {location.permanentlyDenied ? 'Open Settings' : 'Try again'}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

// Custom-child <Marker>s default to tracksViewChanges={true}, which means
// the native side rebuilds the marker bitmap from the React view tree on
// every parent state change. With ~50 markers + frequent pan/fetch state
// updates, that thrashes the bridge and eventually crashes the JS thread.
// Render once with tracking on so the bitmap captures correctly, then
// disable tracking — the inner view never changes for a given stop.
function StopMarker({ stop }: { stop: NearbyStop }) {
  const [tracking, setTracking] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setTracking(false), 100);
    return () => clearTimeout(t);
  }, []);

  return (
    <Marker
      coordinate={{ latitude: stop.stop_lat, longitude: stop.stop_lon }}
      title={stop.stop_name}
      description={`#${stop.stop_id}`}
      anchor={{ x: 0.5, y: 0.5 }}
      tracksViewChanges={tracking}
    >
      <View style={styles.pin}>
        <ModeIcon kind="bus" size={16} color="#fff" />
      </View>
    </Marker>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  pin: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: colors.accent,
    borderWidth: 2,
    borderColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    // Drop shadow so the badge stays legible over light/satellite map tiles.
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
  fab: {
    position: 'absolute',
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.borderHi,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  pillBottom: {
    position: 'absolute',
    alignSelf: 'center',
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md + 2,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.borderHi,
    borderRadius: radii.md,
  },
  pillTop: {
    position: 'absolute',
    alignSelf: 'center',
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md + 2,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.borderHi,
    borderRadius: radii.md,
  },
  pillText: {
    ...typography.caption,
    color: colors.text,
  },
  loadingTopRight: {
    position: 'absolute',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.full,
    padding: spacing.sm,
  },
});
