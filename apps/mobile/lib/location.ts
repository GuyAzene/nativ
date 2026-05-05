import { useCallback, useEffect, useState } from 'react';
import * as Location from 'expo-location';

export type LocationStatus =
  | 'idle'
  | 'requesting'
  | 'granted'
  | 'denied'
  | 'error';

export type Coords = { lat: number; lon: number };

export type DeviceLocation = {
  status: LocationStatus;
  coords: Coords | null;
  error: string | null;
  // True if the user has previously denied. iOS will not re-prompt — caller
  // should send the user to Settings rather than just calling retry().
  permanentlyDenied: boolean;
  retry: () => void;
};

// Movement threshold (meters) before the watcher emits a new position.
// Filters GPS jitter — typical urban GPS noise is 5-20m, so 50m
// guarantees the user has actually moved before we re-query stops.
const WATCH_DISTANCE_INTERVAL_M = 50;
// Minimum interval (ms) between watcher emissions even when moving
// fast. 30s caps per-driver-update churn on the downstream nearby-
// stops fetch.
const WATCH_TIME_INTERVAL_MS = 30_000;

export function useDeviceLocation(): DeviceLocation {
  const [status, setStatus] = useState<LocationStatus>('idle');
  const [coords, setCoords] = useState<Coords | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [permanentlyDenied, setPermanentlyDenied] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // Subscription returned by watchPositionAsync; cleaned up on
    // unmount or retry. Using a let-binding because the watcher
    // resolves asynchronously after the permission check.
    let subscription: Location.LocationSubscription | null = null;

    (async () => {
      setStatus('requesting');
      setError(null);

      try {
        const perm = await Location.requestForegroundPermissionsAsync();
        if (cancelled) return;

        if (perm.status !== 'granted') {
          setStatus('denied');
          // canAskAgain=false means iOS won't show the system prompt again.
          setPermanentlyDenied(!perm.canAskAgain);
          return;
        }

        // Snappy first paint: fire one immediate position read while
        // the watcher's first emission is still pending. The watcher
        // can take up to its time interval to fire its first event,
        // which would leave the UI on the loading state for 30s+.
        // getCurrentPositionAsync usually returns within 1-3s on a
        // warm GPS.
        try {
          const pos = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          });
          if (cancelled) return;
          setCoords({
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
          });
          setStatus('granted');
          setPermanentlyDenied(false);
        } catch {
          // Initial fetch failed — the watcher below will cover the
          // case once it emits. Don't surface the error yet; the
          // watcher will fall through to its own error handler.
        }

        // Persistent watcher: emits when the device moves
        // ≥ WATCH_DISTANCE_INTERVAL_M, capped to one event per
        // WATCH_TIME_INTERVAL_MS.
        subscription = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.Balanced,
            distanceInterval: WATCH_DISTANCE_INTERVAL_M,
            timeInterval: WATCH_TIME_INTERVAL_MS,
          },
          (pos) => {
            if (cancelled) return;
            setCoords({
              lat: pos.coords.latitude,
              lon: pos.coords.longitude,
            });
            setStatus('granted');
            setPermanentlyDenied(false);
          },
        );
      } catch (err) {
        if (cancelled) return;
        setStatus('error');
        setError(err instanceof Error ? err.message : 'Unknown error');
      }
    })();

    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [tick]);

  const retry = useCallback(() => setTick((t) => t + 1), []);

  return { status, coords, error, permanentlyDenied, retry };
}

// One-shot fresh location query. Used by pull-to-refresh on the home
// screen so the refresh reflects where the device IS RIGHT NOW, not
// the last position the watcher emitted (which can be up to 30s
// stale or 50m off if the user just moved). Callers that need a
// continuous feed should subscribe via useDeviceLocation; this is
// purely for "give me the freshest coords you have, now" actions.
export async function getFreshDeviceCoords(): Promise<Coords | null> {
  try {
    const perm = await Location.getForegroundPermissionsAsync();
    if (perm.status !== 'granted') return null;
    const pos = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    });
    return { lat: pos.coords.latitude, lon: pos.coords.longitude };
  } catch {
    return null;
  }
}
