import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Modal,
  NativeSyntheticEvent,
  NativeScrollEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import { colors, radii, spacing, typography } from '@/lib/design';
import { formatPickedDateTime } from '@/lib/format';

// Days into the future the user can pick. The MoT GTFS feed has 10-day
// validity, so going beyond this would just hit empty calendar windows.
const MAX_FUTURE_DAYS = 10;

// Minute granularity. 1-minute resolution so the user can match any
// MoT departure time exactly.
const MINUTE_STEP = 1;

type Props = {
  value: Date | null; // null = "Now"
  onChange: (next: Date | null) => void;
};

export function DepartTimePicker({ value, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const label = value ? formatPickedDateTime(value) : 'Depart now';

  return (
    <View style={styles.chipRow}>
      <Pressable
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.chip, pressed && { opacity: 0.7 }]}
      >
        <ClockIcon size={14} color={colors.textDim} />
        <Text style={styles.chipText} numberOfLines={1}>
          {value ? label : 'Depart now'}
        </Text>
        <ChevronDown size={12} color={colors.textDim} />
      </Pressable>
      {value && (
        <Pressable
          onPress={() => onChange(null)}
          hitSlop={10}
          style={({ pressed }) => [styles.clearBtn, pressed && { opacity: 0.6 }]}
        >
          <CloseIcon size={12} color={colors.textDim} />
        </Pressable>
      )}

      {open && (
        <PickerSheet
          initialValue={value}
          onClose={() => setOpen(false)}
          onApply={(next) => {
            onChange(next);
            setOpen(false);
          }}
        />
      )}
    </View>
  );
}

// ─── Bottom sheet ────────────────────────────────────────────────────

function PickerSheet({
  initialValue,
  onClose,
  onApply,
}: {
  initialValue: Date | null;
  onClose: () => void;
  onApply: (next: Date) => void;
}) {
  const insets = useSafeAreaInsets();
  const [draft, setDraftRaw] = useState<Date>(
    () => initialValue ?? roundedToNext(new Date(), MINUTE_STEP),
  );

  const days = useMemo(() => buildDays(MAX_FUTURE_DAYS), []);

  // Clamp any draft change so we never end up in the past. If the user
  // is looking at "today" and dials the clock to a time that's already
  // gone, snap forward to the next valid minute. Other days are free.
  const setDraft = useCallback((next: Date) => {
    const now = new Date();
    if (isSameDay(next, now) && next.getTime() < now.getTime()) {
      setDraftRaw(roundedToNext(now, MINUTE_STEP));
    } else {
      setDraftRaw(next);
    }
  }, []);

  // Refresh-on-render ref of the latest draft, so the stable
  // onHour/onMinuteChange callbacks below can read it without going
  // stale. This keeps Wheel's `onIndexChange` prop reference-stable
  // across renders, so the memoised Wheel only re-renders when its
  // value props (selectedIndex, minValueIndex) actually change.
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const onHourChange = useCallback(
    (i: number) => {
      const next = new Date(draftRef.current);
      next.setHours(i, draftRef.current.getMinutes(), 0, 0);
      setDraft(next);
    },
    [setDraft],
  );

  const onMinuteChange = useCallback(
    (i: number) => {
      const next = new Date(draftRef.current);
      next.setMinutes(i * MINUTE_STEP, 0, 0);
      setDraft(next);
    },
    [setDraft],
  );

  return (
    <Modal
      transparent
      visible
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View
        style={[styles.sheet, { paddingBottom: insets.bottom + spacing.lg }]}
      >
        <View style={styles.handle} />

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.dayStripContent}
          style={styles.dayStrip}
        >
          {days.map((d) => (
            <DayChip
              key={d.toISOString()}
              date={d}
              selected={isSameDay(d, draft)}
              onPress={() => {
                const next = new Date(d);
                next.setHours(draft.getHours(), draft.getMinutes(), 0, 0);
                setDraft(next);
              }}
            />
          ))}
        </ScrollView>

        {(() => {
          const now = new Date();
          const draftIsToday = isSameDay(draft, now);
          // Past hours/minutes for "today" — greyed and unselectable.
          // The wheel snaps animated-back if the user lands on one.
          const minHour = draftIsToday ? now.getHours() : 0;
          const minMinute =
            draftIsToday && draft.getHours() === now.getHours()
              ? Math.ceil(now.getMinutes() / MINUTE_STEP)
              : 0;
          return (
            <View style={styles.timeRow}>
              <Wheel
                values={HOUR_VALUES}
                selectedIndex={draft.getHours()}
                minValueIndex={minHour}
                onIndexChange={onHourChange}
              />
              <Text style={styles.timeColon}>:</Text>
              <Wheel
                values={MINUTE_VALUES}
                selectedIndex={Math.round(draft.getMinutes() / MINUTE_STEP)}
                minValueIndex={minMinute}
                onIndexChange={onMinuteChange}
              />
            </View>
          );
        })()}

        <View style={styles.actions}>
          <Pressable
            onPress={onClose}
            style={({ pressed }) => [
              styles.actionBtn,
              styles.cancelBtn,
              pressed && { opacity: 0.6 },
            ]}
          >
            <Text style={styles.cancelText}>Cancel</Text>
          </Pressable>
          <Pressable
            onPress={() => onApply(draft)}
            style={({ pressed }) => [
              styles.actionBtn,
              styles.doneBtn,
              pressed && { opacity: 0.8 },
            ]}
          >
            <Text style={styles.doneText}>Done</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

// ─── Day chip (uniform dimensions, locale-stable date format) ────────

function DayChip({
  date,
  selected,
  onPress,
}: {
  date: Date;
  selected: boolean;
  onPress: () => void;
}) {
  // Use only date components — no "Today" / "Tomorrow" because those
  // wouldn't translate to Hebrew. "Sun 5 May" works in any locale via
  // the formatters' fallbacks and stays the same width across days.
  const weekday = date.toLocaleDateString('en-GB', { weekday: 'short' });
  const dm = date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
  });
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.dayChip,
        selected && styles.dayChipActive,
        pressed && { opacity: 0.7 },
      ]}
    >
      <Text
        style={[styles.dayChipLabel, selected && styles.dayChipLabelActive]}
      >
        {weekday}
      </Text>
      <Text style={[styles.dayChipSub, selected && styles.dayChipSubActive]}>
        {dm}
      </Text>
    </Pressable>
  );
}

