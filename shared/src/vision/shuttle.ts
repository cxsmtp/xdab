import { CFG } from '../config';

/**
 * Follows the shuttle through the picture with fixed rules, no learned model.
 *
 * A shuttle is a small bright thing that is somewhere for one frame and gone the
 * next. So each frame is compared with the frames a moment before and after it:
 * pixels brighter than both are candidates. Candidates next to large moving areas
 * (players, rackets) are thrown out, and the rest are joined into paths that keep
 * a steady speed and direction. A path that lasts and travels is a flight.
 *
 * Positions are in pixels of the frames that are pushed in; the caller scales
 * frames to about CFG.shuttle.width wide so the size limits below hold.
 */
export interface ShuttlePoint {
  x: number;
  y: number;
  t: number;
}

export interface Flight {
  id: number;
  points: ShuttlePoint[];
  /** Velocity over the first few points, pixels per second. */
  vx: number;
  vy: number;
  /** True once the path has been lost: no more points will be added. */
  ended: boolean;
}

interface Track {
  id: number;
  pts: ShuttlePoint[];
  announced: boolean;
}

interface Held {
  g: Uint8Array;
  t: number;
}

export class ShuttleTracker {
  private frames: Held[] = [];
  private tracks: Track[] = [];
  private prevCands: ShuttlePoint[] = [];
  private nextId = 1;
  private mask: Uint8Array;
  private cells: Uint8Array;
  private readonly cw: number;
  private readonly ch: number;
  private stack: Int32Array;
  private tmp: Uint8Array;

  constructor(private readonly w: number, private readonly h: number) {
    this.mask = new Uint8Array(w * h);
    this.cw = Math.ceil(w / 8);
    this.ch = Math.ceil(h / 8);
    this.cells = new Uint8Array(this.cw * this.ch);
    this.stack = new Int32Array(4096);
    this.tmp = new Uint8Array(w * h);
  }

  /**
   * Feed one greyscale frame (one byte per pixel, row by row). Returns flights that
   * have just become certain (ended = false) and flights that have just finished
   * (ended = true, with every point).
   */
  push(gray: Uint8Array | Uint8ClampedArray, t: number): Flight[] {
    const c = CFG.shuttle;
    const last = this.frames[this.frames.length - 1];
    if (last && (t <= last.t || t - last.t > c.maxFrameGap)) this.reset();
    this.frames.push({ g: this.blur(gray), t });
    // The frame being judged sits between one about `spacing` seconds earlier and one as much later.
    const n = this.frames.length;
    let mid = -1;
    for (let i = n - 2; i >= 1; i--) {
      if (this.frames[n - 1].t - this.frames[i].t >= c.spacing - 1e-4) { mid = i; break; }
    }
    if (mid < 1) return [];
    let before = -1;
    for (let i = mid - 1; i >= 0; i--) {
      if (this.frames[mid].t - this.frames[i].t >= c.spacing - 1e-4) { before = i; break; }
    }
    if (before < 0) return [];
    const cur = this.frames[mid];
    if (cur.t <= this.doneT) return [];
    this.doneT = cur.t;
    const cands = this.candidates(this.frames[before].g, cur.g, this.frames[n - 1].g, cur.t);
    this.lastCandidates = cands.length;
    // Dozens of candidates at once means the camera itself moved; nothing in such a frame can be trusted.
    if (cands.length > CFG.shuttle.maxCandidates) cands.length = 0;
    const out = this.link(cands, cur.t);
    this.frames.splice(0, before);
    return out;
  }

  private doneT = -Infinity;
  /** Candidates found in the last frame judged (for tuning). */
  lastCandidates = 0;

  /** A light 3x3 blur: camera noise would otherwise look like thousands of tiny bright specks. */
  private blur(src: Uint8Array | Uint8ClampedArray): Uint8Array {
    const { w, h } = this;
    const out = new Uint8Array(w * h);
    const tmp = this.tmp;
    for (let y = 0; y < h; y++) {
      const r = y * w;
      tmp[r] = src[r]; tmp[r + w - 1] = src[r + w - 1];
      for (let x = 1; x < w - 1; x++) tmp[r + x] = (src[r + x - 1] + 2 * src[r + x] + src[r + x + 1]) >> 2;
    }
    out.set(tmp.subarray(0, w)); out.set(tmp.subarray((h - 1) * w), (h - 1) * w);
    for (let y = 1; y < h - 1; y++) {
      const r = y * w;
      for (let x = 0; x < w; x++) out[r + x] = (tmp[r + x - w] + 2 * tmp[r + x] + tmp[r + x + w]) >> 2;
    }
    return out;
  }

  /** Finish every open path (end of a recording). */
  flush(): Flight[] {
    const out: Flight[] = [];
    for (const tr of this.tracks) if (this.good(tr)) out.push(this.flight(tr, true));
    this.tracks = [];
    return out;
  }

  private reset() {
    this.frames = [];
    this.tracks = [];
    this.prevCands = [];
    this.doneT = -Infinity;
  }

