import { View, Text, StyleSheet } from 'react-native';
import { colors, typography } from '@/lib/design';

export default function LinesTab() {
  return (
    <View style={styles.container}>
      <Text style={styles.text}>Lines coming soon</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  text: {
    ...typography.body,
    color: colors.textDim,
  },
});