// ─── Scrollable wheel for hours / minutes ────────────────────────────

const HOUR_VALUES = Array.from({ length: 24 }, (_, i) => i);
const MINUTE_VALUES = Array.from(
  { length: 60 / MINUTE_STEP },
  (_, i) => i * MINUTE_STEP,
);

const WHEEL_CELL_HEIGHT = 44;
const WHEEL_VISIBLE_ROWS = 5; // odd, so a clear center row

// Number of times the value list is repeated. Odd, so there's a clear
// "middle copy" we can recenter to when the user scrolls toward an
// edge. With memoised cells, mount cost is paid once and the steady
// state cost is just the native scroll-driven interpolations. 3 is
// enough headroom for one full fling either way before recentering
// kicks in (60×3 = 180 minute cells, 24×3 = 72 hour cells).
const WHEEL_REPLICAS = 3;

// Memoised cell: native-driver interpolations stay attached across
// parent re-renders. Without memo, every parent setState (e.g. a day
// chip tap) recreates 200+ animation nodes, which is the bulk of what
// made the picker feel laggy.
const WheelCell = memo(function WheelCell({
  index,
  scrollY,
  value,
  isPast,
}: {
  index: number;
  scrollY: Animated.Value;
  value: number;
  isPast: boolean;
}) {
  const center = index * WHEEL_CELL_HEIGHT;
  // Narrow animation amplitude (0.86 → 1.0 → 0.86 on scale, 0.35 → 1
  // on opacity). Big jumps look choppy on fast flings; subtle changes
  // read as "smooth growth" while costing less per frame.
  const scale = scrollY.interpolate({
    inputRange: [
      center - 2 * WHEEL_CELL_HEIGHT,
      center - WHEEL_CELL_HEIGHT,
      center,
      center + WHEEL_CELL_HEIGHT,
      center + 2 * WHEEL_CELL_HEIGHT,
    ],
    outputRange: [0.78, 0.9, 1.0, 0.9, 0.78],
    extrapolate: 'clamp',
  });
  const opacity = scrollY.interpolate({
    inputRange: [
      center - 2 * WHEEL_CELL_HEIGHT,
      center - WHEEL_CELL_HEIGHT,
      center,
      center + WHEEL_CELL_HEIGHT,
      center + 2 * WHEEL_CELL_HEIGHT,
    ],
    outputRange: [0.3, 0.55, 1, 0.55, 0.3],
    extrapolate: 'clamp',
  });
  return (
    <Animated.View
      style={[
        styles.wheelCell,
        { height: WHEEL_CELL_HEIGHT, opacity, transform: [{ scale }] },
      ]}
    >
      <Text style={[styles.wheelText, isPast && styles.wheelTextPast]}>
        {String(value).padStart(2, '0')}
      </Text>
    </Animated.View>
  );
});

