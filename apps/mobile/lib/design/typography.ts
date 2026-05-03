import type { TextStyle } from 'react-native';

// TODO: wire up actual font loading via expo-font (Inter + JetBrains Mono).
// Until then these family names won't resolve and React Native falls back to
// the system font, which is fine for now.
const SANS = 'Inter';
const MONO = 'JetBrainsMono';

export const typography = {
  fontFamily: {
    sans: SANS,
    mono: MONO,
  },

  largeTitle: {
    fontFamily: SANS,
    fontSize: 40,
    fontWeight: '700',
    letterSpacing: -0.8,
  } satisfies TextStyle,

  title: {
    fontFamily: SANS,
    fontSize: 28,
    fontWeight: '600',
    letterSpacing: -0.56,
  } satisfies TextStyle,

  body: {
    fontFamily: SANS,
    fontSize: 15,
    fontWeight: '400',
  } satisfies TextStyle,

  bodyEmphasis: {
    fontFamily: SANS,
    fontSize: 15,
    fontWeight: '500',
  } satisfies TextStyle,

  caption: {
    fontFamily: SANS,
    fontSize: 13,
    fontWeight: '400',
  } satisfies TextStyle,

  tiny: {
    fontFamily: SANS,
    fontSize: 11,
    fontWeight: '400',
  } satisfies TextStyle,

  monoLarge: {
    fontFamily: MONO,
    fontSize: 22,
    fontWeight: '500',
    letterSpacing: -0.44,
  } satisfies TextStyle,

  monoMedium: {
    fontFamily: MONO,
    fontSize: 16,
    fontWeight: '500',
    letterSpacing: -0.32,
  } satisfies TextStyle,

  monoSmall: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: '500',
  } satisfies TextStyle,

  sectionHeader: {
    fontFamily: SANS,
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.88,
    textTransform: 'uppercase',
  } satisfies TextStyle,
} as const;
