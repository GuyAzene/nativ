import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInput as TextInputType,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import Svg, { Circle, Path } from 'react-native-svg';
import { colors, radii, spacing, typography } from '@/lib/design';
import { geocode, type GeocodeResult } from '@/lib/api';
import { useDeviceLocation } from '@/lib/location';
import { ModeIcon } from '@/components/ModeIcon';
import { DepartTimePicker } from '@/components/DepartTimePicker';

const GEOCODE_DEBOUNCE_MS = 250;

type Field = 'from' | 'to';

type Picked = { lat: number; lon: number; label: string };

export default function SearchScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const location = useDeviceLocation();

  const fromInputRef = useRef<TextInputType>(null);
  const toInputRef = useRef<TextInputType>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // From state
  const [fromText, setFromText] = useState('');
  const [fromCoords, setFromCoords] = useState<Picked | null>(null);
  // "My location" is treated as a special selected value, not a string
  // the user is typing. When the flag is true, the input renders empty
  // text with the placeholder "My location" in the bright color so it
  // looks chosen, and the autocomplete debounce is skipped (otherwise
  // we'd be searching for the literal phrase "My location").
  const [fromUseMyLocation, setFromUseMyLocation] = useState<boolean>(true);

  // To state — mirrors From for the "My location" pattern.
  const [toText, setToText] = useState('');
  const [toCoords, setToCoords] = useState<Picked | null>(null);
  const [toUseMyLocation, setToUseMyLocation] = useState<boolean>(false);

  // When the user taps a field that's currently in my-location mode,
  // we clear the flag so they can type from scratch. If they then blur
  // without typing or picking anything, restore the flag silently.
  // Tracked via refs so it doesn't drive re-renders.
  const fromMyLocPendingRef = useRef(false);
  const toMyLocPendingRef = useRef(false);

  // Active field + autocomplete state
  const [activeField, setActiveField] = useState<Field>('to');
  const [results, setResults] = useState<GeocodeResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);

  // Depart-at picker. null = "now" (current behavior); a Date = leave at
  // that time. Rolls forward into the route plan as a `time` URL param.
  const [departTime, setDepartTime] = useState<Date | null>(null);

  // If location was never granted, the "my location" mode shouldn't
  // show in either box — flip it off as soon as we know the answer.
  useEffect(() => {
    if (location.status === 'denied' || location.status === 'error') {
      setFromUseMyLocation(false);
      setToUseMyLocation(false);
      fromMyLocPendingRef.current = false;
      toMyLocPendingRef.current = false;
    }
  }, [location.status]);

  // Auto-focus the To input on mount.
  useEffect(() => {
    const t = setTimeout(() => toInputRef.current?.focus(), 150);
    return () => clearTimeout(t);
  }, []);

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      abortRef.current?.abort();
    };
  }, []);

  const activeText = activeField === 'from' ? fromText : toText;
  const bias = useMemo(
    () =>
      location.coords
        ? { lat: location.coords.lat, lon: location.coords.lon }
        : undefined,
    [location.coords],
  );

  // Debounced geocode tied to the active field's text.
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    abortRef.current?.abort();

    const trimmed = activeText.trim();
    if (trimmed.length === 0) {
      setResults([]);
      setSearching(false);
      setError(null);
      setHasSearched(false);
      return;
    }

    debounceRef.current = setTimeout(() => {
      const controller = new AbortController();
      abortRef.current = controller;
      setSearching(true);
      geocode(trimmed, bias, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          setResults(res);
          setError(null);
          setHasSearched(true);
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          console.error('[search] geocode failed:', err);
          setError("Couldn't search. Try again.");
        })
        .finally(() => {
          if (abortRef.current === controller) {
            setSearching(false);
            abortRef.current = null;
          }
        });
    }, GEOCODE_DEBOUNCE_MS);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [activeText, bias]);

  const isFromFilled = fromUseMyLocation || fromCoords !== null;
  const isToFilled = toCoords !== null;

  const navigateToResults = useCallback(
    (next: { from: Picked; to: Picked }) => {
      router.push({
        pathname: '/results',
        params: {
          fromLat: String(next.from.lat),
          fromLon: String(next.from.lon),
          fromLabel: next.from.label,
          toLat: String(next.to.lat),
          toLon: String(next.to.lon),
          toLabel: next.to.label,
          ...(departTime ? { time: departTime.toISOString() } : {}),
        },
      });
    },
    [router, departTime],
  );

  const tryNavigate = useCallback(
    (
      newFromUseMyLocation: boolean,
      newFromCoords: Picked | null,
      newToUseMyLocation: boolean,
      newToCoords: Picked | null,
    ) => {
      const myLocPicked: Picked | null = location.coords
        ? {
            lat: location.coords.lat,
            lon: location.coords.lon,
            label: 'My location',
          }
        : null;
      const from = newFromUseMyLocation ? myLocPicked : newFromCoords;
      const to = newToUseMyLocation ? myLocPicked : newToCoords;
      if (from && to) {
        navigateToResults({ from, to });
        return true;
      }
      return false;
    },
    [location.coords, navigateToResults],
  );

  const onPickResult = useCallback(
    (result: GeocodeResult) => {
      const picked: Picked = {
        lat: result.lat,
        lon: result.lon,
        label: result.name,
      };
      if (activeField === 'from') {
        fromMyLocPendingRef.current = false;
        setFromUseMyLocation(false);
        setFromCoords(picked);
        setFromText(result.name);
        if (tryNavigate(false, picked, toUseMyLocation, toCoords)) return;
        if (!toUseMyLocation && !toCoords) {
          setActiveField('to');
          setTimeout(() => toInputRef.current?.focus(), 0);
        }
      } else {
        toMyLocPendingRef.current = false;
        setToUseMyLocation(false);
        setToCoords(picked);
        setToText(result.name);
        if (tryNavigate(fromUseMyLocation, fromCoords, false, picked)) return;
        if (!fromUseMyLocation && !fromCoords) {
          setActiveField('from');
          setTimeout(() => fromInputRef.current?.focus(), 0);
        }
      }
    },
    [
      activeField,
      fromCoords,
      fromUseMyLocation,
      toCoords,
      toUseMyLocation,
      tryNavigate,
    ],
  );

  const onFromChangeText = useCallback((text: string) => {
    // User is committing to a typed search — abandon any pending
    // my-location restoration that the focus handler armed.
    fromMyLocPendingRef.current = false;
    setFromText(text);
    setFromUseMyLocation(false);
    setFromCoords(null);
  }, []);

  const onToChangeText = useCallback((text: string) => {
    toMyLocPendingRef.current = false;
    setToText(text);
    setToUseMyLocation(false);
    setToCoords(null);
  }, []);

  const onFromFocus = useCallback(() => {
    setActiveField('from');
    // Tapping a my-location box dismisses it so the user can type
    // freely. The `pending` flag remembers we did this so onBlur can
    // silently restore my-location if nothing was typed/picked.
    if (fromUseMyLocation) {
      fromMyLocPendingRef.current = true;
      setFromUseMyLocation(false);
    }
  }, [fromUseMyLocation]);

  const onToFocus = useCallback(() => {
    setActiveField('to');
    if (toUseMyLocation) {
      toMyLocPendingRef.current = true;
      setToUseMyLocation(false);
    }
  }, [toUseMyLocation]);

  const onFromBlur = useCallback(() => {
    if (!fromMyLocPendingRef.current) return;
    fromMyLocPendingRef.current = false;
    if (fromText.trim() === '' && !fromCoords) {
      setFromUseMyLocation(true);
    }
  }, [fromText, fromCoords]);

  const onToBlur = useCallback(() => {
    if (!toMyLocPendingRef.current) return;
    toMyLocPendingRef.current = false;
    if (toText.trim() === '' && !toCoords) {
      setToUseMyLocation(true);
    }
  }, [toText, toCoords]);

  const onClearFrom = useCallback(() => {
    fromMyLocPendingRef.current = false;
    setFromText('');
    setFromCoords(null);
    setFromUseMyLocation(false);
    fromInputRef.current?.focus();
    setActiveField('from');
  }, []);

  // Apply "My location" to the active field. Invariant: only ONE of
  // (From, To) can be "My location" at a time — applying to one side
  // strips it from the other. Otherwise the trip would be a 0m loop.
  const onUseMyLocation = useCallback(() => {
    if (!location.coords) return;

    if (activeField === 'from') {
      fromMyLocPendingRef.current = false;
      setFromUseMyLocation(true);
      setFromText('');
      setFromCoords(null);
      // Strip my-location from To regardless of which form (flag or
      // legacy `toCoords.label`) it was stored in.
      let nextToUseMyLoc = toUseMyLocation;
      if (toUseMyLocation) {
        toMyLocPendingRef.current = false;
        setToUseMyLocation(false);
        nextToUseMyLoc = false;
      }
      if (tryNavigate(true, null, nextToUseMyLoc, toCoords)) return;
      if (!nextToUseMyLoc && !toCoords) {
        setActiveField('to');
        setTimeout(() => toInputRef.current?.focus(), 0);
      }
    } else {
      toMyLocPendingRef.current = false;
      setToUseMyLocation(true);
      setToText('');
      setToCoords(null);
      let nextFromUseMyLoc = fromUseMyLocation;
      if (fromUseMyLocation) {
        fromMyLocPendingRef.current = false;
        setFromUseMyLocation(false);
        nextFromUseMyLoc = false;
      }
      if (tryNavigate(nextFromUseMyLoc, fromCoords, true, null)) return;
      if (!nextFromUseMyLoc && !fromCoords) {
        setActiveField('from');
        setTimeout(() => fromInputRef.current?.focus(), 0);
      }
    }
  }, [
    activeField,
    location.coords,
    toCoords,
    toUseMyLocation,
    fromCoords,
    fromUseMyLocation,
    tryNavigate,
  ]);

  const onSwap = useCallback(() => {
    // Snapshot both sides, then assign in mirror. My-location is a
    // boolean flag, not a coords-with-label, so it travels alongside.
    const oldFromUseMyLoc = fromUseMyLocation;
    const oldFromCoords = fromCoords;
    const oldFromText = fromText;
    const oldToUseMyLoc = toUseMyLocation;
    const oldToCoords = toCoords;
    const oldToText = toText;

    setFromUseMyLocation(oldToUseMyLoc);
    setFromCoords(oldToCoords);
    setFromText(oldToUseMyLoc ? '' : oldToText);

    setToUseMyLocation(oldFromUseMyLoc);
    setToCoords(oldFromCoords);
    setToText(oldFromUseMyLoc ? '' : oldFromText);

    fromMyLocPendingRef.current = false;
    toMyLocPendingRef.current = false;
  }, [
    fromUseMyLocation,
    fromCoords,
    fromText,
    toUseMyLocation,
    toCoords,
    toText,
  ]);

  const onClearTo = useCallback(() => {
    toMyLocPendingRef.current = false;
    setToText('');
    setToCoords(null);
    setToUseMyLocation(false);
    toInputRef.current?.focus();
    setActiveField('to');
  }, []);

  return (
    <KeyboardAvoidingView
      style={[styles.root, { paddingTop: insets.top }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* Header */}
      <View style={styles.header}>
        <Pressable
          onPress={() => router.back()}
          hitSlop={12}
          style={({ pressed }) => [
            styles.backButton,
            pressed && { opacity: 0.6 },
          ]}
        >
          <BackIcon color={colors.text} />
        </Pressable>
        <Text style={styles.headerTitle}>Plan a trip</Text>
        <View style={styles.backButton} />
      </View>

      {/* Inputs + swap button */}
      <View style={styles.inputsBlock}>
        <View style={styles.inputRow}>
          <View style={styles.dotColumn}>
            <View style={[styles.dot, styles.dotFrom]} />
            <View style={styles.dotConnector} />
          </View>
          <TextInput
            ref={fromInputRef}
            value={fromUseMyLocation ? '' : fromText}
            onChangeText={onFromChangeText}
            onFocus={onFromFocus}
            onBlur={onFromBlur}
            placeholder={fromUseMyLocation ? 'My location' : 'From'}
            placeholderTextColor={
              fromUseMyLocation ? colors.text : colors.textDim
            }
            style={[
              styles.input,
              activeField === 'from' && styles.inputActive,
            ]}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            // Force LTR text alignment so the field doesn't jump
            // sides when the user toggles between Hebrew and English
            // keyboard languages. (Hebrew characters still render
            // RTL within their own cluster.)
            textAlign="left"
          />
          {!fromUseMyLocation && fromText.length > 0 && (
            <ClearButton onPress={onClearFrom} />
          )}
          {activeField === 'from' && searching && (
            <ActivityIndicator
              size="small"
              color={colors.textDim}
              style={styles.inputSpinner}
            />
          )}
        </View>

        <View style={styles.inputRow}>
          <View style={styles.dotColumn}>
            <View style={[styles.dot, styles.dotTo]} />
          </View>
          <TextInput
            ref={toInputRef}
            value={toUseMyLocation ? '' : toText}
            onChangeText={onToChangeText}
            onFocus={onToFocus}
            onBlur={onToBlur}
            placeholder={toUseMyLocation ? 'My location' : 'Where to?'}
            placeholderTextColor={
              toUseMyLocation ? colors.text : colors.textDim
            }
            style={[
              styles.input,
              activeField === 'to' && styles.inputActive,
            ]}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            textAlign="left"
          />
          {!toUseMyLocation && toText.length > 0 && (
            <ClearButton onPress={onClearTo} />
          )}
          {activeField === 'to' && searching && (
            <ActivityIndicator
              size="small"
              color={colors.textDim}
              style={styles.inputSpinner}
            />
          )}
        </View>

        {/* Swap origin ↔ destination. Resolves "My location" to coords
            on swap so the destination becomes a fixed point and the
            origin can then be searched for someone else. */}
        <Pressable
          onPress={onSwap}
          hitSlop={8}
          style={({ pressed }) => [
            styles.swapButton,
            pressed && { opacity: 0.6 },
          ]}
        >
          <SwapIcon size={16} color={colors.text} />
        </Pressable>
      </View>

      {/* Depart-at picker */}
      <View style={styles.departRow}>
        <DepartTimePicker value={departTime} onChange={setDepartTime} />
      </View>

      {/* Results / error / hints */}
      {error && (
        <View style={styles.errorPill}>
          <Text style={styles.errorPillText}>{error}</Text>
        </View>
      )}

      <FlatList
        style={styles.resultsList}
        contentContainerStyle={{ paddingBottom: insets.bottom + spacing.xl }}
        data={results}
        // MOTIS occasionally returns multiple hits sharing the same id
        // (or an empty/placeholder id like "$"), so suffix with the
        // index to keep React's keys unique.
        keyExtractor={(item, index) => `${item.id}-${index}`}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => (
          <ResultRow result={item} onPress={() => onPickResult(item)} />
        )}
        // "Use my location" appears as the first row of the suggestions
        // — for both From and To, so the user can plan a trip ending at
        // their current spot if they're checking on someone else's
        // behalf. Only shown when location is available and NEITHER
        // box is already set to my-location: tapping it would just
        // strip-and-swap, which looks like nothing happened.
        ListHeaderComponent={() => {
          if (!location.coords) return null;
          if (fromUseMyLocation || toUseMyLocation) return null;
          return (
            <Pressable
              onPress={onUseMyLocation}
              style={({ pressed }) => [
                styles.resultRow,
                pressed && { backgroundColor: colors.panelHi },
              ]}
            >
              <View style={styles.resultIconAccent}>
                <LocationArrowIcon size={16} color={colors.accent} />
              </View>
              <View style={styles.resultText}>
                <Text style={styles.resultName} numberOfLines={1}>
                  Use my location
                </Text>
                <Text style={styles.resultDescription} numberOfLines={1}>
                  {activeField === 'from' ? 'as origin' : 'as destination'}
                </Text>
              </View>
            </Pressable>
          );
        }}
        ListEmptyComponent={() => {
          const trimmed = activeText.trim();
          if (trimmed.length === 0) {
            return (
              <View style={styles.emptyBox}>
                <Text style={styles.emptyText}>
                  Tap to search for a stop
                </Text>
              </View>
            );
          }
          if (searching) return null;
          if (hasSearched && !error) {
            return (
              <View style={styles.emptyBox}>
                <Text style={styles.emptyText}>No matches</Text>
              </View>
            );
          }
          return null;
        }}
      />
    </KeyboardAvoidingView>
  );
}

