/**
 * Automatic badminton-court detection from a single video frame, classical computer vision only.
 *
 * Pipeline (after Farin et al., "Robust camera calibration for sport videos using court models"):
 *   1. downscale to about 480 px, take a "white-or-yellow" channel (min of R and G), mark thin
 *      bright ridge pixels and thin them to sub-pixel line centres;
 *   2. Hough transform with iterative peak removal, least-squares refit and a continuity test
 *      -> straight lines;
 *   3. split the lines into two families by vanishing point, drop lines above the horizon;
 *   4. for every pair of lines from each family, and every assignment of those four lines to
 *      court-model lines, the homography follows in closed form; rank assignments first by how
 *      many other model lines coincide with detected lines, then by line-pixel support;
 *   5. refine the best few by iterated point-to-line fitting of the whole model to line pixels,
 *      both as a free homography and as a real pinhole camera (7 degrees of freedom), and try
 *      re-labelled variants of the winner (singles/doubles side line, service line/baseline ...);
 *   6. pick the best supported court. Support is measured in image length, so a large (near)
 *      court beats a small (far) one.
 *
 * Assumptions: straight lines (no strong lens distortion), court lines brighter than the floor
 * and white or yellow, camera roughly upright. The pinhole fit assumes square pixels and a
 * principal point near the image centre, but a free homography is used when that fits clearly
 * better (e.g. cropped frames).
 *
 * Pure TypeScript, no DOM types, no dependencies. Not re-entrant (module-level scratch buffers),
 * which is fine on a single JS thread.
 */
import type { Pt } from '../types';

/** RGBA pixels, row-major, like ImageData. */
export interface Frame {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface CourtDetection {
  /** Outer (doubles) court corners in NORMALISED image coords (x/width, y/height), in the order
   *  far-left, far-right, near-right, near-left — exactly the order `courtHomography(corners)` in
   *  shared/src/geometry.ts expects ("near" = the baseline closest to the camera / lowest in the image).
   *  Corners may lie outside 0..1 when the court is only partly in view. */
  corners: Pt[];
  /** 0..1: how well the full court line model is supported by line pixels in the image. Reduced
   *  when few distinct lines carry the support, when little of the court is in view, when another
   *  court position explains the image nearly as well, or when the camera is too low to resolve
   *  the far end. About 0.6 and above is safe to accept automatically. */
  confidence: number;
  /** Fraction of the court model's line length that falls inside the image. */
  visible: number;
}

/** Intermediate results, for overlays and tuning. Coordinates are normalised like `corners`. */
export interface CourtDebug {
  detection: CourtDetection | null;
  /** Working image size after downscaling. */
  width: number;
  height: number;
  /** 1 where a line pixel was found (working resolution, row-major). */
  mask: Uint8Array;
  /** Detected straight lines as two points each (clipped to the frame); family is 0, 1 or -1. */
  lines: { a: Pt; b: Pt; support: number; family: number }[];
  /** Why detection stopped, when it returned null. */
  reason: string;
  /** Fraction of the in-view model line length supported by line pixels (before weighting). */
  support: number;
  /** Number of the 11 model lines with solid support. */
  linesSupported: number;
  /** Metres of court per working pixel at the least resolved visible point of the court. */
  coarsest: number;
  /** Counts and stage timings (ms: preprocess, hough, hypotheses, scoring + refinement). */
  stats: { linePixels: number; candidates: number; ms: number[]; finals: number[] };
}

// ---------------------------------------------------------------------------------------------
// Court model (metres). x across (0..6.10), y along (0 = far baseline .. 13.40 = near baseline).
// ---------------------------------------------------------------------------------------------
const CW = 6.1;
const CL = 13.4;
/** Lines running along the court (x = const): doubles/singles side lines and the centre line. */
const XS = [0, 0.46, CW / 2, CW - 0.46, CW];
/** Lines running across the court (y = const): baselines, doubles long service, short service. */
const YS = [0, 0.76, CL / 2 - 1.98, CL / 2 + 1.98, CL - 0.76, CL];
/** Model segments x1, y1, x2, y2. The net is deliberately absent: it is not a floor line. */
const SEGS: number[][] = [
  ...YS.map((y) => [0, y, CW, y]),
  [XS[0], 0, XS[0], CL],
  [XS[1], 0, XS[1], CL],
  [XS[3], 0, XS[3], CL],
  [XS[4], 0, XS[4], CL],
  [XS[2], 0, XS[2], YS[2]],
  [XS[2], YS[3], XS[2], CL],
];
/** Which of the 11 distinct model lines each segment belongs to (the centre line has two parts). */
const SEG_LINE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10];
const N_MODEL_LINES = 11;
/** Model samples every SAMPLE_STEP metres along each segment: x, y, segment index. */
const SAMPLE_STEP = 0.1;
const SAMPLES: { xy: Float64Array; seg: Int32Array; start: number[] } = (() => {
  const xy: number[] = [], seg: number[] = [], start: number[] = [];
  SEGS.forEach(([x1, y1, x2, y2], s) => {
    const n = Math.round(Math.hypot(x2 - x1, y2 - y1) / SAMPLE_STEP);
    start.push(seg.length);
    for (let i = 0; i <= n; i++) {
      xy.push(x1 + ((x2 - x1) * i) / n, y1 + ((y2 - y1) * i) / n);
      seg.push(s);
    }
  });
  start.push(seg.length);
  return { xy: new Float64Array(xy), seg: new Int32Array(seg), start };
})();

// ---------------------------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------------------------
/** Longest side of the working image in pixels. */
const WORK = 480;
const TAU1 = 3;
const TAU2 = 8;
const MAX_RUN = 12;
/** Ridge threshold in units of the noise sigma of a pixel difference. */
const NOISE_K = 4;
const THETA_BINS = 240;
const MAX_LINES = 44;
const MAX_FAMILY = 13;
/** Along a line, pixels further apart than SPAN_GAP px split it; stretches under SPAN_MIN px are ignored. */
const SPAN_GAP = 6;
const SPAN_MIN = 9;
const VP_ANGLE = (2.5 * Math.PI) / 180;
const MAX_CANDIDATES = 600;
/** Hypotheses matching this many fewer detected lines than the best one are not considered. */
const MATCH_SLACK = 3;
const REFINE_TOP = 6;
/** Distance (px) within which a projected model point counts as lying on a line pixel. */
const FINAL_TOL = 1.34;
/** Two hypotheses whose court positions differ by less than this (metres) are the same court. */
const SAME_METRES = 0.6;
/** A free homography must beat the camera-constrained fit by this fraction to be preferred. */
const CAMERA_SLACK = 0.07;
/** Height of the net's top tape above the floor (m), and how close (px) its prediction must fall. */
const NET_TOP = 1.54;
const TAPE_TOL = 2.4;
/** Metres of court per working pixel beyond which the far end is considered unreliable. */
const COARSE_LIMIT = 1.05;
/** Chamfer distance units per pixel. */
const CH = 3;

interface Gray {
  v: Uint8Array;
  w: number;
  h: number;
}

interface Line {
  /** Unit normal and offset: nx*x + ny*y = d, in centred working pixels. */
  nx: number;
  ny: number;
  d: number;
  support: number;
  /** Mean ridge contrast of the supporting pixels. */
  strength: number;
  /** Extent of the supporting pixels along the line direction (-ny, nx). */
  t0: number;
  t1: number;
  cx: number;
  cy: number;
  family: number;
}

/** Line pixels: a thinned mask, per-pixel sub-pixel offsets (1/16 px) and the list of positions. */
interface LineMask {
  mask: Uint8Array;
  ox: Int8Array;
  oy: Int8Array;
  xs: Float32Array;
  ys: Float32Array;
  /** Ridge contrast of each listed pixel (0..255). */
  str: Float32Array;
  n: number;
}

/** Row-major 3x3, model metres -> centred working pixels. */
type Mat = Float64Array;

interface Score {
  /** Image length (px) of in-view model samples on / off line pixels. */
  sup: number;
  unsup: number;
  /** Fraction of the model line length (metres) inside the frame. */
  visible: number;
  linesSupported: number;
  crossSupported: number;
  longSupported: number;
}

// ---------------------------------------------------------------------------------------------
// 1. Preprocessing
// ---------------------------------------------------------------------------------------------

/** Box-downscale to the working size and reduce to min(R, G): high for white and yellow paint,
 *  low for red, blue and green lines and for most floor colours. */
function prepare(frame: Frame): Gray {
  const { data, width: W, height: H } = frame;
  const s = Math.max(1, Math.max(W, H) / WORK);
  const w = Math.max(1, Math.round(W / s)), h = Math.max(1, Math.round(H / s));
  const v = new Uint8Array(w * h);
  if (w === W && h === H) {
    for (let i = 0, j = 0; i < w * h; i++, j += 4) v[i] = Math.min(data[j], data[j + 1]);
    return { v, w, h };
  }
  const xb = new Int32Array(w + 1), yb = new Int32Array(h + 1);
  for (let x = 0; x <= w; x++) xb[x] = Math.round((x * W) / w);
  for (let y = 0; y <= h; y++) yb[y] = Math.round((y * H) / h);
  for (let y = 0; y < h; y++) {
    const y0 = yb[y], y1 = Math.max(y0 + 1, yb[y + 1]);
    for (let x = 0; x < w; x++) {
      const x0 = xb[x], x1 = Math.max(x0 + 1, xb[x + 1]);
      let r = 0, g = 0;
      for (let yy = y0; yy < y1; yy++) {
        let j = (yy * W + x0) * 4;
        for (let xx = x0; xx < x1; xx++, j += 4) {
          r += data[j];
          g += data[j + 1];
        }
      }
      v[y * w + x] = Math.min(r, g) / ((y1 - y0) * (x1 - x0));
    }
  }
  return { v, w, h };
}

