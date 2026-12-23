import { applyH, CFG, COURT_L, COURT_W, NET_Y, type Homography, type LM, type Pt, type RawPose } from '@xdab/shared';
import { L } from '@xdab/shared';

/** A rectangle in normalised image coordinates. */
export interface Box { x: number; y: number; w: number; h: number }

type Detect = (source: CanvasImageSource, box: Box) => RawPose[];

interface Track { box: Box; centre: Pt; misses: number; far: boolean }

/**
 * Only the near player is coached, so nearly every reading goes to them. The far side is glanced at
 * on one frame in this many, just to know where the opponent stands (which tells whose shot a shuttle is).
 */
const FAR_EVERY = 8;

const CORE = [L.lShoulder, L.rShoulder, L.lHip, L.rHip, L.lAnkle, L.rAnkle];

function bounds(lm: LM[]): Box {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const p of lm) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
const centreOf = (lm: LM[]): Pt => ({ x: (lm[L.lHip].x + lm[L.rHip].x) / 2, y: (lm[L.lHip].y + lm[L.rHip].y) / 2 });
const quality = (lm: LM[]) => CORE.reduce((s, i) => s + (lm[i].visibility ?? 1), 0) / CORE.length;

/**
 * Finds every player on the court, however small they are in the picture.
 *
 * The pose model only sees people well when they fill a good part of its
 * input, and players on the far side of a court rarely do. So instead of one
 * pass over the whole frame, each court half is searched as its own zoomed-in
 * region, and once a player is found they are followed with a close crop
 * around where they were in the previous frame.
 */
export class PlayerFinder {
  private tracks: Track[] = [];
  private frame = 0;
  /** Square search windows covering both court halves, overlapping by half. */
  private tiles: Box[] = [];
  private nextTile = 0;

  /** `aspect` is frame width / height; `perSide` is 1 for singles, 2 for doubles. */
  constructor(toImage: Homography, private toCourt: Homography, private aspect: number, private perSide: number) {
    this.setCourt(toImage, toCourt);
  }

  /** The court outline moved in the picture: the search windows follow, the players being followed are kept. */
  setCourt(toImage: Homography, toCourt: Homography) {
    this.toCourt = toCourt;
    this.tiles = [];
    const aspect = this.aspect;
    for (const far of [true, false]) {
      const r = halfRegion(toImage, far, aspect);
      const w = Math.min(r.w, r.h / aspect); // a square in pixels
      const n = Math.max(1, Math.ceil((r.w - w) / (w / 2)) + 1);
      for (let i = 0; i < n; i++) this.tiles.push({ x: n === 1 ? r.x : r.x + ((r.w - w) * i) / (n - 1), y: r.y, w, h: r.h });
    }
  }

  /** People being followed on each half of the court right now. */
  count() { let near = 0, far = 0; for (const t of this.tracks) if (t.misses <= 3) { if (t.far) far++; else near++; } return { near, far }; }

  /** For the evaluation overlay. */
  debug() { return { tiles: this.tiles, tracks: this.tracks.map((t) => t.box) }; }

  find(source: CanvasImageSource, detect: Detect): RawPose[] {
    // 1. Look closely at where each known player was, and search a few windows for anyone missing.
    const want = this.perSide * 2;
    // The near side is the one being coached: once everyone is found, it gets most of the readings.
    const rest = !this.everyone && this.tracks.length >= want && this.frame % FAR_EVERY !== 0;
    // Right after the coached player hits, the other side is watched as closely: where the receiver goes shows where the shot went.
    const attend = rest && performance.now() < this.attendUntil;
    const resting = new Set(!rest ? [] : attend ? this.tracks.filter((t) => (t.far === this.coachFar) === (this.frame % 2 === 0)) : this.tracks.filter((t) => t.far !== this.coachFar));
    // Coach view: everyone counts the same, so they take turns, two readings a frame, to keep the phone quick.
    // The turn goes by where people stand (left to right), since the list itself is reshuffled every frame.
    if (this.everyone && this.tracks.length > 2) {
      const order = [...this.tracks].sort((p, q) => p.centre.x - q.centre.x || p.centre.y - q.centre.y);
      const n = order.length, a = order[(this.frame * 2) % n], b = order[(this.frame * 2 + 1) % n];
      for (const t of this.tracks) if (t !== a && t !== b) resting.add(t);
    }
    const boxes = this.tracks.filter((t) => !resting.has(t)).map((t) => t.box);
    // In coach view one window is searched every frame: people come and go, and a short queue is normal.
    const scans = this.everyone ? 1 : this.tracks.length < want ? 3 : this.frame % 10 === 0 ? 1 : 0;
    for (let i = 0; i < scans; i++) boxes.push(this.tiles[this.nextTile++ % this.tiles.length]);
    let cands: { pose: RawPose; c: Pt; q: number; size: number }[] = [];
    for (const box of boxes) {
      for (const pose of detect(source, box)) {
        const q = quality(pose.image);
        if (q < 0.5 || !this.onCourt(pose)) continue;
        const b = bounds(pose.image);
        cands.push({ pose, c: centreOf(pose.image), q, size: Math.max(b.w, b.h / this.aspect) });
      }
    }
    // 2. The same player usually shows up in several windows: keep the clearest sighting.
    cands.sort((a, b) => b.q - a.q);
    const seen: typeof cands = [];
    for (const c of cands) if (!seen.some((k) => this.gap(k.c, c.c) < Math.max(k.size, c.size) * 0.3)) seen.push(c);
    cands = seen;
    // 3. Match sightings to known players, nearest first.
    const pairs: { t: Track; c: (typeof cands)[number]; d: number }[] = [];
    for (const t of this.tracks) for (const c of cands) pairs.push({ t, c, d: this.gap(t.centre, c.c) });
    pairs.sort((a, b) => a.d - b.d);
    const next: Track[] = [];
    const usedT = new Set<Track>(), usedC = new Set<unknown>();
    for (const { t, c, d } of pairs) {
      if (usedT.has(t) || usedC.has(c) || d > t.box.w * 0.6) continue;
      usedT.add(t); usedC.add(c);
      next.push({ box: this.cropAround(c.pose.image), centre: c.c, misses: 0, far: this.isFar(c.pose) });
    }
    for (const t of this.tracks) if (!usedT.has(t) && (resting.has(t) || ++t.misses <= 8)) next.push(t);
    for (const c of cands) if (!usedC.has(c) && next.length < want + 2) next.push({ box: this.cropAround(c.pose.image), centre: c.c, misses: 0, far: this.isFar(c.pose) });
    this.tracks = next;
    this.frame++;
    return cands.map((c) => c.pose);
  }

