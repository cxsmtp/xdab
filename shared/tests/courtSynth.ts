/**
 * Synthetic badminton-hall renderer for the court detector tests: a pinhole camera looking at a
 * ground plane with one or more courts, a net, players, other sports' lines, noise and blur.
 *
 * World axes follow shared/src/geometry.ts: x across the court (0..6.10), y along it
 * (0 = far baseline, 13.40 = near baseline), plus z up in metres.
 */
import { applyH, COURT_L, COURT_W, homographyFrom4 } from '../src/geometry';
import type { Pt } from '../src/types';
import type { Frame } from '../src/vision/courtDetect';

export type RGB = [number, number, number];

export interface Camera {
  /** Camera position in metres (x, y, height). */
  pos: [number, number, number];
  /** Ground point the optical axis passes through. */
  lookAt: [number, number];
  /** Horizontal field of view in degrees. */
  hfov: number;
  /** Roll about the optical axis in degrees. */
  roll?: number;
  /** Radial (barrel) lens distortion: undistorted = distorted * (1 + k * r^2), r in focal lengths. */
  distort?: number;
}

export interface ExtraLine {
  /** Segment on the floor in metres: x1, y1, x2, y2. */
  seg: [number, number, number, number];
  color: RGB;
  /** Line width in metres (default 0.05). */
  width?: number;
}

export interface Player {
  /** Feet position on the floor in metres. */
  x: number;
  y: number;
  color: RGB;
}

