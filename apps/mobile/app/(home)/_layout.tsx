import { Redirect, Tabs } from 'expo-router';
import { useQuery } from 'convex/react';
import Svg, { Path, Circle } from 'react-native-svg';
import { api } from '../../../convex/convex/_generated/api';
import { colors, typography } from '@/lib/design';

function HomeTabIcon({ color }: { color: string }) {
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
      <Path
        d="M4 11 L12 4 L20 11 V20 H4 Z"
        stroke={color}
        strokeWidth={1.8}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function MapTabIcon({ color }: { color: string }) {
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
      <Path
        d="M3 6 L9 4 L15 6 L21 4 V18 L15 20 L9 18 L3 20 Z M9 4 V18 M15 6 V20"
        stroke={color}
        strokeWidth={1.8}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function LinesTabIcon({ color }: { color: string }) {
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
      <Circle cx="6" cy="6" r="2.2" stroke={color} strokeWidth={1.8} />
      <Circle cx="18" cy="6" r="2.2" stroke={color} strokeWidth={1.8} />
      <Circle cx="6" cy="18" r="2.2" stroke={color} strokeWidth={1.8} />
      <Circle cx="18" cy="18" r="2.2" stroke={color} strokeWidth={1.8} />
      <Path
        d="M8 6 H16 M6 8 V16 M8 18 H16 M18 8 V16"
        stroke={color}
        strokeWidth={1.8}
        strokeLinecap="round"
      />
    </Svg>
  );
}

export default function HomeLayout() {
  const user = useQuery(api.auth.getCurrentUser);

  // Bounce out as soon as the session disappears (e.g. user taps sign out).
  if (user === null) {
    return <Redirect href="/sign-in" />;
  }

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarStyle: {
          backgroundColor: 'rgba(10,10,10,0.95)',
          borderTopColor: colors.border,
          borderTopWidth: 1,
        },
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textMute,
        tabBarLabelStyle: {
          fontFamily: typography.fontFamily.sans,
          fontSize: 10,
          fontWeight: '500',
        },
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          tabBarIcon: ({ color }) => <HomeTabIcon color={color} />,
        }}
      />
      <Tabs.Screen
        name="map"
        options={{
          title: 'Map',
          tabBarIcon: ({ color }) => <MapTabIcon color={color} />,
        }}
      />
      <Tabs.Screen
        name="lines"
        options={{
          title: 'Lines',
          tabBarIcon: ({ color }) => <LinesTabIcon color={color} />,
        }}
      />
    </Tabs>
  );
}
