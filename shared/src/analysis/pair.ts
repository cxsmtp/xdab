import type { SavedSession } from '../saved';

/**
 * Two recordings of the same play, one phone behind each player, joined into one exchange by the
 * clock time each phone saved. Each phone only reads its own near player well, so each recording
 * supplies that player's strokes; together they give who hit what, what came back, and how soon.
 */
export interface PairedStroke { t: number; who: 'a' | 'b'; type: string; x: number; y: number; dir?: 's' | 'c' }

export interface ReplyRow {
  /** The stroke that came at the player. */
  incoming: string;
  count: number;
  /** What the player hit back, most frequent first. */
  replies: { type: string; count: number }[];
  /** Seconds from the opponent's hit to the player's own, on average. */
  time: number;
}

export interface PairResult {
  /** Seconds both recordings cover together. */
  overlap: number;
  /** Seconds added to recording B's clock to bring the two phones into step. */
  clockShift: number;
  strokes: PairedStroke[];
  rallies: { count: number; longest: number; average: number };
  /** For each player: how they answered each kind of stroke. */
  replies: { a: ReplyRow[]; b: ReplyRow[] };
}

/** Longest pause between one player's hit and the other's that still counts as the same rally. */
const REPLY_MAX = 3;
/** Two hits closer together than this cannot be a hit and its reply. */
const REPLY_MIN = 0.25;

const own = (s: SavedSession, who: 'a' | 'b', base: number): PairedStroke[] =>
  (s.log ?? []).filter((e) => e.p.startsWith('us')).map((e) => ({ t: ((s.clock?.start ?? 0) - base) / 1000 + e.t, who, type: e.type, x: e.x, y: e.y, ...(e.dir ? { dir: e.dir } : {}) }));

const merge = (a: PairedStroke[], b: PairedStroke[], shift: number) =>
  [...a, ...b.map((e) => ({ ...e, t: e.t + shift }))].sort((p, q) => p.t - q.t);

const isReply = (p: PairedStroke, q: PairedStroke) => p.who !== q.who && q.t - p.t >= REPLY_MIN && q.t - p.t <= REPLY_MAX;

export function pairSessions(a: SavedSession, b: SavedSession): PairResult | null {
  if (!a.clock || !b.clock || !a.log || !b.log) return null;
  const base = Math.min(a.clock.start, b.clock.start);
  const span = (s: SavedSession) => [(s.clock!.start - base) / 1000, (s.clock!.start - base) / 1000 + s.summary.duration];
  const [a0, a1] = span(a), [b0, b1] = span(b);
  const overlap = Math.min(a1, b1) - Math.max(a0, b0);
  if (overlap <= 0) return null;
  const sa = own(a, 'a', base), sb = own(b, 'b', base);
  // Two phones' clocks are rarely in step to the tenth of a second. The shift that makes the two
  // players take turns most often is taken as the true one (searched within two seconds either way).
  let clockShift = 0, most = -1;
  for (let k = -20; k <= 20; k++) {
    const m = merge(sa, sb, k / 10);
    let turns = 0;
    for (let i = 1; i < m.length; i++) if (isReply(m[i - 1], m[i])) turns++;
    if (turns > most || (turns === most && Math.abs(k) < Math.abs(clockShift * 10))) { most = turns; clockShift = k / 10; }
  }
  const lo = Math.max(a0, b0), hi = Math.min(a1, b1);
  const strokes = merge(sa, sb, clockShift).filter((e) => e.t >= lo - 1 && e.t <= hi + 1);

  const lengths: number[] = [];
  const rows = { a: new Map<string, { n: number; time: number; by: Map<string, number> }>(), b: new Map<string, { n: number; time: number; by: Map<string, number> }>() };
  let run = strokes.length ? 1 : 0;
  for (let i = 1; i < strokes.length; i++) {
    const p = strokes[i - 1], q = strokes[i];
    if (isReply(p, q)) {
      run++;
      const r = rows[q.who].get(p.type) ?? { n: 0, time: 0, by: new Map<string, number>() };
      r.n++; r.time += q.t - p.t; r.by.set(q.type, (r.by.get(q.type) ?? 0) + 1);
      rows[q.who].set(p.type, r);
    } else if (q.t - p.t > REPLY_MAX) {
      if (run >= 2) lengths.push(run);
      run = 1;
    }
  }
  if (run >= 2) lengths.push(run);
  const table = (m: (typeof rows)['a']): ReplyRow[] => [...m].map(([incoming, r]) => ({
    incoming, count: r.n, time: Math.round((r.time / r.n) * 100) / 100,
    replies: [...r.by].map(([type, count]) => ({ type, count })).sort((x, y) => y.count - x.count),
  })).sort((x, y) => y.count - x.count);
  return {
    overlap: Math.round(overlap), clockShift, strokes,
    rallies: { count: lengths.length, longest: Math.max(0, ...lengths), average: lengths.length ? Math.round((10 * lengths.reduce((s, n) => s + n, 0)) / lengths.length) / 10 : 0 },
    replies: { a: table(rows.a), b: table(rows.b) },
  };
}