export interface SceneOpts {
  width: number;
  height: number;
  cam: Camera;
  floor?: RGB;
  line?: RGB;
  wall?: RGB;
  /** Offsets (metres) of additional courts with the same orientation. */
  courts?: { dx: number; dy: number; line?: RGB }[];
  /** Set false to leave out the main court (for "no court" scenes). */
  mainCourt?: boolean;
  extraLines?: ExtraLine[];
  players?: Player[];
  net?: boolean;
  /** Floor rectangle [xmin, ymin, xmax, ymax]; beyond it is wall. */
  hall?: [number, number, number, number];
  /** Wood-plank style brightness variation amplitude (0..40). */
  planks?: number;
  /** Gaussian pixel noise sigma (0..255 scale). */
  noise?: number;
  /** Box-blur radius in pixels. */
  blur?: number;
  /** Bright soft reflections on the floor: centre (m), radius (m), strength 0..1. */
  glare?: { x: number; y: number; r: number; a: number }[];
  /** Supersampling factor per axis (default 3). */
  ss?: number;
  seed?: number;
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const XS = [0, 0.46, 5.64, COURT_W];
const YS = [0, 0.76, 4.72, 8.68, 12.64, COURT_L];
const HALF_LINE = 0.02;
const NET_Y = COURT_L / 2;

interface Basis {
  f: number[];
  r: number[];
  u: number[];
  F: number;
}

function basis(cam: Camera, width: number): Basis {
  const d = [cam.lookAt[0] - cam.pos[0], cam.lookAt[1] - cam.pos[1], -cam.pos[2]];
  const n = Math.hypot(d[0], d[1], d[2]);
  const f = d.map((v) => v / n);
  // Left-handed floor axes (x right, y towards the camera): looking along -y, +x is to the right.
  const rn = Math.hypot(f[0], f[1]) || 1;
  let r = [-f[1] / rn, f[0] / rn, 0];
  // "up" in the image = the component of world up perpendicular to the view direction.
  let u = [-f[2] * f[0], -f[2] * f[1], 1 - f[2] * f[2]];
  const un = Math.hypot(u[0], u[1], u[2]);
  u = u.map((v) => v / un);
  const roll = ((cam.roll ?? 0) * Math.PI) / 180;
  if (roll) {
    const c = Math.cos(roll), s = Math.sin(roll);
    const r2 = r.map((v, i) => c * v + s * u[i]);
    const u2 = u.map((v, i) => -s * r[i] + c * v);
    r = r2;
    u = u2;
  }
  return { f, r, u, F: width / 2 / Math.tan((cam.hfov * Math.PI) / 360) };
}

/** Project a world point; returns pixel coordinates and the depth along the optical axis. */
export function project(cam: Camera, width: number, height: number, p: [number, number, number]) {
  const b = basis(cam, width);
  const d = [p[0] - cam.pos[0], p[1] - cam.pos[1], p[2] - cam.pos[2]];
  const z = d[0] * b.f[0] + d[1] * b.f[1] + d[2] * b.f[2];
  const x = d[0] * b.r[0] + d[1] * b.r[1] + d[2] * b.r[2];
  const y = d[0] * b.u[0] + d[1] * b.u[1] + d[2] * b.u[2];
  let xu = x / z, yu = y / z;
  const k = cam.distort ?? 0;
  if (k && z > 0) {
    // Invert r_u = r_d * (1 + k * r_d^2) by fixed-point iteration.
    const ru = Math.hypot(xu, yu);
    let rd = ru;
    for (let i = 0; i < 30; i++) rd = ru / (1 + k * rd * rd);
    const sc = ru > 0 ? rd / ru : 1;
    xu *= sc;
    yu *= sc;
  }
  return { x: width / 2 + b.F * xu, y: height / 2 - b.F * yu, z };
}

function onCourtLine(lx: number, ly: number): boolean {
  const h = HALF_LINE;
  if (lx < -h || lx > COURT_W + h || ly < -h || ly > COURT_L + h) return false;
  for (const x of XS) if (Math.abs(lx - x) <= h) return true;
  for (const y of YS) if (Math.abs(ly - y) <= h) return true;
  if (Math.abs(lx - COURT_W / 2) <= h && (ly <= 4.72 || ly >= 8.68)) return true;
  return false;
}

export interface Scene {
  frame: Frame;
  /** Ground-truth outer corners in normalised image coords, detector order (FL, FR, NR, NL). */
  corners: Pt[];
  /** True when every corner is in front of the camera (corners are then meaningful). */
  cornersValid: boolean;
  cam: Camera;
  width: number;
  height: number;
}

export function renderScene(o: SceneOpts): Scene {
  const { width: W, height: H, cam } = o;
  const ss = o.ss ?? 3;
  const rand = rng(o.seed ?? 1);
  const floor = o.floor ?? [40, 120, 70];
  const line = o.line ?? [245, 245, 245];
  const wall = o.wall ?? [70, 72, 78];
  const hall = o.hall ?? [-4, -4, COURT_W + 4, COURT_L + 4];
  const courts: { dx: number; dy: number; line: RGB }[] = [];
  if (o.mainCourt !== false) courts.push({ dx: 0, dy: 0, line });
  for (const c of o.courts ?? []) courts.push({ dx: c.dx, dy: c.dy, line: c.line ?? line });
  const extra = (o.extraLines ?? []).map((e) => {
    const [x1, y1, x2, y2] = e.seg;
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    return { x1, y1, ux: dx / len, uy: dy / len, len, hw: (e.width ?? 0.05) / 2, color: e.color };
  });
  const b = basis(cam, W);
  const kd = cam.distort ?? 0;
  const buf = new Float32Array(W * H * 3);
  const col: number[] = [0, 0, 0];
  const players = (o.players ?? []).map((p) => {
    const feet = project(cam, W, H, [p.x, p.y, 0]);
    const head = project(cam, W, H, [p.x, p.y, 1.75]);
    const hgt = Math.hypot(head.x - feet.x, head.y - feet.y);
    return { cx: (feet.x + head.x) / 2, cy: (feet.y + head.y) / 2, ry: hgt / 2, rx: hgt * 0.16, ok: feet.z > 0.2, color: p.color };
  });

  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      let r = 0, g = 0, bl = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          let ix = px + (sx + 0.5) / ss - W / 2;
          let iy = H / 2 - (py + (sy + 0.5) / ss);
          if (kd) {
            const m = 1 + (kd * (ix * ix + iy * iy)) / (b.F * b.F);
            ix *= m;
            iy *= m;
          }
          const dx = b.f[0] * b.F + b.r[0] * ix + b.u[0] * iy;
          const dy = b.f[1] * b.F + b.r[1] * ix + b.u[1] * iy;
          const dz = b.f[2] * b.F + b.r[2] * ix + b.u[2] * iy;
          let tg = Infinity;
          col[0] = wall[0]; col[1] = wall[1]; col[2] = wall[2];
          if (dz < -1e-9) {
            const t = -cam.pos[2] / dz;
            const gx = cam.pos[0] + t * dx, gy = cam.pos[1] + t * dy;
            if (gx >= hall[0] && gx <= hall[2] && gy >= hall[1] && gy <= hall[3]) {
              tg = t;
              let k = 1;
              if (o.planks) k = 1 + ((Math.floor(gx / 0.12) * 37 + Math.floor(gy / 1.1) * 11) % 7 - 3) * (o.planks / 3 / 255);
              col[0] = floor[0] * k; col[1] = floor[1] * k; col[2] = floor[2] * k;
              for (const gl of o.glare ?? []) {
                const d2 = ((gx - gl.x) * (gx - gl.x) + (gy - gl.y) * (gy - gl.y)) / (gl.r * gl.r);
                if (d2 < 1) {
                  const a = gl.a * (1 - d2) * (1 - d2);
                  col[0] += (255 - col[0]) * a; col[1] += (255 - col[1]) * a; col[2] += (255 - col[2]) * a;
                }
              }
              for (const e of extra) {
                const ax = gx - e.x1, ay = gy - e.y1;
                const along = ax * e.ux + ay * e.uy;
                if (along < 0 || along > e.len) continue;
                if (Math.abs(-ax * e.uy + ay * e.ux) <= e.hw) {
                  col[0] = e.color[0]; col[1] = e.color[1]; col[2] = e.color[2];
                }
              }
              for (const c of courts) {
                if (onCourtLine(gx - c.dx, gy - c.dy)) {
                  col[0] = c.line[0]; col[1] = c.line[1]; col[2] = c.line[2];
                  break;
                }
              }
            } else {
              // Wall: darker towards the top so it is not perfectly flat.
              const shade = 0.75 + 0.25 * ((py + 0.5) / H);
              col[0] = wall[0] * shade; col[1] = wall[1] * shade; col[2] = wall[2] * shade;
            }
          }
          if (o.net !== false && Math.abs(dy) > 1e-9) {
            for (const c of courts) {
              const t = (NET_Y + c.dy - cam.pos[1]) / dy;
              if (t <= 0 || t >= tg) continue;
              const nx = cam.pos[0] + t * dx - c.dx;
              const nz = cam.pos[2] + t * dz;
              if (nz < 0 || nz > 1.55) continue;
              const post = Math.abs(nx + 0.04) < 0.025 || Math.abs(nx - COURT_W - 0.04) < 0.025;
              if (post) {
                col[0] = 50; col[1] = 50; col[2] = 55;
              } else if (nx >= 0 && nx <= COURT_W && nz >= 0.79) {
                if (nz >= 1.55 - 0.075) {
                  col[0] = 240; col[1] = 240; col[2] = 240;
                } else {
                  col[0] = col[0] * 0.65 + 20 * 0.35; col[1] = col[1] * 0.65 + 20 * 0.35; col[2] = col[2] * 0.65 + 20 * 0.35;
                }
              }
            }
          }
          r += col[0]; g += col[1]; bl += col[2];
        }
      }
      const n = ss * ss;
      const i = (py * W + px) * 3;
      buf[i] = r / n; buf[i + 1] = g / n; buf[i + 2] = bl / n;
    }
  }

  // Players: soft-edged upright ellipses with a lighter head.
  for (const p of players) {
    if (!p.ok) continue;
    const x0 = Math.max(0, Math.floor(p.cx - p.rx - 1)), x1 = Math.min(W - 1, Math.ceil(p.cx + p.rx + 1));
    const y0 = Math.max(0, Math.floor(p.cy - p.ry - 1)), y1 = Math.min(H - 1, Math.ceil(p.cy + p.ry + 1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const ex = (x + 0.5 - p.cx) / p.rx, ey = (y + 0.5 - p.cy) / p.ry;
        const d = ex * ex + ey * ey;
        if (d > 1) continue;
        const head = ey < -0.72;
        const i = (y * W + x) * 3;
        buf[i] = head ? 200 : p.color[0];
        buf[i + 1] = head ? 160 : p.color[1];
        buf[i + 2] = head ? 130 : p.color[2];
      }
    }
  }

  let img: Float32Array = buf;
  if (o.blur) img = boxBlur(img, W, H, o.blur);
  const data = new Uint8ClampedArray(W * H * 4);
  const sigma = o.noise ?? 0;
  for (let i = 0, j = 0; i < W * H * 3; i += 3, j += 4) {
    for (let c = 0; c < 3; c++) {
      let v = img[i + c];
      if (sigma) {
        const u1 = Math.max(1e-9, rand()), u2 = rand();
        v += sigma * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      }
      data[j + c] = v;
    }
    data[j + 3] = 255;
  }

  const gt = groundTruthCorners(cam, W, H);
  return { frame: { data, width: W, height: H }, corners: gt.corners, cornersValid: gt.valid, cam, width: W, height: H };
}

