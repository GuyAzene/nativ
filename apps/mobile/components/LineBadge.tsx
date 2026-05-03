import { View, Text, StyleSheet } from 'react-native';
import { LINE_COLORS, type LineMeta } from '@/lib/design';

type Props = {
  id: string;
  size?: number;
};

// Fallback for any route number we don't yet have explicit metadata for.
// Renders as a neutral bus-shaped pill so unknown lines still display.
function fallbackMeta(id: string): LineMeta {
  return { color: '#6b7280', label: id, kind: 'bus' };
}

export function LineBadge({ id, size = 24 }: Props) {
  const meta = LINE_COLORS[id] ?? fallbackMeta(id);

  const isBus = meta.kind === 'bus';
  const isRail = meta.kind === 'rail' || meta.kind === 'lightRail';

  return (
    <View
      style={[
        styles.base,
        {
          minWidth: size,
          height: size,
          paddingHorizontal: isBus ? 7 : 0,
          borderRadius: isRail ? size / 2 : 6,
          backgroundColor: meta.color,
        },
      ]}
    >
      <Text
        style={[
          styles.label,
          { fontSize: size * 0.46 },
        ]}
        numberOfLines={1}
      >
        {meta.label}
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
    color: '#0a0a0a',
    fontWeight: '700',
    letterSpacing: -0.16,
    includeFontPadding: false,
    textAlign: 'center',
  },
});
