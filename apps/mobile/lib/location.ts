import { useCallback, useEffect, useRef, useState } from 'react';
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

export function useDeviceLocation(): DeviceLocation {
  const [status, setStatus] = useState<LocationStatus>('idle');
  const [coords, setCoords] = useState<Coords | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [permanentlyDenied, setPermanentlyDenied] = useState(false);
  const [tick, setTick] = useState(0);

  // Cancel in-flight request if the component unmounts mid-fetch or retry
  // is invoked while a request is already running.
  const abortedRef = useRef(false);

  useEffect(() => {
    abortedRef.current = false;
    let cancelled = false;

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

        const pos = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        if (cancelled) return;

        setCoords({ lat: pos.coords.latitude, lon: pos.coords.longitude });
        setStatus('granted');
        setPermanentlyDenied(false);
      } catch (err) {
        if (cancelled) return;
        setStatus('error');
        setError(err instanceof Error ? err.message : 'Unknown error');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [tick]);

  const retry = useCallback(() => setTick((t) => t + 1), []);

  return { status, coords, error, permanentlyDenied, retry };
}