function boxBlur(src: Float32Array, W: number, H: number, rad: number): Float32Array {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      for (let c = 0; c < 3; c++) {
        let s = 0, n = 0;
        for (let k = -rad; k <= rad; k++) {
          const xx = x + k;
          if (xx < 0 || xx >= W) continue;
          s += src[(y * W + xx) * 3 + c]; n++;
        }
        tmp[(y * W + x) * 3 + c] = s / n;
      }
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      for (let c = 0; c < 3; c++) {
        let s = 0, n = 0;
        for (let k = -rad; k <= rad; k++) {
          const yy = y + k;
          if (yy < 0 || yy >= H) continue;
          s += tmp[(yy * W + x) * 3 + c]; n++;
        }
        out[(y * W + x) * 3 + c] = s / n;
      }
  return out;
}

/**
 * Ground-truth corners in the detector's documented order: the near baseline is the one closer to
 * the camera, and the four corners run clockwise as displayed (far-left, far-right, near-right,
 * near-left).
 */
export function groundTruthCorners(cam: Camera, W: number, H: number): { corners: Pt[]; valid: boolean } {
  const c = [
    project(cam, W, H, [0, 0, 0]),
    project(cam, W, H, [COURT_W, 0, 0]),
    project(cam, W, H, [COURT_W, COURT_L, 0]),
    project(cam, W, H, [0, COURT_L, 0]),
  ];
  const valid = c.every((p) => p.z > 0.05);
  // Is the y = 13.4 baseline nearer than the y = 0 one? Otherwise rotate the labelling by 180 deg.
  const nearIsHigh = c[2].z + c[3].z <= c[0].z + c[1].z;
  const ord = nearIsHigh ? [0, 1, 2, 3] : [2, 3, 0, 1];
  return { corners: ord.map((i) => ({ x: c[i].x / W, y: c[i].y / H })), valid };
}

