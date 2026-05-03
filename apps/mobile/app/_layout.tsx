import { Stack } from 'expo-router';
import { ConvexReactClient } from 'convex/react';
import { ConvexBetterAuthProvider } from '@convex-dev/better-auth/react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { authClient } from '../lib/auth-client';

const convex = new ConvexReactClient(process.env.EXPO_PUBLIC_CONVEX_URL!, {
  unsavedChangesWarning: false,
});

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <ConvexBetterAuthProvider client={convex} authClient={authClient}>
        <Stack screenOptions={{ headerShown: false }} />
      </ConvexBetterAuthProvider>
    </SafeAreaProvider>
  );
}
