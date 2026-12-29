/**
 * Footwork read from where a player goes, with or without a shuttle: every trip away from their
 * base and back is one "reach". For each: which corner, how far, how long out, how long back and
 * how deeply the knees bent at the far point. This is what a coach watches in shadow and
 * resistance-band drills, and it holds in rallies too.
 */
export interface TrackPoint {
  t: number;
  /** Own half, metres: x across the court, y away from the net (0 at the net). */
  x: number;
  y: number;
  /** The more bent of the two knees, degrees (180 = straight). */
  knee: number;
}

export type Corner = 'front-left' | 'front-right' | 'mid-left' | 'mid-right' | 'rear-left' | 'rear-right' | 'front' | 'rear';

export interface Reach {
  /** When the far point was reached (session seconds). */
  t: number;
  corner: Corner;
  /** Metres from base at the far point. */
  dist: number;
  /** Seconds from leaving base to the far point. */
  out: number;
  /** Seconds from the far point back to base; null when the player did not come back in time. */
  back: number | null;
  /** Deepest knee bend around the far point, degrees. */
  knee: number;
}

export interface FootworkSummary {
  reaches: number;
  /** Per corner: how many, and the averages. */
  corners: Partial<Record<Corner, { n: number; out: number; back: number | null; knee: number; dist: number }>>;
  /** Share of reaches after which the player was back at base within `backWithin` seconds. */
  recovered: number;
  /** Share of front-court reaches with a real lunge (knee bent to `lungeKnee` or less). */
  lunged: number | null;
}

export const FOOTWORK = {
  /** Leaving base starts beyond this (m); being back is within `home`. */
  away: 1.0,
  home: 0.7,
  /** A trip must get this far (m) to count, and must not last longer than `maxTrip` seconds. */
  minReach: 1.3,
  maxTrip: 6,
  /** Base is the middle of where the player was over this many seconds around the moment. */
  baseWindow: 20,
  /** Back at base within this long (s) after the far point counts as recovered. */
  backWithin: 2.0,
  /** A front-court reach with the knee bent to this (degrees) or less is a lunge. */
  lungeKnee: 130,
  /** Sideways or front-to-back share of the trip below which it is called straight forward/back or pure sideways. */
  axis: 0.35,
};

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };

function cornerOf(dx: number, dy: number): Corner {
  const d = Math.hypot(dx, dy) || 1;
  const side = dx < 0 ? 'left' : 'right';
  if (Math.abs(dx) / d < FOOTWORK.axis) return dy < 0 ? 'front' : 'rear';
  if (Math.abs(dy) / d < FOOTWORK.axis) return `mid-${side}`;
  return `${dy < 0 ? 'front' : 'rear'}-${side}`;
}

export function findReaches(track: TrackPoint[]): Reach[] {
  const c = FOOTWORK;
  const out: Reach[] = [];
  if (track.length < 10) return out;
  // Base: the middle of where the player was around each moment, so a drill that drifts is still read right.
  let lo = 0, hi = 0;
  const base = track.map((p) => {
    while (track[lo].t < p.t - c.baseWindow / 2) lo++;
    while (hi < track.length - 1 && track[hi + 1].t <= p.t + c.baseWindow / 2) hi++;
    const w = track.slice(lo, hi + 1);
    return { x: median(w.map((q) => q.x)), y: median(w.map((q) => q.y)) };
  });
  // During a trip the base stays where it was when the player left it.
  let start = -1, peak = -1, lastHome = 0, dPeak = 0, home0 = base[0];
  for (let i = 0; i < track.length; i++) {
    const b = start < 0 ? base[i] : home0;
    const di = Math.hypot(track[i].x - b.x, track[i].y - b.y);
    if (start < 0) {
      if (di <= c.home) lastHome = i;
      if (di > c.away) { start = lastHome; peak = i; dPeak = di; home0 = b; }
      continue;
    }
    if (di > dPeak) { peak = i; dPeak = di; }
    const gone = track[i].t - track[start].t;
    const home = di <= c.home;
    if (!home && gone <= c.maxTrip && i < track.length - 1) continue;
    if (dPeak >= c.minReach && track[peak].t - track[start].t > 0.15) {
      const near = track.filter((p) => Math.abs(p.t - track[peak].t) <= 0.4 && p.knee > 0);
      out.push({
        t: Math.round(track[peak].t * 100) / 100,
        corner: cornerOf(track[peak].x - home0.x, track[peak].y - home0.y),
        dist: Math.round(dPeak * 10) / 10,
        out: Math.round((track[peak].t - track[start].t) * 100) / 100,
        back: home ? Math.round((track[i].t - track[peak].t) * 100) / 100 : null,
        knee: near.length ? Math.round(Math.min(...near.map((p) => p.knee))) : 0,
      });
    }
    start = -1;
    lastHome = i;
  }
  return out;
}

export function summariseFootwork(reaches: Reach[]): FootworkSummary {
  const c = FOOTWORK;
  const avg = (v: number[]) => (v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 : 0);
  const corners: FootworkSummary['corners'] = {};
  for (const k of new Set(reaches.map((r) => r.corner))) {
    const rs = reaches.filter((r) => r.corner === k);
    const backs = rs.filter((r) => r.back !== null).map((r) => r.back as number);
    const knees = rs.filter((r) => r.knee > 0).map((r) => r.knee);
    corners[k] = { n: rs.length, out: avg(rs.map((r) => r.out)), back: backs.length ? avg(backs) : null, knee: Math.round(avg(knees)), dist: Math.round(avg(rs.map((r) => r.dist)) * 10) / 10 };
  }
  const front = reaches.filter((r) => r.corner.startsWith('front') && r.knee > 0);
  return {
    reaches: reaches.length,
    corners,
    recovered: reaches.length ? Math.round((100 * reaches.filter((r) => r.back !== null && r.back <= c.backWithin).length) / reaches.length) / 100 : 0,
    lunged: front.length ? Math.round((100 * front.filter((r) => r.knee <= c.lungeKnee).length) / front.length) / 100 : null,
  };
}
