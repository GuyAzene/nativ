import { View, Text, StyleSheet } from 'react-native';
import { LINE_COLORS } from '@/lib/design';

type Props = {
  id: string;
  size?: number;
};

export function LineBadge({ id, size = 24 }: Props) {
  const meta = LINE_COLORS[id];
  if (!meta) return null;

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