// ─── Result row ──────────────────────────────────────────────────────

function ResultRow({
  result,
  onPress,
}: {
  result: GeocodeResult;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.resultRow,
        pressed && { backgroundColor: colors.panelHi },
      ]}
    >
      <View style={styles.resultIcon}>
        <ModeIcon kind="bus" size={18} color={colors.text} />
      </View>
      <View style={styles.resultText}>
        <Text style={styles.resultName} numberOfLines={1}>
          {result.name}
        </Text>
        {result.description && (
          <Text style={styles.resultDescription} numberOfLines={1}>
            {result.description}
          </Text>
        )}
      </View>
    </Pressable>
  );
}

// ─── Inline icons ────────────────────────────────────────────────────

function BackIcon({ color }: { color: string }) {
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
      <Path
        d="M15 18 L9 12 L15 6"
        stroke={color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function SwapIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path
        d="M3 5 L13 5 L10 2 M13 11 L3 11 L6 14"
        stroke={color}
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function LocationArrowIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path
        d="M8 1.5 L13.5 13.5 L8 11 L2.5 13.5 Z"
        stroke={color}
        strokeWidth={1.5}
        strokeLinejoin="round"
        fill={color}
        fillOpacity={0.12}
      />
    </Svg>
  );
}

function ClearButton({ onPress }: { onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={12}
      style={({ pressed }) => [
        styles.clearButton,
        pressed && { opacity: 0.6 },
      ]}
    >
      <Svg width={16} height={16} viewBox="0 0 16 16" fill="none">
        <Path
          d="M4 4 L12 12 M12 4 L4 12"
          stroke={colors.textDim}
          strokeWidth={1.6}
          strokeLinecap="round"
        />
      </Svg>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  backButton: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
    ...typography.bodyEmphasis,
    color: colors.text,
  },
  inputsBlock: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.lg,
    gap: spacing.sm,
    position: 'relative',
  },
  swapButton: {
    position: 'absolute',
    right: spacing.lg + spacing.md,
    top: spacing.sm + 52 - 18, // vertically center between the two 52px input rows (52 + 8 gap = 60 stride; midpoint at 52)
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.borderHi,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingLeft: spacing.md,
    paddingRight: spacing.sm,
    height: 52,
  },
  dotColumn: {
    width: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  dotFrom: {
    backgroundColor: colors.textDim,
  },
  dotTo: {
    backgroundColor: colors.accent,
  },
  // Connector visually links the From dot to the To dot. Sits below the
  // dot, extending into the gap between the two input rows.
  dotConnector: {
    position: 'absolute',
    top: 18,
    width: 2,
    height: 22,
    backgroundColor: colors.border,
  },
  input: {
    flex: 1,
    marginLeft: spacing.md,
    color: colors.text,
    ...typography.body,
    height: '100%',
    paddingVertical: 0,
  },
  inputActive: {
    color: colors.text,
  },
  inputSpinner: {
    marginLeft: spacing.xs,
  },
  clearButton: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  departRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
  },
  departChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radii.sm,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
  },
  departChipActive: {
    borderColor: colors.accent,
  },
  departChipText: {
    ...typography.caption,
    color: colors.text,
  },
  departReset: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radii.sm,
    backgroundColor: colors.accentDim,
  },
  departResetText: {
    ...typography.bodyEmphasis,
    fontSize: 12,
    color: colors.accent,
  },
  pickerWrap: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
    backgroundColor: colors.panel,
    marginHorizontal: spacing.lg,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: spacing.md,
  },
  errorPill: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    backgroundColor: 'rgba(234,179,8,0.07)',
    borderWidth: 1,
    borderColor: 'rgba(234,179,8,0.20)',
    borderRadius: radii.sm,
  },
  errorPillText: {
    ...typography.caption,
    color: colors.warn,
  },
  resultsList: {
    flex: 1,
  },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.md,
  },
  resultIcon: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.05)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  resultIconAccent: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.accentDim,
    alignItems: 'center',
    justifyContent: 'center',
  },
  resultText: {
    flex: 1,
    minWidth: 0,
  },
  resultName: {
    ...typography.bodyEmphasis,
    color: colors.text,
  },
  resultDescription: {
    ...typography.caption,
    color: colors.textDim,
    marginTop: 1,
  },
  emptyBox: {
    paddingVertical: spacing.xxl,
    alignItems: 'center',
  },
  emptyText: {
    ...typography.caption,
    color: colors.textDim,
  },
});