/**
 * Thin bright ridges: a pixel is a candidate if it is brighter than BOTH pixels a small distance
 * away on either side, horizontally or vertically (values are first averaged over 3 pixels ALONG
 * the presumed line, which suppresses sensor noise without blurring the line). Runs of candidates
 * are thinned to their centre so that every line is about one pixel wide whatever its real width.
 */
function linePixels(img: Gray): LineMask {
  const { v, w, h } = img;
  // Noise level from the median absolute difference of horizontal neighbours.
  const dh = new Int32Array(256);
  let nd = 0;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w - 1; x += 2) {
      dh[Math.abs(v[y * w + x] - v[y * w + x + 1])]++;
      nd++;
    }
  }
  let med = 0;
  for (let k = 0, c = 0; k < 256; k++) {
    c += dh[k];
    if (c >= nd / 2) {
      med = k + 0.5;
      break;
    }
  }
  const sigma = (med * 1.4826) / Math.SQRT2;
  // sv: sum over 3 vertical neighbours (for the horizontal test), sh: over 3 horizontal ones.
  const sv = new Uint16Array(w * h), sh = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) {
    const yu = y > 0 ? -w : 0, yd = y < h - 1 ? w : 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      sv[i] = v[i + yu] + v[i] + v[i + yd];
      sh[i] = v[x > 0 ? i - 1 : i] + v[i] + v[x < w - 1 ? i + 1 : i];
    }
  }
  const rh = new Uint16Array(w * h), rv = new Uint16Array(w * h);
  const hist = new Int32Array(256);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let a = 0;
      if (x >= TAU1 && x < w - TAU1) {
        const c = sv[i];
        a = Math.min(c - sv[i - TAU1], c - sv[i + TAU1]);
        if (x >= TAU2 && x < w - TAU2) a = Math.max(a, Math.min(c - sv[i - TAU2], c - sv[i + TAU2]));
      }
      let b = 0;
      if (y >= TAU1 && y < h - TAU1) {
        const c = sh[i];
        b = Math.min(c - sh[i - TAU1 * w], c - sh[i + TAU1 * w]);
        if (y >= TAU2 && y < h - TAU2) b = Math.max(b, Math.min(c - sh[i - TAU2 * w], c - sh[i + TAU2 * w]));
      }
      if (a < 0) a = 0;
      if (b < 0) b = 0;
      rh[i] = a;
      rv[i] = b;
      hist[Math.floor((a > b ? a : b) / 3)]++;
    }
  }
  // Threshold: relative to the strong ridges present (99th percentile) within fixed bounds, and
  // never below what noise alone would trigger (the 3-sums have noise sigma * sqrt(3)).
  let acc = 0, p99 = 255;
  const target = w * h * 0.01;
  for (let k = 255; k >= 0; k--) {
    acc += hist[k];
    if (acc >= target) {
      p99 = k;
      break;
    }
  }
  const thUnit = Math.max(8, Math.min(14, p99 * 0.15), (NOISE_K * sigma) / Math.sqrt(3));
  const th = Math.round(thUnit * 3);
  // Thin each run to one pixel at its response-weighted centre; the sub-pixel remainder is kept
  // (in 1/16 px) so that line fits are not limited by the pixel grid.
  const mask = new Uint8Array(w * h);
  const ox = new Int8Array(w * h), oy = new Int8Array(w * h);
  for (let y = 0; y < h; y++) {
    let run = 0, sw = 0, swx = 0;
    for (let x = 0; x <= w; x++) {
      const r = x < w ? rh[y * w + x] : 0;
      if (r >= th) {
        run++;
        sw += r;
        swx += r * x;
      } else {
        if (run > 0 && run <= MAX_RUN) {
          const c = swx / sw, xi = Math.round(c);
          mask[y * w + xi] = 1;
          ox[y * w + xi] = Math.round((c - xi) * 16);
        }
        run = 0;
        sw = 0;
        swx = 0;
      }
    }
  }
  for (let x = 0; x < w; x++) {
    let run = 0, sw = 0, swy = 0;
    for (let y = 0; y <= h; y++) {
      const r = y < h ? rv[y * w + x] : 0;
      if (r >= th) {
        run++;
        sw += r;
        swy += r * y;
      } else {
        if (run > 0 && run <= MAX_RUN) {
          const c = swy / sw, yi = Math.round(c);
          mask[yi * w + x] = 1;
          oy[yi * w + x] = Math.round((c - yi) * 16);
        }
        run = 0;
        sw = 0;
        swy = 0;
      }
    }
  }
  let n = 0;
  for (let i = 0; i < w * h; i++) n += mask[i];
  const xs = new Float32Array(n), ys = new Float32Array(n), str = new Float32Array(n);
  let k = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (mask[i]) {
        xs[k] = x + 0.5 + ox[i] / 16;
        ys[k] = y + 0.5 + oy[i] / 16;
        str[k++] = Math.max(rh[i], rv[i]) / 3;
      }
    }
  return { mask, ox, oy, xs, ys, str, n };
}

/** 3-4 chamfer distance to the nearest line pixel, capped at 255 (units of 1/CH pixel). */
function distanceMap(mask: Uint8Array, w: number, h: number): Uint8Array {
  const d = new Uint8Array(w * h);
  const D = CH + 1;
  for (let i = 0; i < w * h; i++) d[i] = mask[i] ? 0 : 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let m = d[i];
      if (m === 0) continue;
      if (x > 0 && d[i - 1] + CH < m) m = d[i - 1] + CH;
      if (y > 0) {
        if (d[i - w] + CH < m) m = d[i - w] + CH;
        if (x > 0 && d[i - w - 1] + D < m) m = d[i - w - 1] + D;
        if (x < w - 1 && d[i - w + 1] + D < m) m = d[i - w + 1] + D;
      }
      d[i] = m;
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      let m = d[i];
      if (m === 0) continue;
      if (x < w - 1 && d[i + 1] + CH < m) m = d[i + 1] + CH;
      if (y < h - 1) {
        if (d[i + w] + CH < m) m = d[i + w] + CH;
        if (x > 0 && d[i + w - 1] + D < m) m = d[i + w - 1] + D;
        if (x < w - 1 && d[i + w + 1] + D < m) m = d[i + w + 1] + D;
      }
      d[i] = m;
    }
  }
  return d;
}

// ---------------------------------------------------------------------------------------------
// 2. Hough lines
// ---------------------------------------------------------------------------------------------

