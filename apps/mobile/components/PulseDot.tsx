import { useEffect } from 'react';
import { View, StyleSheet } from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withTiming,
  Easing,
} from 'react-native-reanimated';

type Props = {
  color: string;
  size?: number;
};

export function PulseDot({ color, size = 7 }: Props) {
  const progress = useSharedValue(0);

  useEffect(() => {
    progress.value = withRepeat(
      withTiming(1, { duration: 1600, easing: Easing.out(Easing.ease) }),
      -1,
      false,
    );
  }, [progress]);

  const ringStyle = useAnimatedStyle(() => {
    // 0 → 0.7: scale 1 → 2.6, opacity 0.5 → 0
    // 0.7 → 1: hold scaled-out + invisible
    const t = Math.min(progress.value / 0.7, 1);
    return {
      transform: [{ scale: 1 + t * 1.6 }],
      opacity: 0.5 * (1 - t),
    };
  });

  return (
    <View style={[styles.wrap, { width: size, height: size }]}>
      <Animated.View
        style={[
          styles.layer,
          { borderRadius: size / 2, backgroundColor: color },
          ringStyle,
        ]}
      />
      <View
        style={[
          styles.layer,
          { borderRadius: size / 2, backgroundColor: color },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'relative',
    flexShrink: 0,
  },
  layer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
});
