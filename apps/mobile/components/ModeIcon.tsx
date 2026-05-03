import Svg, { Path, Circle, Rect } from 'react-native-svg';
import { colors } from '@/lib/design';

type Kind = 'bus' | 'rail' | 'lightRail' | 'walk';

type Props = {
  kind: Kind;
  size?: number;
  color?: string;
};

export function ModeIcon({ kind, size = 14, color = colors.textDim }: Props) {
  if (kind === 'rail') {
    return (
      <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
        <Rect x="3" y="2" width="10" height="11" rx="2" stroke={color} strokeWidth={1.5} />
        <Circle cx="6" cy="9.5" r="0.8" fill={color} />
        <Circle cx="10" cy="9.5" r="0.8" fill={color} />
        <Path d="M3 11 L1.5 14 M13 11 L14.5 14" stroke={color} strokeWidth={1.5} />
      </Svg>
    );
  }

  if (kind === 'bus') {
    return (
      <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
        <Rect x="2.5" y="3" width="11" height="9" rx="1.5" stroke={color} strokeWidth={1.5} />
        <Path d="M2.5 8 H13.5" stroke={color} strokeWidth={1.5} />
        <Circle cx="5" cy="13.5" r="1" fill={color} />
        <Circle cx="11" cy="13.5" r="1" fill={color} />
      </Svg>
    );
  }

  if (kind === 'lightRail') {
    return (
      <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
        <Rect x="3.5" y="2" width="9" height="11" rx="2" stroke={color} strokeWidth={1.5} />
        <Path d="M3.5 8 H12.5 M8 13 V15 M5 15 H11" stroke={color} strokeWidth={1.5} />
      </Svg>
    );
  }

  // walk
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Circle cx="9" cy="3" r="1.5" stroke={color} strokeWidth={1.5} />
      <Path
        d="M6 14 L8 10 L6 7 L9 5 L11 8 L13 8 M8 10 L10 14"
        stroke={color}
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
