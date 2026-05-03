import { useEffect, useState } from 'react';
import {
  Alert,
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
} from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Path, Circle, Rect } from 'react-native-svg';
import { useQuery } from 'convex/react';
import { api } from '../../../convex/convex/_generated/api';
import { authClient } from '@/lib/auth-client';
import { colors, spacing, radii, typography } from '@/lib/design';
import { Card } from '@/components/Card';
import { Chevron } from '@/components/Chevron';
import { LineBadge } from '@/components/LineBadge';
import { ModeIcon } from '@/components/ModeIcon';
import { PulseDot } from '@/components/PulseDot';
import { SectionHeader } from '@/components/SectionHeader';

// ─── Fake data (Phase 4 mockup; wired to real API in a later phase) ──

type StopKind = 'bus' | 'rail' | 'lightRail';

type Departure = {
  line: string;
  dest: string;
  min: number;
  live: boolean;
  note?: string;
};

type StopData = {
  id: string;
  name: string;
  kind: StopKind;
  distance: string;
  lines: string[];
  alert: boolean;
  departures: Departure[];
};

const STOPS_DATA: StopData[] = [
  {
    id: 's1',
    name: 'כיכר דיזנגוף/ריינס',
    kind: 'bus',
    distance: '120 m',
    lines: ['61', '480', '249'],
    alert: false,
    departures: [
      { line: '61', dest: 'תל אביב יפו · רכבת מרכז', min: 2, live: true },
      { line: '61', dest: 'תל אביב יפו · רכבת מרכז', min: 8, live: true },
      { line: '480', dest: 'ירושלים · תחנה מרכזית', min: 5, live: true, note: 'אחרון לפני הפסקת חצות' },
      { line: '249', dest: 'בת ים · ירדן', min: 14, live: false },
    ],
  },
  {
    id: 's2',
    name: 'דיזנגוף סנטר/דיזנגוף',
    kind: 'lightRail',
    distance: '320 m',
    lines: ['LR1', '5'],
    alert: false,
    departures: [
      { line: 'LR1', dest: 'פתח תקווה · קרית אריה', min: 3, live: true },
      { line: '5', dest: 'חיפה · מרכז השמונה', min: 7, live: true },
    ],
  },
  {
    id: 's3',
    name: 'ארלוזורוב/בלוך',
    kind: 'bus',
    distance: '480 m',
    lines: ['480', '249'],
    alert: true,
    departures: [
      { line: '480', dest: 'ירושלים · תחנה מרכזית', min: 4, live: true },
      { line: '249', dest: 'בת ים · ירדן', min: 11, live: false, note: 'תדירות מופחתת' },
    ],
  },
];

// ─── Screen ───────────────────────────────────────────────────────────

