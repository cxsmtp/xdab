import type { LM, Pt } from './types';

/**
 * Court coordinate system (metres):
 *   x: 0 .. 6.10 across the court (left to right as seen from the camera)
 *   y: 0 (far baseline) .. 13.40 (near baseline, closest to the camera)
 * The net is at y = 6.70.
 */
export const COURT_W = 6.1;
export const COURT_L = 13.4;
export const NET_Y = COURT_L / 2;

export const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
export const mid = <T extends Pt>(a: T, b: T): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
export const mid3 = (a: LM, b: LM): LM => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 });
export const dist3 = (a: LM, b: LM) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** Angle at joint b (degrees) formed by a-b-c in 3D. 180 = fully straight. */
export function angle3(a: LM, b: LM, c: LM): number {
  const ux = a.x - b.x, uy = a.y - b.y, uz = a.z - b.z;
  const vx = c.x - b.x, vy = c.y - b.y, vz = c.z - b.z;
  const d = Math.hypot(ux, uy, uz) * Math.hypot(vx, vy, vz);
  if (d < 1e-9) return 180;
  const cos = Math.max(-1, Math.min(1, (ux * vx + uy * vy + uz * vz) / d));
  return (Math.acos(cos) * 180) / Math.PI;
}

/** 3x3 homography stored row-major. */
export type Homography = number[];

/** Solve the homography mapping 4 source points onto 4 destination points. */
export function homographyFrom4(src: Pt[], dst: Pt[]): Homography | null {
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // Gauss-Jordan elimination with partial pivoting on the 8x9 system.
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-10) return null;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  const h = A.map((row, i) => row[8] / row[i]);
  return [...h, 1];
}

export function applyH(H: Homography, p: Pt): Pt {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  return { x: (H[0] * p.x + H[1] * p.y + H[2]) / w, y: (H[3] * p.x + H[4] * p.y + H[5]) / w };
}

/**
 * Corners are given in normalised image coordinates in the order
 * far-left, far-right, near-right, near-left.
 */
export function courtHomography(corners: Pt[]): { toCourt: Homography; toImage: Homography } | null {
  const court: Pt[] = [
    { x: 0, y: 0 },
    { x: COURT_W, y: 0 },
    { x: COURT_W, y: COURT_L },
    { x: 0, y: COURT_L },
  ];
  const toCourt = homographyFrom4(corners, court);
  const toImage = homographyFrom4(court, corners);
  return toCourt && toImage ? { toCourt, toImage } : null;
}