  /** Distance between two image points in frame widths. */
  private gap(a: Pt, b: Pt) { return Math.hypot(a.x - b.x, (a.y - b.y) / this.aspect); }

  /** Which side is being coached; the other side is only glanced at. Usually the near one. */
  coachFar = false;
  /** Until this moment (performance.now) the two sides take turns, frame by frame. */
  attendUntil = 0;
  /** Coach view: nobody is rested, everyone on the court is read in turn. */
  everyone = false;

  private isFar(pose: RawPose) {
    const im = pose.image;
    return applyH(this.toCourt, { x: (im[L.lAnkle].x + im[L.rAnkle].x) / 2, y: (im[L.lAnkle].y + im[L.rAnkle].y) / 2 }).y < NET_Y;
  }

  /** Feet on or near the court: ignores umpires, line judges and the crowd. */
  private onCourt(pose: RawPose) {
    const im = pose.image;
    const p = applyH(this.toCourt, { x: (im[L.lAnkle].x + im[L.rAnkle].x) / 2, y: (im[L.lAnkle].y + im[L.rAnkle].y) / 2 });
    const m = CFG.track.courtMargin;
    return p.x > -m && p.x < COURT_W + m && p.y > -3 * m && p.y < COURT_L + m;
  }

  /** A square (in pixels) crop around a pose with room for the racket arm and a lunge. */
  private cropAround(lm: LM[]): Box {
    const b = bounds(lm);
    const side = Math.max(b.w * this.aspect, b.h) * 1.9; // in units of frame height
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    return clamp({ x: cx - side / this.aspect / 2, y: cy - side / 2, w: side / this.aspect, h: side });
  }
}


function clamp(b: Box): Box {
  const x = Math.max(0, b.x), y = Math.max(0, b.y);
  return { x, y, w: Math.min(1, b.x + b.w) - x, h: Math.min(1, b.y + b.h) - y };
}

/** The part of the picture where players of one court half can appear. */
function halfRegion(toImage: Homography, far: boolean, aspect: number): Box {
  const [y0, y1] = far ? [0, NET_Y] : [NET_Y, COURT_L];
  const m = 0.8; // metres of margin around the lines
  const floor = [
    { x: -m, y: y0 - (far ? m : 0) }, { x: COURT_W + m, y: y0 - (far ? m : 0) },
    { x: COURT_W + m, y: y1 + (far ? 0 : m) }, { x: -m, y: y1 + (far ? 0 : m) },
  ].map((p) => applyH(toImage, p));
  let x0 = Math.min(...floor.map((p) => p.x)), x1 = Math.max(...floor.map((p) => p.x));
  let top = Math.min(...floor.map((p) => p.y));
  const bottom = Math.max(...floor.map((p) => p.y));
  // Head room: a player at the back of this half is about this tall in the picture.
  const a = applyH(toImage, { x: 0, y: y0 }), b = applyH(toImage, { x: COURT_W, y: y0 });
  const perMetre = Math.hypot(b.x - a.x, b.y - a.y) / COURT_W; // in frame widths
  top -= perMetre * 2.2 * aspect; // standing height plus a little; converted from frame widths to frame heights
  x0 -= perMetre * 0.5; x1 += perMetre * 0.5;
  return clamp({ x: x0, y: top, w: x1 - x0, h: bottom - top });
}