export interface Errors {
  /** Max distance (normalised image units, x and y each scaled 0..1) over visible court points. */
  img: number;
  /** Max error in metres on the court for the same points, mapped through the detected homography. */
  metres: number;
  /** Mean error in metres over those points. */
  metresMean: number;
  /** Max corner distance in normalised units (NaN when a true corner is behind the camera). */
  corner: number;
  /** Number of visible reference points used. */
  n: number;
}

/**
 * Compare detected corners with the truth. Reference points are a grid over the court restricted
 * to those visible in the frame. Because the court is symmetric, a labelling rotated by 180 deg
 * describes the same court; pass allowRotated for views where "near" is ambiguous (side views).
 */
export function evaluate(det: Pt[], scene: Scene, allowRotated = false): Errors {
  const { cam, width: W, height: H } = scene;
  const court: Pt[] = [{ x: 0, y: 0 }, { x: COURT_W, y: 0 }, { x: COURT_W, y: COURT_L }, { x: 0, y: COURT_L }];
  const truthOrder = groundTruthCorners(cam, W, H);
  const variants = allowRotated ? [det, [det[2], det[3], det[0], det[1]]] : [det];
  let best: Errors | null = null;
  for (const v of variants) {
    // Model -> image for the detected labelling. The truth labelling may itself be rotated, so
    // express everything in the detector's frame: model point m corresponds to world point w.
    const toImage = homographyFrom4(court, v);
    const toCourt = homographyFrom4(v, court);
    if (!toImage || !toCourt) continue;
    const rotated = Math.abs(truthOrder.corners[0].x - project(cam, W, H, [0, 0, 0]).x / W) > 1e-9 ||
      Math.abs(truthOrder.corners[0].y - project(cam, W, H, [0, 0, 0]).y / H) > 1e-9;
    let img = 0, metres = 0, sum = 0, n = 0;
    for (let i = 0; i <= 8; i++) {
      for (let j = 0; j <= 16; j++) {
        const wx = (COURT_W * i) / 8, wy = (COURT_L * j) / 16;
        const p = project(cam, W, H, [wx, wy, 0]);
        if (p.z <= 0.05 || p.x < 0 || p.x > W || p.y < 0 || p.y > H) continue;
        const m = rotated ? { x: COURT_W - wx, y: COURT_L - wy } : { x: wx, y: wy };
        const q = applyH(toImage, m);
        img = Math.max(img, Math.hypot(q.x - p.x / W, q.y - p.y / H));
        const back = applyH(toCourt, { x: p.x / W, y: p.y / H });
        const e = Math.hypot(back.x - m.x, back.y - m.y);
        metres = Math.max(metres, e);
        sum += e;
        n++;
      }
    }
    let corner = NaN;
    if (truthOrder.valid) {
      corner = 0;
      for (let k = 0; k < 4; k++) corner = Math.max(corner, Math.hypot(v[k].x - truthOrder.corners[k].x, v[k].y - truthOrder.corners[k].y));
    }
    const e: Errors = { img: n ? img : Infinity, metres: n ? metres : Infinity, metresMean: n ? sum / n : Infinity, corner, n };
    if (!best || e.img < best.img) best = e;
  }
  return best ?? { img: Infinity, metres: Infinity, metresMean: Infinity, corner: NaN, n: 0 };
}