function houghLines(xs: Float32Array, ys: Float32Array, str: Float32Array, n0: number, w: number, h: number): Line[] {
  let n = n0;
  const R = Math.ceil(Math.hypot(w, h) / 2) + 2;
  const NR = 2 * R + 1;
  const cos = new Float64Array(THETA_BINS), sin = new Float64Array(THETA_BINS);
  for (let t = 0; t < THETA_BINS; t++) {
    cos[t] = Math.cos((t * Math.PI) / THETA_BINS);
    sin[t] = Math.sin((t * Math.PI) / THETA_BINS);
  }
  // Pixel centres in centred coordinates.
  const px = new Float64Array(n), py = new Float64Array(n), ps = new Float32Array(str.subarray(0, n));
  for (let i = 0; i < n; i++) {
    px[i] = xs[i] - w / 2;
    py[i] = ys[i] - h / 2;
  }
  const acc = new Int32Array(THETA_BINS * NR);
  const vote = (i: number, s: number) => {
    const x = px[i], y = py[i];
    for (let t = 0; t < THETA_BINS; t++) acc[t * NR + ((x * cos[t] + y * sin[t] + R + 0.5) | 0)] += s;
  };
  for (let i = 0; i < n; i++) vote(i, 1);
  const alive = new Uint8Array(n).fill(1);
  const minVotes = Math.max(14, Math.round(Math.max(w, h) * 0.04));
  // Minimum continuous length. When the mask is so dense that scattered pixels alone would form
  // continuous stretches (lam = expected stray pixels per pixel of line), demand much more.
  const lam = (n / (w * h)) * 3.2;
  const minSupport = Math.max(16, Math.round(Math.max(w, h) * 0.04)) * (1 + (lam / 0.12) * (lam / 0.12));
  const lines: Line[] = [];
  // Valid stretches along the current line, as [lo, hi] pairs of the along-line coordinate.
  let spans: number[] = [];
  const fit = (nx: number, ny: number, d: number, tol: number, useSpans: boolean) => {
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, m = 0, ss = 0;
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      const e = px[i] * nx + py[i] * ny - d;
      if (e > tol || e < -tol) continue;
      if (useSpans) {
        const t = py[i] * nx - px[i] * ny;
        let inside = false;
        for (let k = 0; k < spans.length; k += 2)
          if (t >= spans[k] - 0.5 && t <= spans[k + 1] + 0.5) {
            inside = true;
            break;
          }
        if (!inside) continue;
      }
      sx += px[i]; sy += py[i];
      sxx += px[i] * px[i]; syy += py[i] * py[i]; sxy += px[i] * py[i];
      ss += ps[i];
      m++;
    }
    if (m < 2) return null;
    const cx = sx / m, cy = sy / m;
    const a = sxx / m - cx * cx, b = sxy / m - cx * cy, c = syy / m - cy * cy;
    // Direction of largest variance; the normal is perpendicular to it.
    const ang = 0.5 * Math.atan2(2 * b, a - c);
    const fx = -Math.sin(ang), fy = Math.cos(ang);
    return { nx: fx, ny: fy, d: fx * cx + fy * cy, m, cx, cy, strength: ss / m };
  };
  /** Find stretches where the pixels near the line are continuous: real paint, not scattered dots. */
  const findSpans = (nx: number, ny: number, d: number, tol: number): number => {
    const ts: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      const e = px[i] * nx + py[i] * ny - d;
      if (e > tol || e < -tol) continue;
      ts.push(py[i] * nx - px[i] * ny);
    }
    ts.sort((p, q) => p - q);
    spans = [];
    let total = 0;
    let s0 = 0;
    for (let k = 1; k <= ts.length; k++) {
      if (k < ts.length && ts[k] - ts[k - 1] <= SPAN_GAP) continue;
      const len = ts[k - 1] - ts[s0], cnt = k - s0;
      if (len >= SPAN_MIN && cnt >= 0.55 * len) {
        spans.push(ts[s0], ts[k - 1]);
        total += len;
      }
      s0 = k;
    }
    return total;
  };
  // Votes only ever decrease, so a max-heap of (stale) cell values finds each successive peak
  // without rescanning the accumulator: a popped entry whose value is still current is the maximum.
  let hn = 0;
  for (let i = 0; i < acc.length; i++) if (acc[i] >= minVotes) hn++;
  const heapV = new Int32Array(hn), heapI = new Int32Array(hn);
  hn = 0;
  const push = (val: number, idx: number) => {
    let c = hn++;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (heapV[p] >= val) break;
      heapV[c] = heapV[p];
      heapI[c] = heapI[p];
      c = p;
    }
    heapV[c] = val;
    heapI[c] = idx;
  };
  const pop = () => {
    const val = heapV[--hn], idx = heapI[hn];
    let c = 0;
    for (;;) {
      let k = 2 * c + 1;
      if (k >= hn) break;
      if (k + 1 < hn && heapV[k + 1] > heapV[k]) k++;
      if (heapV[k] <= val) break;
      heapV[c] = heapV[k];
      heapI[c] = heapI[k];
      c = k;
    }
    heapV[c] = val;
    heapI[c] = idx;
  };
  for (let i = 0; i < acc.length; i++) if (acc[i] >= minVotes) push(acc[i], i);
  let rejects = 0, dead = 0;
  for (let iter = 0; iter < MAX_LINES * 6 && lines.length < MAX_LINES && rejects < 40; iter++) {
    let bi = -1;
    while (hn > 0) {
      const val = heapV[0], idx = heapI[0];
      pop();
      const now = acc[idx];
      if (now === val) {
        bi = idx;
        break;
      }
      if (now >= minVotes) push(now, idx);
    }
    if (bi < 0) break;
    const t = Math.floor(bi / NR), r = (bi % NR) - R;
    let cur = { nx: cos[t], ny: sin[t], d: r, m: 0, cx: 0, cy: 0, strength: 0 };
    const f1 = fit(cur.nx, cur.ny, cur.d, 2.5, false);
    if (f1) cur = f1;
    const f2 = fit(cur.nx, cur.ny, cur.d, 1.6, false);
    if (f2) cur = f2;
    let support = findSpans(cur.nx, cur.ny, cur.d, 1.6);
    // Longest continuous stretch (other stretches may be unrelated collinear clutter).
    const longest = [0, 0];
    for (let k = 0; k < spans.length; k += 2)
      if (spans[k + 1] - spans[k] > longest[1] - longest[0]) {
        longest[0] = spans[k];
        longest[1] = spans[k + 1];
      }
    if (support > 0) {
      const f3 = fit(cur.nx, cur.ny, cur.d, 1.3, true);
      if (f3) cur = f3;
      else support = 0;
    }
    // Remove everything close to the fitted line (and to the raw peak, so the loop always advances).
    let removed = 0;
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      const e = Math.abs(px[i] * cur.nx + py[i] * cur.ny - cur.d);
      const e0 = Math.abs(px[i] * cos[t] + py[i] * sin[t] - r);
      if (e <= 2.2 || e0 <= 0.75) {
        alive[i] = 0;
        vote(i, -1);
        removed++;
      }
    }
    if (removed > 0 && acc[bi] >= minVotes) push(acc[bi], bi);
    dead += removed;
    if (dead > 256 && dead > n >> 3) {
      // Compact the pixel list so later passes do not revisit removed pixels.
      let k = 0;
      for (let i = 0; i < n; i++)
        if (alive[i]) {
          px[k] = px[i];
          py[k] = py[i];
          ps[k] = ps[i];
          alive[k++] = 1;
        }
      n = k;
      dead = 0;
    }
    if (support >= minSupport) {
      lines.push({ nx: cur.nx, ny: cur.ny, d: cur.d, support, strength: cur.strength, t0: longest[0], t1: longest[1], cx: cur.cx, cy: cur.cy, family: -1 });
      rejects = 0;
    } else rejects++;
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// 3. Vanishing-point families
// ---------------------------------------------------------------------------------------------

/** Lines of one direction on the floor meet in one image point; find the two dominant such sets. */
function splitFamilies(lines: Line[], scale: number): [Line[], Line[]] | null {
  const n = lines.length;
  if (n < 4) return null;
  const sinThr = Math.sin(VP_ANGLE);
  const free = new Uint8Array(n).fill(1);
  const wgt = lines.map((l) => Math.min(l.support, scale * 0.5) * l.strength);
  const sets: number[][] = [];
  const vps: number[][] = [];
  for (let fam = 0; fam < 2; fam++) {
    let bestW = 0;
    let bestSet: number[] = [];
    let bestVp = [0, 0, 0];
    for (let p = 0; p < n; p++) {
      if (!free[p]) continue;
      for (let q = p + 1; q < n; q++) {
        if (!free[q]) continue;
        const a = lines[p], b = lines[q];
        // Homogeneous intersection, with the offset scaled for conditioning.
        const az = -a.d / scale, bz = -b.d / scale;
        let vx = a.ny * bz - az * b.ny, vy = az * b.nx - a.nx * bz, vz = a.nx * b.ny - a.ny * b.nx;
        const vn = Math.hypot(vx, vy, vz);
        if (vn < 1e-12) continue;
        vx = (vx / vn) * scale; vy = (vy / vn) * scale; vz /= vn;
        let wsum = 0;
        const set: number[] = [];
        for (let m = 0; m < n; m++) {
          if (!free[m]) continue;
          const l = lines[m];
          const dx = vx - vz * l.cx, dy = vy - vz * l.cy;
          const dn = Math.sqrt(dx * dx + dy * dy);
          if (dn < 1e-9) continue;
          if (Math.abs(dx * l.nx + dy * l.ny) <= sinThr * dn) {
            // Floor lines stop short of their vanishing point. A point ON a line's painted
            // stretch is a crossing (e.g. side lines meeting the net tape), not a vanishing point.
            if (Math.abs(vz) > 1e-9) {
              const tv = ((vy / vz) * l.nx - (vx / vz) * l.ny);
              if (tv > l.t0 - 4 && tv < l.t1 + 4) continue;
            }
            wsum += wgt[m];
            set.push(m);
          }
        }
        if (set.length >= 2 && wsum > bestW) {
          bestW = wsum;
          bestSet = set;
          bestVp = [vx, vy, vz];
        }
      }
    }
    if (bestSet.length < 2) return null;
    for (const m of bestSet) {
      free[m] = 0;
      lines[m].family = fam;
    }
    sets.push(bestSet);
    vps.push(bestVp);
  }
  // The horizon joins the two vanishing points. Floor lines lie entirely on one side of it (below,
  // for a camera that is not upside down), so parallel lines above it - stands, walls, ceiling -
  // are dropped.
  const [v1, v2] = vps;
  const ha = v1[1] * v2[2] - v1[2] * v2[1], hb = v1[2] * v2[0] - v1[0] * v2[2], hc = v1[0] * v2[1] - v1[1] * v2[0];
  const hn = Math.hypot(ha, hb);
  const useHorizon = hn > 1e-9 && Math.abs(hb) > 0.5 * hn;
  const out = sets.map((set) => {
    let ls = set.map((m) => lines[m]);
    if (useHorizon) {
      const sg = hb > 0 ? 1 : -1;
      ls = ls.filter((l) => {
        const below = (sg * (ha * l.cx + hb * l.cy + hc)) / hn > 3;
        if (!below) l.family = -1;
        return below;
      });
    }
    return ls.sort((a, b) => b.support * b.strength - a.support * a.strength).slice(0, MAX_FAMILY);
  });
  if (out[0].length < 2 || out[1].length < 2) return null;
  return [out[0], out[1]];
}

