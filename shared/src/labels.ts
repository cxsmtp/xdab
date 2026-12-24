import type { StrokeEvent, StrokeType } from './types';

export const STROKE_LABEL: Record<StrokeType, string> = {
  'serve-low': 'Low serve',
  'serve-high': 'High serve',
  clear: 'Toss',
  smash: 'Smash',
  'half-smash': 'Half smash',
  drop: 'Drop',
  drive: 'Flat',
  block: 'Block',
  'net-kill': 'Net kill',
  'net-shot': 'Net',
  lift: 'Lift',
};

export const STROKE_ORDER: StrokeType[] = [
  'serve-low', 'serve-high', 'clear', 'smash', 'half-smash', 'drop', 'drive', 'block', 'net-shot', 'net-kill', 'lift',
];

export function describeStroke(s: StrokeEvent): string {
  const serve = s.type.startsWith('serve');
  const name = STROKE_LABEL[s.type];
  const prefix = serve ? '' : s.side === 'backhand' ? 'Backhand ' : 'Forehand ';
  const full = prefix ? prefix + name.toLowerCase() : name;
  return s.jump && s.type === 'smash' ? full.replace('smash', 'jump smash') : full;
}