// ---------------------------------------------------------------------------------------------
// Randomised scenario generators
// ---------------------------------------------------------------------------------------------

export type SceneKind =
  | 'behind' // camera behind the near baseline, whole court in frame
  | 'behindLow' // same, camera only 1.0-1.4 m high
  | 'partial' // behind the baseline but near baseline and/or a side cut off by the frame
  | 'diagonal' // from beyond a corner
  | 'side' // beside the court near the net line
  | 'sideBySide' // one or two more courts alongside
  | 'endToEnd' // another court beyond the far baseline
  | 'otherLines' // other sports' coloured lines on the floor
  | 'players' // 2-4 players occluding lines
  | 'degraded' // noise, blur, low contrast, wood planks
  | 'yellowOnBlue'
  | 'portrait'
  | 'hd' // 1280x720 input
  | 'whiteClutter' // another sport's court painted in the SAME colour, overlapping
  | 'glare' // soft bright reflections on the floor
  | 'wide' // ultra-wide lens (100-112 deg), no distortion
  | 'distortMild' // 3 % barrel distortion at the frame corners
  | 'distortStrong'; // fisheye-like, ~20 % at the corners

const pick = <T,>(r: () => number, a: T[]): T => a[Math.floor(r() * a.length)];
const uni = (r: () => number, a: number, b: number) => a + (b - a) * r();