// ---------------------------------------------------------------------------------------------
// 4. Hypotheses
// ---------------------------------------------------------------------------------------------

/** Camera plausibility of a floor homography: with square pixels and the principal point at the
 *  image centre, the two floor axes must back-project to perpendicular, equally scaled directions
 *  for SOME focal length. Returns the residual (0 = perfect) at the best focal length in range. */
function cameraResidual(H: Mat, dim: number): number {
  const a1 = H[0] * H[1] + H[3] * H[4], b1 = H[6] * H[7];
  const a2 = H[0] * H[0] + H[3] * H[3] - H[1] * H[1] - H[4] * H[4], b2 = H[6] * H[6] - H[7] * H[7];
  const den = a1 * a1 + a2 * a2;
  let s = den > 0 ? -(a1 * b1 + a2 * b2) / den : 0; // 1 / f^2
  const sMin = 1 / (16 * dim * dim), sMax = 1 / (0.09 * dim * dim); // f in 0.3 .. 4 x longest side
  if (!(s > sMin)) s = sMin;
  if (s > sMax) s = sMax;
  const n1 = s * (H[0] * H[0] + H[3] * H[3]) + H[6] * H[6];
  const n2 = s * (H[1] * H[1] + H[4] * H[4]) + H[7] * H[7];
  const cosang = Math.abs(s * a1 + b1) / Math.sqrt(n1 * n2);
  const asym = Math.abs(n1 - n2) / (n1 + n2);
  return Math.max(cosang, asym);
}

/** Image distance between two model points. */
function extent(H: Mat, x1: number, y1: number, x2: number, y2: number): number {
  const w1 = H[6] * x1 + H[7] * y1 + H[8], w2 = H[6] * x2 + H[7] * y2 + H[8];
  const dx = (H[0] * x1 + H[1] * y1 + H[2]) / w1 - (H[0] * x2 + H[1] * y2 + H[2]) / w2;
  const dy = (H[3] * x1 + H[4] * y1 + H[5]) / w1 - (H[3] * x2 + H[4] * y2 + H[5]) / w2;
  return Math.sqrt(dx * dx + dy * dy);
}

/** All four court corners in front of the camera and at sane positions. */
function plausible(H: Mat, dim: number): boolean {
  let wmin = Infinity, wmax = -Infinity;
  for (let k = 0; k < 4; k++) {
    const x = k === 1 || k === 2 ? CW : 0, y = k >= 2 ? CL : 0;
    const wv = H[6] * x + H[7] * y + H[8];
    if (wv < wmin) wmin = wv;
    if (wv > wmax) wmax = wv;
  }
  if (!(wmin > 0) || wmin < wmax * 0.004) return false;
  // Projected outline must be reasonably large.
  let area = 0;
  let px = 0, py = 0;
  for (let k = 0; k <= 4; k++) {
    const kk = k % 4;
    const x = kk === 1 || kk === 2 ? CW : 0, y = kk >= 2 ? CL : 0;
    const wv = H[6] * x + H[7] * y + H[8];
    const ix = (H[0] * x + H[1] * y + H[2]) / wv, iy = (H[3] * x + H[4] * y + H[5]) / wv;
    if (k > 0) area += px * iy - ix * py;
    px = ix; py = iy;
  }
  if (Math.abs(area) / 2 < dim * dim * 0.012) return false;
  // The court must be resolvable: a court squashed into a thin strip puts several model lines
  // within a pixel or two of each other, and then any single image line "supports" all of them.
  const across = extent(H, 0, CL / 2, CW, CL / 2), along = extent(H, CW / 2, 0, CW / 2, CL);
  if (across < dim * 0.05 || along < dim * 0.05) return false;
  return cameraResidual(H, dim) < 0.3;
}

interface Candidate {
  H: Mat;
  matched: number;
  s: number;
}

/**
 * Enumerate assignments. `A` are taken as lines across the court (y = const), `B` as lines along
 * it (x = const). The model is mirror-symmetric in both axes, so ordered pairs i<j, k<l suffice.
 */
function hypotheses(A: Line[], B: Line[], w: number, h: number, out: Map<number, Candidate>, best: { n: number }): void {
  const nA = A.length, nB = B.length;
  const dim = Math.max(w, h);
  const lim = dim * 6;
  // Intersections of every A line with every B line.
  const ix = new Float64Array(nA * nB), iy = new Float64Array(nA * nB);
  for (let e = 0; e < nA; e++)
    for (let f = 0; f < nB; f++) {
      const a = A[e], b = B[f];
      const det = a.nx * b.ny - a.ny * b.nx;
      if (Math.abs(det) < 1e-6) {
        ix[e * nB + f] = NaN;
        iy[e * nB + f] = NaN;
      } else {
        ix[e * nB + f] = (a.d * b.ny - a.ny * b.d) / det;
        iy[e * nB + f] = (a.nx * b.d - a.d * b.nx) / det;
      }
    }
  const nY = YS.length, nX = XS.length;
  const crossCnt = new Int32Array(nY * nY), longCnt = new Int32Array(nX * nX);
  const eps = 0.02;
  const tolAt = (x: number, y: number) => 2.5 + 0.012 * (Math.abs(x) + Math.abs(y));
  for (let a = 0; a < nA; a++) {
    for (let b = a + 1; b < nA; b++) {
      for (let c = 0; c < nB; c++) {
        for (let d = c + 1; d < nB; d++) {
          const x0 = ix[a * nB + c], y0 = iy[a * nB + c];
          const x1 = ix[a * nB + d], y1 = iy[a * nB + d];
          const x2 = ix[b * nB + d], y2 = iy[b * nB + d];
          const x3 = ix[b * nB + c], y3 = iy[b * nB + c];
          if (!(Math.abs(x0) < lim && Math.abs(y0) < lim && Math.abs(x1) < lim && Math.abs(y1) < lim &&
            Math.abs(x2) < lim && Math.abs(y2) < lim && Math.abs(x3) < lim && Math.abs(y3) < lim)) continue;
          // Unit square -> quad (Heckbert). (0,0)->P0 (a,c), (1,0)->P1 (a,d), (1,1)->P2 (b,d), (0,1)->P3 (b,c).
          const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3;
          const dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
          const den = dx1 * dy2 - dx2 * dy1;
          if (Math.abs(den) < 1e-9) continue;
          const g = (sx * dy2 - dx2 * sy) / den, hh = (dx1 * sy - sx * dy1) / den;
          if (1 + g < eps || 1 + hh < eps || 1 + g + hh < eps) continue;
          const qa = x1 - x0 + g * x1, qb = x3 - x0 + hh * x3, qc = x0;
          const qd = y1 - y0 + g * y1, qe = y3 - y0 + hh * y3, qf = y0;
          if (Math.abs(qa * qe - qb * qd) < 30) continue; // degenerate sliver

          // Across lines: model y -> v; predicted crossing points on lines c (u=0) and d (u=1).
          let bestCross = 0;
          for (let i = 0; i < nY; i++) {
            for (let j = i + 1; j < nY; j++) {
              let cnt = 2;
              for (let m = 0; m < nY; m++) {
                if (m === i || m === j) continue;
                const v = (YS[m] - YS[i]) / (YS[j] - YS[i]);
                const w0 = hh * v + 1, w1 = g + hh * v + 1;
                if (w0 < eps || w1 < eps) continue;
                const p0x = (qb * v + qc) / w0, p0y = (qe * v + qf) / w0;
                const p1x = (qa + qb * v + qc) / w1, p1y = (qd + qe * v + qf) / w1;
                const t0 = tolAt(p0x, p0y), t1 = tolAt(p1x, p1y);
                for (let e = 0; e < nA; e++) {
                  if (e === a || e === b) continue;
                  const ex = ix[e * nB + c] - p0x, ey = iy[e * nB + c] - p0y;
                  if (!(ex * ex + ey * ey < t0 * t0)) continue;
                  const fx = ix[e * nB + d] - p1x, fy = iy[e * nB + d] - p1y;
                  if (fx * fx + fy * fy < t1 * t1) {
                    cnt++;
                    break;
                  }
                }
              }
              crossCnt[i * nY + j] = cnt;
              if (cnt > bestCross) bestCross = cnt;
            }
          }
          // Along lines: model x -> u; predicted crossing points on lines a (v=0) and b (v=1).
          let bestLong = 0;
          for (let k = 0; k < nX; k++) {
            for (let l = k + 1; l < nX; l++) {
              let cnt = 2;
              for (let m = 0; m < nX; m++) {
                if (m === k || m === l) continue;
                const u = (XS[m] - XS[k]) / (XS[l] - XS[k]);
                const w0 = g * u + 1, w1 = g * u + hh + 1;
                if (w0 < eps || w1 < eps) continue;
                const p0x = (qa * u + qc) / w0, p0y = (qd * u + qf) / w0;
                const p1x = (qa * u + qb + qc) / w1, p1y = (qd * u + qe + qf) / w1;
                const t0 = tolAt(p0x, p0y), t1 = tolAt(p1x, p1y);
                for (let f = 0; f < nB; f++) {
                  if (f === c || f === d) continue;
                  const ex = ix[a * nB + f] - p0x, ey = iy[a * nB + f] - p0y;
                  if (!(ex * ex + ey * ey < t0 * t0)) continue;
                  const fx = ix[b * nB + f] - p1x, fy = iy[b * nB + f] - p1y;
                  if (fx * fx + fy * fy < t1 * t1) {
                    cnt++;
                    break;
                  }
                }
              }
              longCnt[k * nX + l] = cnt;
              if (cnt > bestLong) bestLong = cnt;
            }
          }
          if (bestCross + bestLong < Math.max(5, best.n - MATCH_SLACK)) continue;
          if (bestCross + bestLong > best.n) best.n = bestCross + bestLong;
          for (let i = 0; i < nY; i++) {
            for (let j = i + 1; j < nY; j++) {
              const cc = crossCnt[i * nY + j];
              for (let k = 0; k < nX; k++) {
                for (let l = k + 1; l < nX; l++) {
                  const total = cc + longCnt[k * nX + l];
                  if (total < 5 || total < best.n - MATCH_SLACK) continue;
                  const sxm = 1 / (XS[l] - XS[k]), sym = 1 / (YS[j] - YS[i]);
                  const H = new Float64Array(9);
                  H[0] = qa * sxm; H[1] = qb * sym; H[2] = qc - XS[k] * H[0] - YS[i] * H[1];
                  H[3] = qd * sxm; H[4] = qe * sym; H[5] = qf - XS[k] * H[3] - YS[i] * H[4];
                  H[6] = g * sxm; H[7] = hh * sym; H[8] = 1 - XS[k] * H[6] - YS[i] * H[7];
                  if (!plausible(H, dim)) continue;
                  canonical(H);
                  const key = cornerKey(H);
                  const prev = out.get(key);
                  if (!prev || prev.matched < total) out.set(key, { H, matched: total, s: 0 });
                }
              }
            }
          }
        }
      }
    }
  }
}

