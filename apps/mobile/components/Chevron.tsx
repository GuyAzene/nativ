import Svg, { Path } from 'react-native-svg';
import { colors } from '@/lib/design';

type Props = {
  size?: number;
  color?: string;
};

export function Chevron({ size = 14, color = colors.textMute }: Props) {
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path
        d="M6 4 L10 8 L6 12"
        stroke={color}
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
