import { CFG } from '../config';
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

/** Stepping thresholds, in leg lengths (hip to ankle along the leg). */
const STEP = { took: 0.6, tooWide: 1.75, hipFloor: 0.45 };
const legLength = (x: Sample) =>
  (dist3(x.w[L.lHip], x.w[L.lKnee]) + dist3(x.w[L.lKnee], x.w[L.lAnkle]) + dist3(x.w[L.rHip], x.w[L.rKnee]) + dist3(x.w[L.rKnee], x.w[L.rAnkle])) / 2 || 1e-6;
/** How far apart the feet are, along the floor. */
const stride = (x: Sample) => Math.hypot(x.w[L.lAnkle].x - x.w[L.rAnkle].x, x.w[L.lAnkle].z - x.w[L.rAnkle].z) / legLength(x);
/** How high the hips are above the lower foot. */
const hipHeight = (x: Sample) => (Math.max(x.w[L.lAnkle].y, x.w[L.rAnkle].y) - (x.w[L.lHip].y + x.w[L.rHip].y) / 2) / legLength(x);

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
    id: 'step',
    label: 'Step to the shuttle',
    applies: ['net-shot', 'lift'],
    good: 'Stepped in to the shuttle',
    fix: 'You reached with your arm and body: take a step so your feet carry you to the shuttle',
    check(s) {
      if (s.zone !== 'front') return null;
      const v = max(around(s, -0.1, 0.1).map(stride));
      return v === null ? null : v >= STEP.took;
    },
  },
  {
    id: 'balance',
    label: 'Arrive balanced',
    applies: ['net-shot', 'lift', 'block', 'drive'],
    good: 'Arrived on your feet, balanced',
    fix: 'You dived or over-stretched: add one small step so you arrive on your feet and can push back',
    check(s) {
      const near = around(s, -0.1, 0.15);
      if (!near.length) return null;
      // Hips close to the floor, or feet much further apart than a lunge, means a dive or a fall rather than a step.
      const low = Math.min(...near.map(hipHeight)), wide = Math.max(...near.map(stride));
      return low >= STEP.hipFloor && wide <= STEP.tooWide;
    },
  },
  {
    id: 'racket-foot',
    label: 'Racket foot leading',
    applies: ['net-shot', 'lift'],
    good: 'Racket foot led the lunge',
    fix: 'Lead with your racket foot at the net: it gives reach and a quick push back',
    check(s) {
      if (s.zone !== 'front') return null;
      const c = around(s, -0.1, 0.1).sort((x, y) => stride(y) - stride(x))[0];
      if (!c || stride(c) < STEP.took) return null;
      const hip = mid3(c.w[L.lHip], c.w[L.rHip]);
      const out = (i: number) => Math.hypot(c.w[i].x - hip.x, c.w[i].z - hip.z);
      return (out(L.rAnkle) >= out(L.lAnkle)) === (s.hand === 'R');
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

/** Checks that read the arm and shoulders closely; the rest read the legs and the body as a whole. */
const FINE = new Set(['reach', 'elbow-prep', 'balance-arm', 'rotation', 'serve-height']);

/**
 * How much of a stroke can honestly be judged from this picture. A player who is small in the frame,
 * or read only a few times a second, shows where they are and roughly how they move, but not what
 * their elbow or shoulders did during a swing that lasts a third of a second. Then nothing is said
 * about it, rather than something that looks precise and is not.
 */
export function detailLevel(s: RawStroke): 'fine' | 'coarse' | 'none' {
  const c = CFG.detail;
  const w = s.window.samples.filter((x) => x.t >= s.window.peakT - 0.4 && x.t <= s.window.peakT + 0.3);
  if (!w.length) return 'none';
  const rate = w.length / 0.7;
  const sizes = w.map((x) => x.torsoImg).sort((a, b) => a - b);
  const size = sizes[sizes.length >> 1];
  if (size >= c.fineTorso && rate >= c.fineRate) return 'fine';
  if (size >= c.coarseTorso && rate >= c.coarseRate) return 'coarse';
  return 'none';
}

export function evaluateStroke(s: RawStroke): Feedback[] {
  const out: Feedback[] = [];
  const level = detailLevel(s);
  if (level === 'none') return out;
  for (const r of RULES) {
    if (!r.applies.includes(s.type)) continue;
    if (level !== 'fine' && FINE.has(r.id)) continue;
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
    label: 'Covering the reply',
    good: 'Moved back to cover the replies',
    fix: 'After the shot you stayed where you hit it: move back towards the middle, a little to the side you played to',
  },
} as const;

export const ALL_RULE_LABELS: Record<string, string> = {
  ...Object.fromEntries(RULES.map((r) => [r.id, r.label])),
  ...Object.fromEntries(Object.entries(MOVEMENT_RULES).map(([k, v]) => [k, v.label])),
};