/**
 * The court model is symmetric under x -> CW - x and y -> CL - y, so four homographies draw the
 * same lines. Pick one in place: positive depth, the y = CL baseline nearer the camera, and no
 * mirroring (model x runs left to right as displayed).
 */
function canonical(H: Mat): void {
  if (H[6] * CW * 0.5 + H[7] * CL * 0.5 + H[8] < 0) for (let i = 0; i < 9; i++) H[i] = -H[i];
  if (H[7] > 0) {
    for (let r = 0; r < 9; r += 3) {
      H[r + 2] += CL * H[r + 1];
      H[r + 1] = -H[r + 1];
    }
  }
  const det = H[0] * (H[4] * H[8] - H[5] * H[7]) - H[1] * (H[3] * H[8] - H[5] * H[6]) + H[2] * (H[3] * H[7] - H[4] * H[6]);
  if (det < 0) {
    for (let r = 0; r < 9; r += 3) {
      H[r + 2] += CW * H[r];
      H[r] = -H[r];
    }
  }
}

/** Hash of the projected outer corners on a coarse grid, to merge duplicate hypotheses. */
function cornerKey(H: Mat): number {
  let key = 0;
  for (let k = 0; k < 4; k++) {
    const x = k === 1 || k === 2 ? CW : 0, y = k >= 2 ? CL : 0;
    const wv = H[6] * x + H[7] * y + H[8];
    const qx = Math.round((H[0] * x + H[1] * y + H[2]) / wv / 5);
    const qy = Math.round((H[3] * x + H[4] * y + H[5]) / wv / 5);
    key = (Math.imul(key, 1000003) ^ Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663)) | 0;
  }
  return key;
}

// ---------------------------------------------------------------------------------------------
// 5. Scoring and refinement
// ---------------------------------------------------------------------------------------------

const LINE_SUP = new Float64Array(N_MODEL_LINES), LINE_IN = new Float64Array(N_MODEL_LINES);

/** Project the model and measure how much of its in-view line length lies on line pixels. */
function scoreModel(H: Mat, dmap: Uint8Array, w: number, h: number, tol: number, stride: number): Score {
  const { xy, start } = SAMPLES;
  const tolC = tol * CH;
  const hw = w / 2, hh = h / 2;
  let sup = 0, unsup = 0, vis = 0, tot = 0;
  const lineSup = LINE_SUP, lineIn = LINE_IN;
  lineSup.fill(0);
  lineIn.fill(0);
  for (let s = 0; s < SEGS.length; s++) {
    let lx = 0, ly = 0, have = false;
    for (let i = start[s]; i < start[s + 1]; i += stride) {
      const X = xy[2 * i], Y = xy[2 * i + 1];
      const wv = H[6] * X + H[7] * Y + H[8];
      const x = (H[0] * X + H[1] * Y + H[2]) / wv + hw, y = (H[3] * X + H[4] * Y + H[5]) / wv + hh;
      let step = 0;
      if (have) step = Math.sqrt((x - lx) * (x - lx) + (y - ly) * (y - ly));
      lx = x; ly = y;
      if (!have) {
        have = true;
        continue;
      }
      tot++;
      const xi = Math.floor(x), yi = Math.floor(y);
      // The ridge detector cannot see lines within TAU1 px of the border; do not expect them there.
      if (xi < TAU1 + 1 || yi < TAU1 + 1 || xi >= w - TAU1 - 1 || yi >= h - TAU1 - 1) continue;
      vis++;
      if (step > 12) step = 12;
      const li = SEG_LINE[s];
      lineIn[li] += step;
      if (dmap[yi * w + xi] <= tolC) {
        sup += step;
        lineSup[li] += step;
      } else unsup += step;
    }
  }
  let linesSupported = 0, crossSupported = 0, longSupported = 0;
  for (let l = 0; l < N_MODEL_LINES; l++) {
    if (lineIn[l] >= 12 && lineSup[l] >= 0.55 * lineIn[l]) {
      linesSupported++;
      if (l < YS.length) crossSupported++;
      else longSupported++;
    }
  }
  return { sup, unsup, visible: tot ? vis / tot : 0, linesSupported, crossSupported, longSupported };
}

const objective = (s: Score) => s.sup - s.unsup;

/** Solve the n x n system M x = r in place (Gauss-Jordan, partial pivoting). */
function solve(M: Float64Array, r: Float64Array, n: number): boolean {
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let i = c + 1; i < n; i++) if (Math.abs(M[i * n + c]) > Math.abs(M[p * n + c])) p = i;
    if (Math.abs(M[p * n + c]) < 1e-14) return false;
    if (p !== c) {
      for (let k = 0; k < n; k++) {
        const t = M[c * n + k];
        M[c * n + k] = M[p * n + k];
        M[p * n + k] = t;
      }
      const t = r[c];
      r[c] = r[p];
      r[p] = t;
    }
    for (let i = 0; i < n; i++) {
      if (i === c) continue;
      const f = M[i * n + c] / M[c * n + c];
      if (f === 0) continue;
      for (let k = c; k < n; k++) M[i * n + k] -= f * M[c * n + k];
      r[i] -= f * r[c];
    }
  }
  for (let c = 0; c < n; c++) r[c] /= M[c * n + c];
  return true;
}

// Association buffers: model point, image normal, target normal coordinate (px), relative depth.
const A_MAX = SAMPLES.seg.length;
const A_X = new Float64Array(A_MAX), A_Y = new Float64Array(A_MAX);
const A_NX = new Float64Array(A_MAX), A_NY = new Float64Array(A_MAX);
const A_C = new Float64Array(A_MAX), A_W = new Float64Array(A_MAX);

/**
 * For every in-view model sample, look along its line's image normal (up to `rad` px) for the
 * nearest line pixel. Fills the association buffers and returns the number of matches.
 */