/** Fraction of the court's reference grid that projects inside the frame. */
export function visibleFraction(cam: Camera, W: number, H: number): number {
  let n = 0, tot = 0;
  for (let i = 0; i <= 8; i++)
    for (let j = 0; j <= 16; j++) {
      const p = project(cam, W, H, [(COURT_W * i) / 8, (COURT_L * j) / 16, 0]);
      tot++;
      if (p.z > 0.05 && p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H) n++;
    }
  return n / tot;
}

function behindCam(r: () => number, W: number, H: number, full: boolean, hMin = 1.5, hMax = 4): Camera {
  for (let k = 0; k < 500; k++) {
    const z = uni(r, hMin, hMax);
    const cam: Camera = {
      pos: [uni(r, 1.2, 4.9), COURT_L + uni(r, full ? 2.5 : 0.8, full ? 7 : 3.5), z],
      lookAt: [COURT_W / 2 + uni(r, -0.8, 0.8), uni(r, 4.5, 9.5)],
      hfov: uni(r, 60, 82),
      roll: uni(r, -1.5, 1.5),
    };
    const v = visibleFraction(cam, W, H);
    if (full ? v > 0.995 : v > 0.5 && v < 0.93) return cam;
  }
  return { pos: [COURT_W / 2, COURT_L + 5, 2.5], lookAt: [COURT_W / 2, 7], hfov: 70 };
}

const RANDOM_COLORS: RGB[] = [[200, 40, 40], [40, 60, 200], [20, 20, 20], [220, 120, 20], [30, 160, 200]];

