import { Redirect } from 'expo-router';
import { View, ActivityIndicator, StyleSheet } from 'react-native';
import { useQuery } from 'convex/react';
import { api } from '../../convex/convex/_generated/api';
import { colors } from '@/lib/design';

export default function Index() {
  const user = useQuery(api.auth.getCurrentUser);

  if (user === undefined) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.accent} />
      </View>
    );
  }

  if (user === null) {
    return <Redirect href="/sign-in" />;
  }

  return <Redirect href="/(home)" />;
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.bg,
  },
});