function associate(H: Mat, lm: LineMask, w: number, h: number, rad: number): number {
  const { mask, ox, oy } = lm;
  const { xy, start } = SAMPLES;
  const hw = w / 2, hh = h / 2;
  let used = 0;
  for (let s = 0; s < SEGS.length; s++) {
    // Tangent in the model; the image normal is taken from a short step along it.
    const horizontal = SEGS[s][1] === SEGS[s][3];
    const tx = horizontal ? 0.2 : 0, ty = horizontal ? 0 : 0.2;
    let prevx = NaN, prevy = NaN;
    for (let i = start[s]; i < start[s + 1]; i++) {
      const X = xy[2 * i], Y = xy[2 * i + 1];
      const wv = H[6] * X + H[7] * Y + H[8];
      const x = (H[0] * X + H[1] * Y + H[2]) / wv, y = (H[3] * X + H[4] * Y + H[5]) / wv;
      // Skip samples that land within half a pixel of the previous one (far end of the court).
      if (Math.abs(x - prevx) + Math.abs(y - prevy) < 0.7) continue;
      prevx = x; prevy = y;
      if (x + hw < 1 || y + hh < 1 || x + hw >= w - 1 || y + hh >= h - 1) continue;
      const w2 = H[6] * (X + tx) + H[7] * (Y + ty) + H[8];
      const ax = (H[0] * (X + tx) + H[1] * (Y + ty) + H[2]) / w2 - x;
      const ay = (H[3] * (X + tx) + H[4] * (Y + ty) + H[5]) / w2 - y;
      const an = Math.sqrt(ax * ax + ay * ay);
      if (an < 1e-9) continue;
      const nx = -ay / an, ny = ax / an;
      let found = NaN;
      for (let k = 0; k <= rad * 4; k++) {
        const off = (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * 0.5;
        if (Math.abs(off) > rad) break;
        const qx = Math.floor(x + hw + nx * off), qy = Math.floor(y + hh + ny * off);
        if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
        const qi = qy * w + qx;
        if (mask[qi]) {
          // Offset of that line pixel (sub-pixel position) along the normal.
          found = (qx + 0.5 + ox[qi] / 16 - hw - x) * nx + (qy + 0.5 + oy[qi] / 16 - hh - y) * ny;
          break;
        }
      }
      if (Number.isNaN(found)) continue;
      A_X[used] = X; A_Y[used] = Y;
      A_NX[used] = nx; A_NY[used] = ny;
      A_C[used] = nx * x + ny * y + found;
      A_W[used] = wv / H[8];
      used++;
    }
  }
  return used;
}

/**
 * Iterated point-to-line fit: every model sample is matched to the nearest line pixel along its
 * line's normal, and the homography is re-solved by weighted least squares so the samples move
 * onto those pixels (only the normal offset is constrained, so partial lines are used as they are).
 */
function refine(H0: Mat, mask: LineMask, w: number, h: number): Mat {
  const sc = Math.max(w, h) / 2; // image coordinates are scaled to about +-1 for conditioning
  let H = H0;
  const radii = [4, 3, 2, 2, 1.5, 1.5];
  const M = new Float64Array(64), r = new Float64Array(8), row = new Float64Array(8);
  for (let it = 0; it < radii.length; it++) {
    const used = associate(H, mask, w, h, radii[it]);
    if (used < 24) break;
    M.fill(0);
    r.fill(0);
    for (let i = 0; i < used; i++) {
      // n . P(q) = c, with P(q) = (h1.q, h2.q) / (h3.q) and image coords scaled by 1/sc.
      const X = A_X[i], Y = A_Y[i], nx = A_NX[i], ny = A_NY[i], c = A_C[i] / sc;
      row[0] = nx * X; row[1] = nx * Y; row[2] = nx;
      row[3] = ny * X; row[4] = ny * Y; row[5] = ny;
      row[6] = -c * X; row[7] = -c * Y;
      const wt2 = 1 / (A_W[i] * A_W[i]);
      for (let p = 0; p < 8; p++) {
        const rp = row[p] * wt2;
        for (let q = p; q < 8; q++) M[p * 8 + q] += rp * row[q];
        r[p] += rp * c;
      }
    }
    // Light damping towards the current solution keeps poorly observed directions in place.
    let tr = 0;
    for (let p = 0; p < 8; p++) tr += M[p * 9];
    const lam = tr * 1e-7;
    const cur = [H[0] / H[8] / sc, H[1] / H[8] / sc, H[2] / H[8] / sc, H[3] / H[8] / sc, H[4] / H[8] / sc, H[5] / H[8] / sc, H[6] / H[8], H[7] / H[8]];
    for (let p = 0; p < 8; p++) {
      for (let q = 0; q < p; q++) M[p * 8 + q] = M[q * 8 + p];
      M[p * 9] += lam;
      r[p] += lam * cur[p];
    }
    if (!solve(M, r, 8)) break;
    const Hn = new Float64Array(9);
    for (let p = 0; p < 6; p++) Hn[p] = r[p] * sc;
    Hn[6] = r[6]; Hn[7] = r[7]; Hn[8] = 1;
    let ok = true;
    for (let p = 0; p < 8; p++) if (!Number.isFinite(Hn[p])) ok = false;
    if (!ok) break;
    H = Hn;
  }
  return H;
}

/** Pinhole camera looking at the floor: focal length (px), rotation columns r1, r2, translation. */
interface Cam {
  f: number;
  r1: number[];
  r2: number[];
  t: number[];
}

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Nearest pinhole camera (square pixels, principal point at the image centre) to a homography. */
function decompose(H: Mat, dim: number): Cam | null {
  const sg = H[6] * CW * 0.5 + H[7] * CL * 0.5 + H[8] < 0 ? -1 : 1;
  const a1 = H[0] * H[1] + H[3] * H[4], b1 = H[6] * H[7];
  const a2 = H[0] * H[0] + H[3] * H[3] - H[1] * H[1] - H[4] * H[4], b2 = H[6] * H[6] - H[7] * H[7];
  const den = a1 * a1 + a2 * a2;
  let s = den > 0 ? -(a1 * b1 + a2 * b2) / den : 0;
  const sMin = 1 / (16 * dim * dim), sMax = 1 / (0.09 * dim * dim);
  if (!(s > sMin)) s = sMin;
  if (s > sMax) s = sMax;
  const f = 1 / Math.sqrt(s);
  const a = [(sg * H[0]) / f, (sg * H[3]) / f, sg * H[6]];
  const b = [(sg * H[1]) / f, (sg * H[4]) / f, sg * H[7]];
  const la = Math.hypot(a[0], a[1], a[2]), lb = Math.hypot(b[0], b[1], b[2]);
  if (!(la > 0) || !(lb > 0)) return null;
  const lam = 2 / (la + lb);
  // Symmetric orthonormalisation of the two floor axes.
  const u = a.map((v) => v / la), v0 = b.map((v) => v / lb);
  const sum = u.map((v, i) => v + v0[i]), dif = u.map((v, i) => v - v0[i]);
  const ls = Math.hypot(sum[0], sum[1], sum[2]), ld = Math.hypot(dif[0], dif[1], dif[2]);
  if (!(ls > 1e-9) || !(ld > 1e-9)) return null;
  const r1 = sum.map((v, i) => (v / ls + dif[i] / ld) * Math.SQRT1_2);
  const r2 = sum.map((v, i) => (v / ls - dif[i] / ld) * Math.SQRT1_2);
  return { f, r1, r2, t: [(sg * H[2] * lam) / f, (sg * H[5] * lam) / f, sg * H[8] * lam] };
}

/**
 * The net is not a floor line, but once a hypothesis implies a camera its white top tape
 * (1.55 m above the middle of the court) has a predictable place in the image. Returns the image
 * length (px) of that predicted tape lying on line pixels: a bonus for hypotheses that explain it,
 * which stops the tape itself being mistaken for a baseline or service line. No net, no bonus.
 */
function tapeSupport(H: Mat, dmap: Uint8Array, w: number, h: number): number {
  const c = decompose(H, Math.max(w, h));
  if (!c) return 0;
  let up = cross(c.r1, c.r2);
  // The camera is above the floor: its centre -R^T t has positive height.
  if (-(up[0] * c.t[0] + up[1] * c.t[1] + up[2] * c.t[2]) < 0) up = up.map((v) => -v);
  const hw = w / 2, hh = h / 2;
  const N = 48;
  let sup = 0, lx = 0, ly = 0;
  for (let i = 0; i <= N; i++) {
    const X = (CW * i) / N, Y = CL / 2, Z = NET_TOP;
    const zc = c.r1[2] * X + c.r2[2] * Y + up[2] * Z + c.t[2];
    if (!(zc > 1e-6)) return 0;
    const x = (c.f * (c.r1[0] * X + c.r2[0] * Y + up[0] * Z + c.t[0])) / zc + hw;
    const y = (c.f * (c.r1[1] * X + c.r2[1] * Y + up[1] * Z + c.t[1])) / zc + hh;
    if (i > 0) {
      const xi = Math.floor(x), yi = Math.floor(y);
      if (xi >= 0 && yi >= 0 && xi < w && yi < h && dmap[yi * w + xi] <= TAPE_TOL * CH) {
        sup += Math.min(12, Math.sqrt((x - lx) * (x - lx) + (y - ly) * (y - ly)));
      }
    }
    lx = x;
    ly = y;
  }
  return sup;
}

/** The camera after a small rotation `om` (axis-angle), a translation step and a log-focal step. */
function moveCam(c: Cam, om: number[], dt: number[], dlf: number): Cam {
  const th = Math.hypot(om[0], om[1], om[2]);
  let r1 = c.r1, r2 = c.r2;
  if (th > 1e-12) {
    const k = om.map((v) => v / th);
    const cs = Math.cos(th), sn = Math.sin(th);
    const rot = (v: number[]) => {
      const kxv = cross(k, v), kd = k[0] * v[0] + k[1] * v[1] + k[2] * v[2];
      return v.map((x, i) => x * cs + kxv[i] * sn + k[i] * kd * (1 - cs));
    };
    r1 = rot(r1);
    r2 = rot(r2);
  }
  return { f: c.f * Math.exp(dlf), r1, r2, t: [c.t[0] + dt[0], c.t[1] + dt[1], c.t[2] + dt[2]] };
}

function camH(c: Cam, out: Float64Array): void {
  out[0] = c.f * c.r1[0]; out[1] = c.f * c.r2[0]; out[2] = c.f * c.t[0];
  out[3] = c.f * c.r1[1]; out[4] = c.f * c.r2[1]; out[5] = c.f * c.t[1];
  out[6] = c.r1[2]; out[7] = c.r2[2]; out[8] = c.t[2];
}

/**
 * Like refine(), but the homography is constrained to come from a real pinhole camera (7 degrees
 * of freedom instead of 8). This ties the scale along the court to the scale across it, which
 * matters when one direction is poorly observed: a low camera squashing the far half into a few
 * pixels, or a baseline outside the frame. Returns null if no sensible camera fits.
 */
function refineCamera(H0: Mat, mask: LineMask, w: number, h: number): Mat | null {
  const dim = Math.max(w, h);
  let cam = decompose(H0, dim);
  if (!cam) return null;
  const H = new Float64Array(9), Hp = new Float64Array(9);
  camH(cam, H);
  const radii = [3, 2, 1.5, 1.5];
  const res0 = new Float64Array(A_MAX), J = new Float64Array(A_MAX * 7);
  const M = new Float64Array(49), g = new Float64Array(7);
  const residuals = (Hm: Float64Array, n: number, out: Float64Array) => {
    let cost = 0;
    for (let i = 0; i < n; i++) {
      const X = A_X[i], Y = A_Y[i];
      const wv = Hm[6] * X + Hm[7] * Y + Hm[8];
      const e = (A_NX[i] * (Hm[0] * X + Hm[1] * Y + Hm[2]) + A_NY[i] * (Hm[3] * X + Hm[4] * Y + Hm[5])) / wv - A_C[i];
      out[i] = e;
      cost += e * e;
    }
    return cost;
  };
  const eps = [1e-4, 1e-4, 1e-4, 1e-3, 1e-3, 1e-3, 1e-4];
  const tmp = new Float64Array(A_MAX);
  for (let it = 0; it < radii.length; it++) {
    const n = associate(H, mask, w, h, radii[it]);
    if (n < 24) return it === 0 ? null : H;
    for (let inner = 0; inner < 2; inner++) {
      const cost0 = residuals(H, n, res0);
      const d = [0, 0, 0, 0, 0, 0, 0];
      for (let p = 0; p < 7; p++) {
        d[p] = eps[p];
        camH(moveCam(cam, [d[0], d[1], d[2]], [d[3], d[4], d[5]], d[6]), Hp);
        residuals(Hp, n, tmp);
        for (let i = 0; i < n; i++) J[i * 7 + p] = (tmp[i] - res0[i]) / eps[p];
        d[p] = 0;
      }
      M.fill(0);
      g.fill(0);
      for (let i = 0; i < n; i++) {
        for (let p = 0; p < 7; p++) {
          const jp = J[i * 7 + p];
          g[p] -= jp * res0[i];
          for (let q = p; q < 7; q++) M[p * 7 + q] += jp * J[i * 7 + q];
        }
      }
      for (let p = 0; p < 7; p++) {
        for (let q = 0; q < p; q++) M[p * 7 + q] = M[q * 7 + p];
        M[p * 8] *= 1.001;
        M[p * 8] += 1e-9;
      }
      if (!solve(M, g, 7)) break;
      let ok = true;
      for (let p = 0; p < 7; p++) if (!Number.isFinite(g[p])) ok = false;
      if (!ok || Math.abs(g[6]) > 1.5) break;
      const next = moveCam(cam, [g[0], g[1], g[2]], [g[3], g[4], g[5]], g[6]);
      camH(next, Hp);
      if (residuals(Hp, n, tmp) > cost0) break;
      cam = next;
      H.set(Hp);
    }
  }
  if (cam.f < 0.3 * dim || cam.f > 4 * dim || !(cam.t[2] > 0)) return null;
  return H;
}

// ---------------------------------------------------------------------------------------------
// 6. Putting it together
// ---------------------------------------------------------------------------------------------

function project(H: Mat, X: number, Y: number): Pt {
  const wv = H[6] * X + H[7] * Y + H[8];
  return { x: (H[0] * X + H[1] * Y + H[2]) / wv, y: (H[3] * X + H[4] * Y + H[5]) / wv };
}

/**
 * Re-assignment variants. A hypothesis is often right about where lines are but wrong about WHICH
 * model lines they are (e.g. singles side line taken for the doubles one, or a long service line
 * for the baseline). Enumerate every re-labelling of two model lines along one axis and return the
 * best few that describe a different court position, best first.
 */
function variants(H: Mat, dmap: Uint8Array, w: number, h: number, keep: number): Mat[] {
  const dim = Math.max(w, h);
  const floor = 0.5 * objective(scoreModel(H, dmap, w, h, 2, 3));
  const top: { H: Mat; o: number }[] = [];
  const T = new Float64Array(9);
  // Try the model re-parametrised along one axis: new coordinate t' sits at old a * t' + b.
  const consider = (axis: number, a: number, b: number) => {
    if (Math.abs(a - 1) < 1e-6 && Math.abs(b) < 1e-6) return;
    T.set(H);
    for (let r = 0; r < 9; r += 3) {
      T[r + 2] += b * T[r + axis];
      T[r + axis] *= a;
    }
    if (!plausible(T, dim)) return;
    let o = objective(scoreModel(T, dmap, w, h, 2, 3));
    if (o <= floor) return;
    o += tapeSupport(T, dmap, w, h);
    if (top.length >= keep && o <= top[top.length - 1].o) return;
    if (disagreement(H, T, w, h) < SAME_METRES) return;
    // Keep the list distinct among itself too.
    let dup = -1;
    for (let q = 0; q < top.length; q++) if (disagreement(top[q].H, T, w, h) < SAME_METRES) dup = q;
    if (dup >= 0) {
      if (top[dup].o >= o) return;
      top.splice(dup, 1);
    }
    top.push({ H: new Float64Array(T), o });
    top.sort((p, q) => q.o - p.o);
    if (top.length > keep) top.pop();
  };
  for (let axis = 0; axis < 2; axis++) {
    const V = axis === 0 ? XS : YS;
    // (a) Two model lines re-labelled as two other model lines.
    for (let k = 0; k < V.length; k++)
      for (let l = k + 1; l < V.length; l++)
        for (let k2 = 0; k2 < V.length; k2++)
          for (let l2 = k2 + 1; l2 < V.length; l2++) {
            const a = (V[l] - V[k]) / (V[l2] - V[k2]);
            consider(axis, a, V[k] - a * V[k2]);
          }
    // (b) ONE model line re-labelled, with a range of scales along this axis. Covers views with a
    // single usable line in one direction (the other one matched having been, say, the net tape).
    for (let i = -4; i <= 4; i++) {
      const a = Math.exp((i / 4) * Math.log(2.5));
      for (const vo of V) for (const vn of V) consider(axis, a, vo - a * vn);
    }
  }
  return top.map((t) => t.H);
}

/** Inverse of a homography, scaled so that points in front of the camera keep positive depth. */
function invert(H: Mat): Mat {
  const [a, b, c, d, e, f, g, hh, i] = H;
  const det = a * (e * i - f * hh) - b * (d * i - f * g) + c * (d * hh - e * g);
  const s = det < 0 ? -1 : 1;
  return new Float64Array([e * i - f * hh, c * hh - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * hh - e * g, b * g - a * hh, a * e - b * d].map((v) => v * s));
}

/**
 * How far apart (metres on the court) two homographies place the same image points, over the part
 * of the court that is in the frame. The labelling rotated by 180 degrees is the same court.
 */
function disagreement(A: Mat, B: Mat, w: number, h: number): number {
  const Ai = invert(A), Bi = invert(B);
  let best = Infinity;
  for (let rot = 0; rot < 2; rot++) {
    let m = 0, n = 0;
    for (let dir = 0; dir < 2; dir++) {
      const F = dir ? B : A, G = dir ? Ai : Bi;
      for (let i = 0; i <= 4; i++) {
        for (let j = 0; j <= 8; j++) {
          const x = (CW * i) / 4, y = (CL * j) / 8;
          const p = project(F, x, y);
          if (!(Math.abs(p.x) < w * 0.5 && Math.abs(p.y) < h * 0.5)) continue;
          n++;
          // A point the other homography puts behind its camera is as different as it gets.
          let e = 99;
          if (G[6] * p.x + G[7] * p.y + G[8] > 0) {
            const q = project(G, p.x, p.y);
            e = rot ? Math.hypot(CW - q.x - x, CL - q.y - y) : Math.hypot(q.x - x, q.y - y);
          }
          if (e > m) m = e;
        }
      }
    }
    if (n > 0 && m < best) best = m;
  }
  return best;
}

export function detectCourtDebug(frame: Frame): CourtDebug {
  const t0 = Date.now();
  const img = prepare(frame);
  const { w, h } = img;
  const dim = Math.max(w, h);
  const lp = linePixels(img);
  const stats = { linePixels: lp.n, candidates: 0, ms: [Date.now() - t0], finals: [] as number[] };
  const dbg: CourtDebug = { detection: null, width: w, height: h, mask: lp.mask, lines: [], reason: '', support: 0, linesSupported: 0, coarsest: 0, stats };
  if (w < 32 || h < 32) {
    dbg.reason = 'frame too small';
    return dbg;
  }
  if (lp.n < 60) {
    dbg.reason = 'too few line pixels';
    return dbg;
  }
  // Very busy images (texture, noise): keep a random-ish subset for the Hough vote only.
  let { xs, ys, str, n } = lp;
  const cap = 14000;
  if (n > cap) {
    const step = n / cap;
    const xs2 = new Float32Array(cap), ys2 = new Float32Array(cap), str2 = new Float32Array(cap);
    for (let i = 0; i < cap; i++) {
      const j = Math.floor(i * step);
      xs2[i] = xs[j];
      ys2[i] = ys[j];
      str2[i] = str[j];
    }
    xs = xs2; ys = ys2; str = str2; n = cap;
  }
  const lines = houghLines(xs, ys, str, n, w, h);
  const fam = splitFamilies(lines, dim);
  stats.ms.push(Date.now() - t0);
  dbg.lines = lines.map((l) => {
    // Two points far along the line, clipped roughly to the frame.
    const tx = -l.ny, ty = l.nx;
    const bx = l.nx * l.d, by = l.ny * l.d;
    const ext = dim;
    return {
      a: { x: (bx - tx * ext + w / 2) / w, y: (by - ty * ext + h / 2) / h },
      b: { x: (bx + tx * ext + w / 2) / w, y: (by + ty * ext + h / 2) / h },
      support: l.support,
      family: l.family,
    };
  });
  if (!fam) {
    dbg.reason = 'no two line families';
    return dbg;
  }
  const dmap = distanceMap(lp.mask, w, h);
  const cands = new Map<number, Candidate>();
  const bestMatch = { n: 0 };
  hypotheses(fam[0], fam[1], w, h, cands, bestMatch);
  hypotheses(fam[1], fam[0], w, h, cands, bestMatch);
  stats.candidates = cands.size;
  stats.ms.push(Date.now() - t0);
  if (cands.size === 0) {
    dbg.reason = 'no consistent hypothesis';
    return dbg;
  }
  let list = [...cands.values()].sort((a, b) => b.matched - a.matched);
  if (list.length > MAX_CANDIDATES) list = list.slice(0, MAX_CANDIDATES);
  for (const c of list) c.s = objective(scoreModel(c.H, dmap, w, h, 2, 3));
  list.sort((a, b) => b.s - a.s);

  // Refine the best hypotheses and re-score them strictly, keeping one entry per court position.
  const finals: { H: Mat; sc: Score; obj: number; expanded: boolean }[] = [];
  let bestObj = 0;
  const addFinal = (H0: Mat) => {
    let H = H0;
    let sc = scoreModel(H, dmap, w, h, FINAL_TOL, 1);
    const Hr = refine(H0, lp, w, h);
    if (plausible(Hr, dim)) {
      const sr = scoreModel(Hr, dmap, w, h, FINAL_TOL, 1);
      if (objective(sr) >= objective(sc)) {
        H = Hr;
        sc = sr;
      }
    }
    // Prefer the fit that a real pinhole camera can produce, unless it explains clearly less.
    let obj = objective(sc) * (1 - CAMERA_SLACK);
    // (Skipped for hypotheses too weak to win or to count as a close runner-up.)
    const Hc = objective(sc) > 0.7 * bestObj ? refineCamera(H, lp, w, h) : null;
    if (Hc && plausible(Hc, dim)) {
      const scc = scoreModel(Hc, dmap, w, h, FINAL_TOL, 1);
      if (objective(scc) >= obj) {
        H = Hc;
        sc = scc;
        obj = objective(scc);
      }
    }
    obj += tapeSupport(H, dmap, w, h);
    if (obj > bestObj) bestObj = obj;
    for (const f of finals) {
      if (disagreement(f.H, H, w, h) >= SAME_METRES) continue;
      if (obj > f.obj) {
        f.H = H;
        f.sc = sc;
        f.obj = obj;
        f.expanded = false;
      }
      return;
    }
    finals.push({ H, sc, obj, expanded: false });
  };
  // Seeds are taken best first, skipping ones that describe a court already seeded.
  const seeds: Mat[] = [];
  for (let i = 0; i < list.length && seeds.length < REFINE_TOP; i++) {
    if (list[i].s <= 0) break;
    const Hs = list[i].H;
    if (seeds.some((q) => disagreement(q, Hs, w, h) < SAME_METRES)) continue;
    seeds.push(Hs);
  }
  for (const Hs of seeds) addFinal(Hs);
  // The best one or two also get their re-labelled variants tried (and thereby compared against).
  for (let round = 0; round < 2 && finals.length > 0; round++) {
    finals.sort((a, b) => b.obj - a.obj);
    const b0 = finals[0];
    if (b0.expanded) break;
    b0.expanded = true;
    for (const T of variants(b0.H, dmap, w, h, 5)) addFinal(T);
  }
  if (finals.length === 0) {
    dbg.reason = 'no supported hypothesis';
    return dbg;
  }
  // Polish: the fits use a few fixed iterations, so give the winner two more rounds.
  for (let round = 0; round < 2; round++) {
    finals.sort((a, b) => b.obj - a.obj);
    addFinal(finals[0].H);
  }
  finals.sort((a, b) => b.obj - a.obj);
  stats.finals = finals.map((f) => Math.round(f.obj));
  stats.ms.push(Date.now() - t0);
  const best = finals[0];
  const sc = best.sc;
  // Support ratio, corrected for the support a randomly placed model would get in this image.
  let near = 0;
  for (let i = 0; i < dmap.length; i++) if (dmap[i] <= FINAL_TOL * CH) near++;
  const p0 = near / dmap.length;
  const rawRatio = sc.sup / Math.max(1e-9, sc.sup + sc.unsup);
  const ratio = p0 < 0.5 ? Math.max(0, (rawRatio - p0) / (1 - p0)) : 0;
  dbg.support = ratio;
  dbg.linesSupported = sc.linesSupported;
  if (sc.crossSupported < 2 || sc.longSupported < 2 || sc.linesSupported < 5) {
    dbg.reason = 'too few supported model lines';
    return dbg;
  }
  if (ratio < 0.5 || sc.sup < dim * 0.9) {
    dbg.reason = 'weak support';
    return dbg;
  }
  // How finely the image resolves the court where it is resolved worst (usually the far baseline).
  let coarsest = 0;
  for (let i = 0; i <= 4; i++) {
    for (let j = 0; j <= 8; j++) {
      const X = (CW * i) / 4, Y = (CL * j) / 8;
      const p = project(best.H, X, Y);
      if (Math.abs(p.x) > w / 2 || Math.abs(p.y) > h / 2) continue;
      const along = extent(best.H, X, Math.max(0, Y - 0.25), X, Math.min(CL, Y + 0.25)) / 0.5;
      const across = extent(best.H, Math.max(0, X - 0.25), Y, Math.min(CW, X + 0.25), Y) / 0.5;
      const mpp = 1 / Math.max(1e-6, Math.min(along, across) * (Y === 0 || Y === CL || X === 0 || X === CW ? 2 : 1));
      if (mpp > coarsest) coarsest = mpp;
    }
  }
  dbg.coarsest = coarsest;
  // Confidence: support ratio, scaled down when few distinct lines carry it, when little of the
  // court is in view, and when a different court position explains the image nearly as well.
  let conf = Math.min(1, Math.max(0, (ratio - 0.45) / 0.45));
  conf *= Math.min(1, 0.4 + 0.085 * sc.linesSupported);
  conf *= Math.min(1, 0.6 + sc.visible);
  // A camera so low that one pixel covers more than about a metre of court at the far end cannot
  // pin that end down, however well the near lines fit.
  if (coarsest > COARSE_LIMIT) conf *= Math.pow(COARSE_LIMIT / coarsest, 4);
  if (finals.length > 1 && best.obj > 0) {
    const margin = (best.obj - Math.max(0, finals[1].obj)) / best.obj;
    conf *= Math.min(1, 0.5 + margin * 2.5);
  }
  conf = Math.max(0, Math.min(1, conf));

  // Corner order: canonical() puts the y = CL baseline nearer the camera (smaller projective
  // depth) and keeps the corners clockwise as displayed: far-left, far-right, near-right, near-left.
  const H = best.H;
  canonical(H);
  const pts = [project(H, 0, 0), project(H, CW, 0), project(H, CW, CL), project(H, 0, CL)];
  dbg.detection = {
    corners: pts.map((p) => ({ x: (p.x + w / 2) / w, y: (p.y + h / 2) / h })),
    confidence: conf,
    visible: sc.visible,
  };
  return dbg;
}

/**
 * Find the badminton court nearest the camera in one RGBA frame. Returns null when no court is
 * supported well enough. Call it on a still frame a few times per second, not per video frame.
 */
export function detectCourt(frame: Frame): CourtDetection | null {
  return detectCourtDebug(frame).detection;
}