export function makeScene(kind: SceneKind, seed: number): Scene {
  const r = rng(seed * 7919 + kind.length * 104729 + kind.charCodeAt(0) * 31 + kind.charCodeAt(kind.length - 1));
  let W = 640, H = 360;
  if (kind === 'portrait') {
    W = 360;
    H = 640;
  } else if (kind === 'hd') {
    W = 1280;
    H = 720;
  }
  const floors: RGB[] = [[40, 120, 70], [30, 90, 150], [176, 140, 96], [110, 112, 118], [50, 140, 110]];
  const o: SceneOpts = {
    width: W,
    height: H,
    cam: { pos: [0, 0, 1], lookAt: [0, 0], hfov: 70 },
    floor: pick(r, floors),
    line: r() < 0.75 ? [245, 245, 245] : [240, 220, 50],
    noise: uni(r, 1, 4),
    seed,
    ss: kind === 'hd' ? 2 : 3,
  };
  const hall: [number, number, number, number] = [-uni(r, 2, 5), -uni(r, 2, 5), COURT_W + uni(r, 2, 5), COURT_L + 9];
  switch (kind) {
    case 'behind':
    case 'hd':
    case 'degraded':
    case 'yellowOnBlue':
    case 'otherLines':
    case 'players':
    case 'sideBySide':
    case 'endToEnd':
    case 'whiteClutter':
    case 'glare':
    case 'distortMild':
    case 'distortStrong':
      o.cam = behindCam(r, W, H, r() < 0.75);
      break;
    case 'wide':
      o.cam = behindCam(r, W, H, true);
      o.cam.hfov = uni(r, 100, 112);
      o.cam.pos[1] = COURT_L + uni(r, 1.2, 3);
      break;
    case 'portrait':
      o.cam = behindCam(r, W, H, true);
      o.cam.hfov = uni(r, 38, 50);
      if (visibleFraction(o.cam, W, H) < 0.6) o.cam = { pos: [3.05, COURT_L + 6, 2.5], lookAt: [3.05, 8], hfov: 45 };
      break;
    case 'behindLow':
      o.cam = behindCam(r, W, H, true, 1.0, 1.4);
      break;
    case 'partial':
      o.cam = behindCam(r, W, H, false);
      break;
    case 'diagonal': {
      const right = r() < 0.5;
      const ox = uni(r, 1, 4.5), oy = uni(r, 0.5, 4);
      o.cam = {
        pos: [right ? COURT_W + ox : -ox, COURT_L + oy, uni(r, 1.5, 4)],
        lookAt: [COURT_W / 2 + uni(r, -0.5, 0.5), uni(r, 5.5, 8.5)],
        hfov: uni(r, 68, 88),
        roll: uni(r, -1.5, 1.5),
      };
      break;
    }
    case 'side': {
      const right = r() < 0.5;
      const ox = uni(r, 3, 7);
      o.cam = {
        pos: [right ? COURT_W + ox : -ox, COURT_L / 2 + uni(r, -2.5, 2.5), uni(r, 1.5, 4)],
        lookAt: [COURT_W / 2, COURT_L / 2 + uni(r, -1, 1)],
        hfov: uni(r, 75, 95),
        roll: uni(r, -1.5, 1.5),
      };
      hall[0] = -9;
      hall[2] = COURT_W + 9;
      break;
    }
  }
  if (kind === 'sideBySide') {
    const gap = uni(r, 0.9, 2.2);
    const n = r() < 0.5 ? 1 : 2;
    o.courts = [];
    const first = r() < 0.5 ? 1 : -1;
    o.courts.push({ dx: first * (COURT_W + gap), dy: 0 });
    if (n === 2) o.courts.push({ dx: -first * (COURT_W + gap), dy: 0 });
    hall[0] = -(COURT_W + gap + 2);
    hall[2] = 2 * COURT_W + gap + 2;
  }
  if (kind === 'endToEnd') {
    const gap = uni(r, 1.5, 3);
    o.courts = [{ dx: 0, dy: -(COURT_L + gap) }];
    if (r() < 0.4) o.courts.push({ dx: COURT_W + 1.5, dy: -(COURT_L + gap) }, { dx: COURT_W + 1.5, dy: 0 });
    hall[1] = -(COURT_L + gap + 3);
    hall[2] = Math.max(hall[2], 2 * COURT_W + 3.5);
  }
  if (kind === 'otherLines') {
    o.extraLines = [];
    const n = 4 + Math.floor(r() * 6);
    for (let i = 0; i < n; i++) {
      const color = pick(r, RANDOM_COLORS);
      const t = r();
      if (t < 0.4) {
        const y = uni(r, -2, COURT_L + 2);
        o.extraLines.push({ seg: [hall[0], y, hall[2], y], color });
      } else if (t < 0.8) {
        const x = uni(r, -2, COURT_W + 2);
        o.extraLines.push({ seg: [x, hall[1], x, hall[3]], color });
      } else {
        o.extraLines.push({ seg: [uni(r, -2, 8), uni(r, 0, 13), uni(r, -2, 8), uni(r, 0, 13)], color });
      }
    }
  }
  if (kind === 'players' || r() < 0.3) {
    o.players = [];
    const n = kind === 'players' ? 2 + Math.floor(r() * 3) : 1;
    for (let i = 0; i < n; i++)
      o.players.push({ x: uni(r, 0.3, COURT_W - 0.3), y: uni(r, 0.5, COURT_L - 0.5), color: pick(r, [[230, 230, 230], [20, 20, 30], [200, 30, 30], [30, 60, 180], [240, 210, 40]] as RGB[]) });
  }
  if (kind === 'degraded') {
    o.noise = uni(r, 5, 10);
    o.blur = r() < 0.6 ? 1 : 0;
    if (r() < 0.5) {
      o.floor = [150, 140, 120];
      o.line = [205, 205, 195];
    } else {
      o.floor = [176, 140, 96];
      o.planks = uni(r, 10, 25);
    }
  }
  if (kind === 'whiteClutter') {
    // A volleyball court (9 x 18 m, with attack lines) in the court's own line colour, offset.
    const x0 = uni(r, -2.6, -0.3), y0 = uni(r, -3.5, -1), x1 = x0 + 9, y1 = y0 + 18;
    const color = o.line as RGB;
    o.extraLines = [
      { seg: [x0, y0, x1, y0], color }, { seg: [x0, y1, x1, y1], color },
      { seg: [x0, y0, x0, y1], color }, { seg: [x1, y0, x1, y1], color },
      { seg: [x0, y0 + 9, x1, y0 + 9], color }, { seg: [x0, y0 + 6, x1, y0 + 6], color }, { seg: [x0, y0 + 12, x1, y0 + 12], color },
    ];
    hall[0] = Math.min(hall[0], x0 - 2);
    hall[1] = Math.min(hall[1], y0 - 2);
    hall[2] = Math.max(hall[2], x1 + 2);
  }
  if (kind === 'glare') {
    o.glare = [];
    const n = 2 + Math.floor(r() * 3);
    for (let i = 0; i < n; i++) o.glare.push({ x: uni(r, 0, COURT_W), y: uni(r, 0, COURT_L), r: uni(r, 0.8, 2.5), a: uni(r, 0.5, 0.95) });
  }
  if (kind === 'distortMild') o.cam.distort = 0.05;
  if (kind === 'distortStrong') o.cam.distort = 0.3;
  if (kind === 'yellowOnBlue') {
    o.floor = [30, 90, 150];
    o.line = [240, 220, 50];
  }
  o.hall = hall;
  return renderScene(o);
}

