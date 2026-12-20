import type { LM, RawPose } from '../src/types';

const DEG = Math.PI / 180;
const smooth = (u: number) => {
  const x = Math.min(1, Math.max(0, u));
  return x * x * (3 - 2 * x);
};

export interface ArmPose {
  /** Racket-arm angle in degrees: 0 = straight up, 90 = out to the side, 180 = down. */
  phi: number;
  reach: number;
  /** Sideways elbow offset in metres; 0 = straight arm. */
  bend?: number;
}

/** A stick figure seen from behind, right-handed, at image position (cx, feetY). */
export function figure(cx: number, feetY: number, scale: number, armPose: ArmPose, kneeBend = 0.05): RawPose {
  const w: LM[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0 }));
  const set = (i: number, x: number, y: number, z = 0) => (w[i] = { x, y, z });
  set(0, 0, -0.7);
  set(11, -0.18, -0.5); set(12, 0.18, -0.5);
  set(23, -0.1, 0); set(24, 0.1, 0);
  set(25, -0.1, 0.45, -kneeBend); set(26, 0.1, 0.45, -kneeBend);
  set(27, -0.1, 0.9); set(28, 0.1, 0.9);
  // Left arm hangs at the side.
  set(13, -0.22, -0.2); set(15, -0.24, 0.1);
  const sx = 0.18, sy = -0.5;
  const wx = sx + armPose.reach * Math.sin(armPose.phi * DEG);
  const wy = sy - armPose.reach * Math.cos(armPose.phi * DEG);
  set(14, (sx + wx) / 2, (sy + wy) / 2, -(armPose.bend ?? 0));
  set(16, wx, wy);
  const image = w.map((p) => ({ x: cx + p.x * scale, y: feetY + (p.y - 0.9) * scale, z: 0, visibility: 1 }));
  return { image, world: w };
}

/** Arm angle sweeping from `from` to `to` over `dur` seconds starting at `start`. */
export const sweep = (t: number, start: number, dur: number, from: number, to: number) =>
  from + (to - from) * smooth((t - start) / dur);

/** Corners that map the whole image onto the court: x -> 6.1 m, y -> 13.4 m. */
export const FULL_FRAME = [
  { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 },
];