export default function HomeTab() {
  const user = useQuery(api.auth.getCurrentUser);
  const displayName = user?.name ?? user?.email ?? 'there';
  const initial = (displayName[0] ?? '?').toUpperCase();

  const [expandedStop, setExpandedStop] = useState<string | null>('s1');

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.scrollContent}
      showsVerticalScrollIndicator={false}
    >
      <GreetingHeader name={displayName} initial={initial} />
      <SearchBar />

      <View style={styles.gap} />
      <SectionHeader label="Saved" />
      <SavedRoutes />

      <View style={styles.gap} />
      <ServiceAlertChip />

      <View style={styles.gap} />
      <SectionHeader
        label="Nearby"
        trailing={<Text style={styles.trailingMono}>Refresh</Text>}
      />
      <View style={styles.stopsList}>
        {STOPS_DATA.map((stop) => (
          <NearbyStop
            key={stop.id}
            stop={stop}
            expanded={expandedStop === stop.id}
            onToggle={() =>
              setExpandedStop(expandedStop === stop.id ? null : stop.id)
            }
          />
        ))}
      </View>
    </ScrollView>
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
  return (
    <View style={styles.searchWrap}>
      <Pressable
        onPress={() => console.log('search tapped')}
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

// ─── SavedRoutes ─────────────────────────────────────────────────────

type SavedRoute = {
  id: string;
  label: string;
  sub: string;
  icon: 'home' | 'work';
  eta: string;
  etaUnit: string;
  line: string;
};

const SAVED_ROUTES: SavedRoute[] = [
  { id: 'home', label: 'Home', sub: 'via 61 · 18 min', icon: 'home', eta: '4', etaUnit: 'min', line: '61' },
  { id: 'work', label: 'Work', sub: 'via 480', icon: 'work', eta: '12', etaUnit: 'min', line: '480' },
];

function SavedRoutes() {
  return (
    <View style={styles.savedGrid}>
      {SAVED_ROUTES.map((it) => (
        <Card
          key={it.id}
          padding={spacing.md}
          style={styles.savedCard}
          onPress={() => console.log('saved tapped:', it.id)}
        >
          <View style={styles.savedTop}>
            <View style={styles.savedIconBox}>
              {it.icon === 'home' ? (
                <HomeIcon size={14} color={colors.text} />
              ) : (
                <WorkIcon size={14} color={colors.text} />
              )}
            </View>
            <Text style={styles.savedLabel} numberOfLines={1}>
              {it.label}
            </Text>
            <LineBadge id={it.line} size={18} />
          </View>
          <View>
            <View style={styles.savedEtaRow}>
              <Text style={styles.savedEta}>{it.eta}</Text>
              <Text style={styles.savedEtaUnit}>{it.etaUnit}</Text>
              <Text style={styles.savedLeaveNow}>leave now</Text>
            </View>
            <Text style={styles.savedSub}>{it.sub}</Text>
          </View>
        </Card>
      ))}
    </View>
  );
}

// ─── ServiceAlertChip ───────────────────────────────────────────────

function ServiceAlertChip() {
  return (
    <Pressable
      onPress={() => console.log('alert tapped')}
      style={({ pressed }) => [
        styles.alertChip,
        pressed && { opacity: 0.7 },
      ]}
    >
      <View style={styles.alertDot} />
      <Text style={styles.alertText}>
        <Text style={styles.alertTextHi}>5 </Text>
        running with delays · weekend works
      </Text>
      <Chevron size={12} />
    </Pressable>
  );
}

// ─── NearbyStop ─────────────────────────────────────────────────────

function NearbyStop({
  stop,
  expanded,
  onToggle,
}: {
  stop: StopData;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <View style={styles.stopCard}>
      <Pressable onPress={onToggle} style={styles.stopHeader}>
        <View style={styles.stopIconCircle}>
          <ModeIcon kind={stop.kind} size={16} color={colors.text} />
        </View>
        <View style={styles.stopMain}>
          <View style={styles.stopNameRow}>
            <Text style={styles.stopName} numberOfLines={1}>
              {stop.name}
            </Text>
            {stop.alert && <View style={styles.stopAlertDot} />}
          </View>
          <View style={styles.stopMetaRow}>
            <Text style={styles.stopMeta}>{stop.distance}</Text>
            <Text style={[styles.stopMeta, { opacity: 0.5 }]}>·</Text>
            <Text style={styles.stopMeta}>{stop.lines.length} lines</Text>
          </View>
        </View>
        <View style={styles.stopRight}>
          <View style={styles.stopBadges}>
            {stop.lines.slice(0, 3).map((l) => (
              <LineBadge key={l} id={l} size={20} />
            ))}
          </View>
          <RotatingChevron expanded={expanded} />
        </View>
      </Pressable>

      {expanded && (
        <View style={styles.stopBody}>
          {stop.departures.map((d, i) => (
            <DepartureRow
              key={i}
              departure={d}
              isLast={i === stop.departures.length - 1}
            />
          ))}
          <Pressable
            onPress={() => console.log('all departures:', stop.id)}
            style={styles.allDeparturesBtn}
          >
            <Text style={styles.allDeparturesText}>All departures →</Text>
          </Pressable>
        </View>
      )}
    </View>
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
  departure,
  isLast,
}: {
  departure: Departure;
  isLast: boolean;
}) {
  const { line, dest, min, live, note } = departure;
  const isNow = min === 0;

  return (
    <View style={[styles.departureRow, !isLast && styles.departureRowDivider]}>
      <LineBadge id={line} size={22} />
      <View style={styles.departureMain}>
        <Text style={styles.departureDest} numberOfLines={1}>
          {dest}
        </Text>
        {note && <Text style={styles.departureNote}>{note}</Text>}
      </View>
      <View style={styles.departureEta}>
        {live && <PulseDot color={colors.ok} />}
        <Text
          style={[
            styles.departureMin,
            { color: isNow ? colors.accent : colors.text },
            live && { marginLeft: 6 },
          ]}
        >
          {isNow ? 'now' : min}
        </Text>
        {!isNow && <Text style={styles.departureMinUnit}>min</Text>}
      </View>
    </View>
  );
}

// ─── Inline icons used only on this screen ──────────────────────────

function SearchIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Circle cx="7" cy="7" r="4.5" stroke={color} strokeWidth={1.6} />
      <Path d="M10.5 10.5 L14 14" stroke={color} strokeWidth={1.6} strokeLinecap="round" />
    </Svg>
  );
}

function HomeIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path
        d="M2.5 7 L8 2.5 L13.5 7 V13.5 H2.5 Z"
        stroke={color}
        strokeWidth={1.5}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function WorkIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Rect x="2" y="5" width="12" height="9" rx="1" stroke={color} strokeWidth={1.5} />
      <Path d="M6 5 V3 H10 V5" stroke={color} strokeWidth={1.5} />
    </Svg>
  );
}

// ─── Styles ─────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  scrollContent: {
    paddingTop: spacing.md,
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

  // Section trailing
  trailingMono: {
    ...typography.tiny,
    fontFamily: typography.fontFamily.mono,
    color: colors.textMute,
  },

  // Saved
  savedGrid: {
    paddingHorizontal: spacing.xl,
    flexDirection: 'row',
    gap: 10,
  },
  savedCard: {
    flex: 1,
    gap: spacing.sm,
  },
  savedTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  savedIconBox: {
    width: 28,
    height: 28,
    borderRadius: 8,
    backgroundColor: 'rgba(255,255,255,0.05)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  savedLabel: {
    ...typography.bodyEmphasis,
    fontSize: 14,
    color: colors.text,
    flexShrink: 1,
  },
  savedEtaRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 4,
  },
  savedEta: {
    ...typography.monoLarge,
    color: colors.text,
  },
  savedEtaUnit: {
    ...typography.tiny,
    fontSize: 12,
    color: colors.textDim,
  },
  savedLeaveNow: {
    marginLeft: 'auto',
    ...typography.tiny,
    color: colors.textMute,
  },
  savedSub: {
    ...typography.tiny,
    color: colors.textMute,
    marginTop: 2,
  },

  // Service alert
  alertChip: {
    marginHorizontal: spacing.xl,
    paddingVertical: 10,
    paddingHorizontal: spacing.md,
    backgroundColor: 'rgba(234,179,8,0.07)',
    borderWidth: 1,
    borderColor: 'rgba(234,179,8,0.20)',
    borderRadius: radii.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  alertDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.warn,
  },
  alertText: {
    ...typography.tiny,
    fontSize: 12,
    color: colors.text,
    flex: 1,
  },
  alertTextHi: {
    color: colors.warn,
    fontWeight: '600',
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
  stopAlertDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: colors.warn,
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
  },
  departureRowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  departureMain: {
    flex: 1,
    minWidth: 0,
  },
  departureDest: {
    ...typography.caption,
    fontSize: 13,
    fontWeight: '500',
    color: colors.text,
  },
  departureNote: {
    ...typography.tiny,
    fontSize: 10.5,
    color: colors.textMute,
    marginTop: 1,
  },
  departureEta: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 3,
  },
  departureMin: {
    ...typography.monoMedium,
  },
  departureMinUnit: {
    ...typography.tiny,
    fontSize: 10.5,
    color: colors.textDim,
  },
  allDeparturesBtn: {
    width: '100%',
    marginTop: 4,
    paddingVertical: 8,
    alignItems: 'center',
  },
  allDeparturesText: {
    ...typography.bodyEmphasis,
    fontSize: 12,
    color: colors.accent,
  },
});