export type NegativeKind = 'empty' | 'noise' | 'colouredLines' | 'randomWhiteLines' | 'ladder';

/** Scenes without a badminton court; the detector should return null (or very low confidence). */
export function makeNegative(kind: NegativeKind, seed: number): Scene {
  const r = rng(seed * 104723 + kind.length);
  const W = 640, H = 360;
  const o: SceneOpts = {
    width: W,
    height: H,
    cam: behindCam(r, W, H, true),
    mainCourt: false,
    net: false,
    noise: kind === 'noise' ? 25 : uni(r, 1, 5),
    seed,
    hall: [-6, -6, COURT_W + 6, COURT_L + 8],
    planks: r() < 0.5 ? 15 : 0,
    floor: pick(r, [[40, 120, 70], [176, 140, 96], [110, 112, 118]] as RGB[]),
  };
  if (kind === 'colouredLines' || kind === 'randomWhiteLines') {
    o.extraLines = [];
    const n = 6 + Math.floor(r() * 6);
    for (let i = 0; i < n; i++) {
      const color: RGB = kind === 'randomWhiteLines' ? [245, 245, 245] : pick(r, RANDOM_COLORS);
      if (kind === 'randomWhiteLines' && r() < 0.5)
        o.extraLines.push({ seg: [uni(r, -4, 10), uni(r, -2, 15), uni(r, -4, 10), uni(r, -2, 15)], color });
      else if (r() < 0.5) {
        const y = uni(r, -2, COURT_L + 2);
        o.extraLines.push({ seg: [uni(r, -6, 0), y, uni(r, 6, 12), y], color });
      } else {
        const x = uni(r, -3, COURT_W + 3);
        o.extraLines.push({ seg: [x, uni(r, -6, 2), x, uni(r, 10, 20)], color });
      }
    }
  }
  if (kind === 'ladder') {
    // A white rectangle with evenly spaced rungs (e.g. a volleyball court plus markings): parallel
    // white lines in two directions, but not badminton spacing.
    o.extraLines = [];
    const x0 = uni(r, -2, 0), x1 = x0 + 9, y0 = uni(r, -3, 0), n = 3 + Math.floor(r() * 2);
    const sp = 18 / n;
    for (let i = 0; i <= n; i++) o.extraLines.push({ seg: [x0, y0 + i * sp, x1, y0 + i * sp], color: [245, 245, 245] });
    o.extraLines.push({ seg: [x0, y0, x0, y0 + 18], color: [245, 245, 245] }, { seg: [x1, y0, x1, y0 + 18], color: [245, 245, 245] });
  }
  return renderScene(o);
}
