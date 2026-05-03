import type { ReactNode } from 'react';
import { View, Pressable, StyleSheet, type ViewStyle } from 'react-native';
import { colors, radii, spacing } from '@/lib/design';

type Props = {
  children: ReactNode;
  onPress?: () => void;
  padding?: number;
  style?: ViewStyle;
};

export function Card({ children, onPress, padding = spacing.lg, style }: Props) {
  const baseStyle = [styles.base, { padding }, style];

  if (onPress) {
    return (
      <Pressable
        onPress={onPress}
        style={({ pressed }) => [
          ...baseStyle,
          pressed && styles.pressed,
        ]}
      >
        {children}
      </Pressable>
    );
  }

  return <View style={baseStyle}>{children}</View>;
}

const styles = StyleSheet.create({
  base: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
  },
  pressed: {
    opacity: 0.7,
  },
});
