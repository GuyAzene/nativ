import Svg, { G, Path } from 'react-native-svg';

type Props = {
  width?: number;
  height?: number;
  color?: string;
};

// Israel Railways official mark. Path data from Wikimedia Commons.
// The matrix transform flips Y and shifts the coordinate system into
// the chosen viewBox; render at any size — width:height should stay
// roughly 2:1 since the glyph is wider than tall.
export function IsraelRailLogo({
  width = 28,
  height = 14,
  color = '#21236a',
}: Props) {
  return (
    <Svg width={width} height={height} viewBox="0 0 280 145">
      <G transform="matrix(1.25 0 0 -1.25 -60.35 187.9)">
        <Path
          d="m48.28 124.7h74.33c8.25-11.85 18.59-20.89 31.61-26.71h-93.12l-12.83 26.71zm101.4 25.65c8.086-16.64 19.56-25.65 43.86-25.65h35.51l12.84-26.71h-48.36c-40.48 0-62.72 19.41-76.15 52.35h32.29zm109.8-87.38h-74.33c-8.254 11.85-18.6 20.9-31.62 26.7h93.12l12.83-26.7zm-101.4-25.64c-8.083 16.63-19.54 25.64-43.86 25.64h-35.51l-12.84 26.7h48.35c40.49 0 62.72-19.4 76.14-52.35h-32.28z"
          fill={color}
        />
      </G>
    </Svg>
  );
}
