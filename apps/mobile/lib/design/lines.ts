export type LineKind = 'bus' | 'rail' | 'lightRail';

export type LineMeta = {
  color: string;
  label: string;
  kind: LineKind;
};

export const LINE_COLORS: Record<string, LineMeta> = {
  '61':  { color: '#eab308', label: '61',  kind: 'bus' },
  '480': { color: '#eab308', label: '480', kind: 'bus' },
  '249': { color: '#eab308', label: '249', kind: 'bus' },
  '5':   { color: '#3d8bff', label: '5',   kind: 'rail' },
  'LR1': { color: '#ff6a3d', label: 'LR1', kind: 'lightRail' },
};