// Memoised so the *minute* wheel skips re-rendering entirely when the
// user only scrolls the hour wheel (and vice-versa) — its props haven't
// changed, so React.memo's default reference comparison short-circuits
// the whole subtree.
const Wheel = memo(function Wheel({
  values,
  selectedIndex,
  onIndexChange,
  minValueIndex = 0,
}: {
  values: number[];
  selectedIndex: number;
  onIndexChange: (next: number) => void;
  // Indices below this are "past" — visually greyed, and if the user
  // scrolls onto one we snap-back to it animated (Apple-style).
  minValueIndex?: number;
}) {
  const ref = useRef<ScrollView>(null);
  const lastReportedIndex = useRef(selectedIndex);
  // Tracks whether a touch is currently active on this wheel. We only
  // run the recenter scrollTo when the user is NOT dragging — otherwise
  // a programmatic jump mid-fling can break the wheel's feel and even
  // wedge it in a frozen state.
  const isDraggingRef = useRef(false);
  const padTop = (WHEEL_CELL_HEIGHT * (WHEEL_VISIBLE_ROWS - 1)) / 2;
  const wheelHeight = WHEEL_CELL_HEIGHT * WHEEL_VISIBLE_ROWS;

  const baseOffset = Math.floor(WHEEL_REPLICAS / 2) * values.length;
  // Seed the animated scroll position to the cell we want highlighted.
  // Without this the value starts at 0 and every cell renders at the
  // far end of the interpolation (small + faded) until the user nudges
  // the wheel — which is what made the picker look "dead" on open.
  const scrollY = useRef(
    new Animated.Value((baseOffset + selectedIndex) * WHEEL_CELL_HEIGHT),
  ).current;
  const replicated = useMemo(() => {
    const out: number[] = [];
    for (let r = 0; r < WHEEL_REPLICAS; r++) out.push(...values);
    return out;
  }, [values]);

  const yForIndex = (idx: number) =>
    (baseOffset + idx) * WHEEL_CELL_HEIGHT;

  // Sync external value → scroll position when the change didn't come
  // from our own scroll callback. Animated so a parent-driven snap
  // (e.g. clamping to "now") visibly glides into place.
  useEffect(() => {
    if (lastReportedIndex.current === selectedIndex) return;
    ref.current?.scrollTo({ y: yForIndex(selectedIndex), animated: true });
    lastReportedIndex.current = selectedIndex;
  }, [selectedIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  // Initial position — instant.
  useEffect(() => {
    ref.current?.scrollTo({ y: yForIndex(selectedIndex), animated: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onMomentumEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = e.nativeEvent.contentOffset.y;
    const rawCellIdx = Math.round(y / WHEEL_CELL_HEIGHT);
    let valueIdx =
      ((rawCellIdx % values.length) + values.length) % values.length;

    // Apple-style snap-back: if the user lands on a disallowed (past)
    // value, glide back to the first valid one. Always animate this —
    // even if the user's already started a new gesture, the visible
    // glide is what tells them "you can't go there".
    if (valueIdx < minValueIndex) {
      valueIdx = minValueIndex;
      ref.current?.scrollTo({ y: yForIndex(valueIdx), animated: true });
    } else if (
      rawCellIdx !== baseOffset + valueIdx &&
      !isDraggingRef.current
    ) {
      // Drifted off the middle replica — recenter so the wheel can
      // keep looping. Skip if the user is already dragging again,
      // otherwise the jump fights their gesture and the wheel can
      // wedge in a stuck position.
      ref.current?.scrollTo({ y: yForIndex(valueIdx), animated: false });
    }

    if (valueIdx !== lastReportedIndex.current) {
      lastReportedIndex.current = valueIdx;
      onIndexChange(valueIdx);
    }
  };

  return (
    <View style={[styles.wheel, { height: wheelHeight }]}>
      {/* Translucent highlight band marking the selected row. Stays put
          regardless of scroll state, so the user always sees where the
          selection lives — even before the wheel has moved. */}
      <View
        pointerEvents="none"
        style={[styles.wheelHighlightBand, { top: padTop }]}
      />
      <View
        pointerEvents="none"
        style={[styles.wheelIndicatorTop, { top: padTop }]}
      />
      <View
        pointerEvents="none"
        style={[
          styles.wheelIndicatorBottom,
          { top: padTop + WHEEL_CELL_HEIGHT },
        ]}
      />
      <Animated.ScrollView
        ref={ref as any}
        showsVerticalScrollIndicator={false}
        snapToInterval={WHEEL_CELL_HEIGHT}
        // "fast" matches iOS UIPickerView better than the 0.998 default —
        // crisper deceleration without feeling abrupt.
        decelerationRate="fast"
        onScrollBeginDrag={() => {
          isDraggingRef.current = true;
        }}
        onScrollEndDrag={() => {
          isDraggingRef.current = false;
        }}
        onMomentumScrollEnd={onMomentumEnd}
        scrollEventThrottle={1}
        onScroll={Animated.event(
          [{ nativeEvent: { contentOffset: { y: scrollY } } }],
          { useNativeDriver: true },
        )}
        contentContainerStyle={{ paddingVertical: padTop }}
      >
        {replicated.map((v, i) => {
          // "Past" only applies within the middle replica's value
          // mapping — using % values.length keeps it correct across
          // every replica.
          const cellValueIdx = i % values.length;
          const isPast = cellValueIdx < minValueIndex;
          return (
            <WheelCell
              key={i}
              index={i}
              scrollY={scrollY}
              value={v}
              isPast={isPast}
            />
          );
        })}
      </Animated.ScrollView>
    </View>
  );
});

// ─── Helpers ─────────────────────────────────────────────────────────

function buildDays(n: number): Date[] {
  const out: Date[] = [];
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  for (let i = 0; i <= n; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    out.push(d);
  }
  return out;
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function roundedToNext(d: Date, step: number): Date {
  const out = new Date(d);
  const rem = out.getMinutes() % step;
  if (rem !== 0) out.setMinutes(out.getMinutes() + (step - rem), 0, 0);
  else out.setSeconds(0, 0);
  return out;
}

// ─── Inline icons ────────────────────────────────────────────────────

function ClockIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path
        d="M8 1.6 a6.4 6.4 0 1 0 0 12.8 a6.4 6.4 0 0 0 0 -12.8 z M8 4.5 V8 L10.5 9.5"
        stroke={color}
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function ChevronDown({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path
        d="M4 6 L8 10 L12 6"
        stroke={color}
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function CloseIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path
        d="M4 4 L12 12 M12 4 L4 12"
        stroke={color}
        strokeWidth={1.6}
        strokeLinecap="round"
      />
    </Svg>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────

const DAY_CHIP_WIDTH = 64;

const styles = StyleSheet.create({
  chipRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  chip: {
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
  chipText: {
    ...typography.caption,
    color: colors.text,
  },
  clearBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
  },

  backdrop: {
    position: 'absolute',
    inset: 0,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.panel,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    borderTopWidth: 1,
    borderColor: colors.borderHi,
    paddingTop: spacing.sm,
  },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.borderHi,
    marginBottom: spacing.md,
  },

  // Day strip
  dayStrip: {
    maxHeight: 70,
  },
  dayStripContent: {
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
    alignItems: 'center',
  },
  dayChip: {
    width: DAY_CHIP_WIDTH,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
  },
  dayChipActive: {
    backgroundColor: colors.accentDim,
    borderColor: colors.accent,
  },
  dayChipLabel: {
    ...typography.bodyEmphasis,
    fontSize: 13,
    color: colors.text,
  },
  dayChipLabelActive: {
    color: colors.accent,
  },
  dayChipSub: {
    ...typography.tiny,
    color: colors.textMute,
    marginTop: 2,
  },
  dayChipSubActive: {
    color: colors.accent,
  },

  // Time wheels
  timeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.lg,
    gap: spacing.md,
  },
  wheel: {
    width: 90,
    overflow: 'hidden',
  },
  wheelCell: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  wheelText: {
    fontFamily: typography.fontFamily.mono,
    fontSize: 30,
    fontWeight: '600',
    // Brightness comes from the cell's animated opacity; the base color
    // is the bright text color so the centered cell pops naturally.
    color: colors.text,
    letterSpacing: -1,
  },
  wheelTextPast: {
    // Past times for "today" — visible but unreachable. Animated
    // snap-back returns the wheel to the next valid value if the user
    // releases on one.
    color: colors.textMute,
    opacity: 0.45,
  },
  wheelHighlightBand: {
    position: 'absolute',
    height: WHEEL_CELL_HEIGHT,
    left: 0,
    right: 0,
    // Subtle light overlay on dark, iOS-picker style. Frames the
    // selected row without dimming it.
    backgroundColor: 'rgba(255,255,255,0.06)',
    borderRadius: radii.sm,
  },
  wheelIndicatorTop: {
    position: 'absolute',
    height: 1,
    backgroundColor: colors.borderHi,
    left: 0,
    right: 0,
  },
  wheelIndicatorBottom: {
    position: 'absolute',
    height: 1,
    backgroundColor: colors.borderHi,
    left: 0,
    right: 0,
  },
  timeColon: {
    fontFamily: typography.fontFamily.mono,
    fontSize: 28,
    fontWeight: '500',
    color: colors.textDim,
  },

  // Actions
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  actionBtn: {
    flex: 1,
    paddingVertical: spacing.md,
    borderRadius: radii.md,
    alignItems: 'center',
  },
  cancelBtn: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: colors.border,
  },
  doneBtn: {
    backgroundColor: colors.accent,
  },
  cancelText: {
    ...typography.bodyEmphasis,
    color: colors.text,
  },
  doneText: {
    ...typography.bodyEmphasis,
    color: '#0a0a0a',
  },
});