  private candidates(a: Uint8Array, g: Uint8Array, b: Uint8Array, t: number): ShuttlePoint[] {
    const c = CFG.shuttle;
    const { w, h, mask, cells, cw } = this;
    cells.fill(0);
    for (let y = 0, i = 0; y < h; y++) {
      const row = (y >> 3) * cw;
      for (let x = 0; x < w; x++, i++) {
        const v = g[i];
        const da = v - a[i], db = v - b[i];
        mask[i] = da > c.brighter && db > c.brighter ? 1 : 0;
        if ((da > c.moving || da < -c.moving) && cells[row + (x >> 3)] < 255) cells[row + (x >> 3)]++;
      }
    }
    const out: ShuttlePoint[] = [];
    let stack = this.stack;
    for (let start = 0; start < w * h; start++) {
      if (mask[start] !== 1) continue;
      let sp = 0, area = 0, sx = 0, sy = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
      stack[sp++] = start;
      mask[start] = 2;
      while (sp > 0) {
        const p = stack[--sp];
        const px = p % w, py = (p - px) / w;
        area++; sx += px; sy += py;
        if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = py + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = px + dx;
            if (nx < 0 || nx >= w) continue;
            const q = ny * w + nx;
            if (mask[q] !== 1) continue;
            mask[q] = 2;
            if (sp >= stack.length) { const bigger = new Int32Array(stack.length * 2); bigger.set(stack); stack = this.stack = bigger; }
            stack[sp++] = q;
          }
        }
      }
      if (area < c.minArea || area > c.maxArea || x1 - x0 >= c.maxSize || y1 - y0 >= c.maxSize) continue;
      const cx = sx / area, cy = sy / area;
      if (this.nearBigMotion(cx, cy)) continue;
      out.push({ x: cx, y: cy, t });
    }
    return out;
  }

  /** True when the 8-pixel cell at this point, or one beside it, is mostly moving: a person, not a shuttle. */
  private nearBigMotion(x: number, y: number): boolean {
    const { cells, cw, ch } = this;
    const cx = Math.floor(x / 8), cy = Math.floor(y / 8);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
        if (cells[ny * cw + nx] >= CFG.shuttle.busyCell) return true;
      }
    }
    return false;
  }

  private link(cands: ShuttlePoint[], t: number): Flight[] {
    const c = CFG.shuttle;
    const out: Flight[] = [];
    const used = new Set<number>();
    const keep: Track[] = [];
    for (const tr of this.tracks) {
      const a = tr.pts[tr.pts.length - 2], b = tr.pts[tr.pts.length - 1];
      const gap = t - b.t;
      if (gap > c.maxGap) {
        if (this.good(tr)) out.push(this.flight(tr, true));
        continue;
      }
      const vx = (b.x - a.x) / (b.t - a.t), vy = (b.y - a.y) / (b.t - a.t);
      const px = b.x + vx * gap, py = b.y + vy * gap;
      const tol = c.tolerance + c.bend * Math.hypot(vx, vy) * gap;
      let best = -1, bestE = tol;
      cands.forEach((p, j) => {
        if (used.has(j)) return;
        const e = Math.hypot(p.x - px, p.y - py);
        if (e < bestE) { bestE = e; best = j; }
      });
      if (best >= 0) {
        used.add(best);
        tr.pts.push(cands[best]);
        if (!tr.announced && this.good(tr)) {
          tr.announced = true;
          out.push(this.flight(tr, false));
        }
      }
      keep.push(tr);
    }
    // Any two leftover candidates a plausible step apart may be the start of a path.
    cands.forEach((p, j) => {
      if (used.has(j)) return;
      for (const q of this.prevCands) {
        const dt = p.t - q.t;
        if (dt <= 0) continue;
        const speed = Math.hypot(p.x - q.x, p.y - q.y) / dt;
        if (speed >= c.minSpeed && speed <= c.maxSpeed) {
          keep.push({ id: this.nextId++, pts: [q, p], announced: false });
          break;
        }
      }
    });
    this.tracks = keep;
    this.prevCands = cands;
    return out;
  }

  private good(tr: Track): boolean {
    const c = CFG.shuttle;
    const n = tr.pts.length;
    const a = tr.pts[0], b = tr.pts[n - 1];
    const travel = Math.hypot(b.x - a.x, b.y - a.y);
    if (n < c.minPoints || travel < c.minTravel) return false;
    // A shuttle slows down smoothly. Noise joined up by chance jumps about: its steps vary wildly
    // in speed, and it covers far more ground than it travels.
    const speeds: number[] = [];
    let path = 0;
    for (let i = 1; i < n; i++) {
      const d = Math.hypot(tr.pts[i].x - tr.pts[i - 1].x, tr.pts[i].y - tr.pts[i - 1].y);
      path += d;
      speeds.push(d / (tr.pts[i].t - tr.pts[i - 1].t));
    }
    const sorted = [...speeds].sort((x, y) => x - y);
    const med = sorted[sorted.length >> 1];
    const wild = speeds.filter((v) => v > c.steady * med || v < med / c.steady).length;
    return wild <= Math.floor(n / 4) && travel >= c.straight * path;
  }

  private flight(tr: Track, ended: boolean): Flight {
    const k = Math.min(tr.pts.length - 1, CFG.shuttle.minPoints - 1);
    const a = tr.pts[0], b = tr.pts[k];
    const dt = Math.max(1e-3, b.t - a.t);
    return { id: tr.id, points: tr.pts.slice(), vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt, ended };
  }
}
