import { angle3, dist3, mid3 } from '../geometry';
import { L } from '../pose/landmarks';
import type { Feedback, StrokeType } from '../types';
import { arm, heightAboveShoulders, inRange, kneeAngles, shoulderMid, type RawStroke, type Sample } from './playerAnalyzer';

/**
 * The coaching rule book. Each rule looks at the body positions around one
 * stroke and answers pass / fail / "couldn't tell" (null). Rules are plain
 * geometric checks on joint angles and heights, so a given movement always
 * gets the same feedback, and every rule can be read, tuned or switched off.
 */
export interface Rule {
  id: string;
  label: string;
  applies: StrokeType[];
  good: string;
  fix: string;
  check(s: RawStroke): boolean | null;
}

const max = (xs: number[]) => (xs.length ? Math.max(...xs) : null);
const min = (xs: number[]) => (xs.length ? Math.min(...xs) : null);
const around = (s: RawStroke, a: number, b: number): Sample[] => inRange(s.window.samples, s.window.peakT + a, s.window.peakT + b);

const shoulderTurn = (x: Sample) => {
  const l = x.w[L.lShoulder], r = x.w[L.rShoulder];
  return Math.abs(l.x - r.x) / Math.max(1e-6, dist3(l, r));
};

export const RULES: Rule[] = [
  {
    id: 'reach',
    label: 'Arm extension',
    applies: ['clear', 'smash', 'drop'],
    good: 'Full reach at contact',
    fix: 'Hit at full stretch: your elbow was still bent at contact',
    check(s) {
      const { sh, el, wr } = arm(s.hand);
      const v = max(around(s, -0.08, 0.08).map((x) => angle3(x.w[sh], x.w[el], x.w[wr])));
      return v === null ? null : v >= 150;
    },
  },
  {
    id: 'elbow-prep',
    label: 'Elbow up in preparation',
    applies: ['clear', 'smash', 'drop'],
    good: 'Elbow up early',
    fix: 'Get your racket elbow up to shoulder height before you swing',
    check(s) {
      const { el } = arm(s.hand);
      const prep = around(s, -0.5, -0.1);
      if (prep.length < 2) return null;
      return max(prep.map((x) => heightAboveShoulders(x, el)))! >= -0.1;
    },
  },
  {
    id: 'balance-arm',
    label: 'Non-racket arm',
    applies: ['clear', 'smash', 'drop'],
    good: 'Non-racket arm up for balance',
    fix: 'Raise your non-racket arm as you prepare, for balance and rotation',
    check(s) {
      const { wr } = arm(s.hand === 'R' ? 'L' : 'R');
      const prep = around(s, -0.5, -0.1);
      if (prep.length < 2) return null;
      return max(prep.map((x) => heightAboveShoulders(x, wr)))! >= -0.15;
    },
  },
  {
    id: 'rotation',
    label: 'Body rotation',
    applies: ['clear', 'smash'],
    good: 'Good turn through the shot',
    fix: 'Turn side-on first, then rotate your shoulders through the shot',
    check(s) {
      const prep = min(around(s, -0.5, -0.1).map(shoulderTurn));
      const through = max(around(s, -0.05, 0.25).map(shoulderTurn));
      if (prep === null || through === null) return null;
      return through - prep >= 0.15;
    },
  },
  {
    id: 'lunge',
    label: 'Lunge depth',
    applies: ['net-shot', 'lift'],
    good: 'Good lunge to the shuttle',
    fix: 'Get down with a lunge: your legs were almost straight',
    check(s) {
      if (s.zone !== 'front') return null;
      const v = min(around(s, -0.1, 0.1).map((x) => Math.min(kneeAngles(x).l, kneeAngles(x).r)));
      return v === null ? null : v <= 145;
    },
  },
  {
    id: 'upright',
    label: 'Upright back',
    applies: ['net-shot', 'lift'],
    good: 'Back upright at the net',
    fix: 'You bent at the waist: keep your back upright and lunge with your legs',
    check(s) {
      const c = around(s, -0.06, 0.06)[0];
      if (!c) return null;
      const up = shoulderMid(c.w), hip = mid3(c.w[L.lHip], c.w[L.rHip]);
      const lean = angle3(up, hip, { x: hip.x, y: hip.y - 1, z: hip.z });
      return lean <= 40;
    },
  },
  {
    id: 'stance',
    label: 'Low stance',
    applies: ['drive', 'block'],
    good: 'Low, balanced stance',
    fix: 'Stay lower: bend your knees for flat exchanges',
    check(s) {
      const c = around(s, -0.06, 0.06)[0];
      if (!c) return null;
      const k = kneeAngles(c);
      return (k.l + k.r) / 2 <= 165;
    },
  },
  {
    id: 'serve-height',
    label: 'Serve contact height',
    applies: ['serve-low', 'serve-high'],
    good: 'Legal serve contact height',
    fix: 'Serve contact looked high: keep it below your waist to avoid a fault',
    check(s) {
      return s.contactHeight <= -0.3;
    },
  },
];

export function evaluateStroke(s: RawStroke): Feedback[] {
  const out: Feedback[] = [];
  for (const r of RULES) {
    if (!r.applies.includes(s.type)) continue;
    const ok = r.check(s);
    if (ok === null) continue;
    out.push({ rule: r.id, label: r.label, ok, msg: ok ? r.good : r.fix });
  }
  return out;
}

/** Labels for the movement checks the session runs between strokes. */
export const MOVEMENT_RULES = {
  ready: {
    label: 'Ready position',
    good: 'Ready when they hit: racket up, knees bent',
    fix: 'Be ready as they hit: racket up and knees bent',
  },
  split: {
    label: 'Split step',
    good: 'Split step timed with their hit',
    fix: 'Add a small split step as your opponent hits',
  },
  recovery: {
    label: 'Recovery to base',
    good: 'Quick recovery to base',
    fix: 'Recover to your base straight after the shot',
  },
} as const;

export const ALL_RULE_LABELS: Record<string, string> = {
  ...Object.fromEntries(RULES.map((r) => [r.id, r.label])),
  ...Object.fromEntries(Object.entries(MOVEMENT_RULES).map(([k, v]) => [k, v.label])),
};
