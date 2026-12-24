import { NET_Y } from '../geometry';

/**
 * Where a shot went, judged from the other side's reaction when the shuttle itself was not followed:
 * the place the opponent hit the reply from, or failing that, where they moved to in the moment after
 * the hit. A player goes to the shuttle, so this holds even when the shuttle is lost in the picture.
 */
export interface Reaction {
  /** Where the receiver took (or went for) the shuttle, court metres. */
  to: { x: number; y: number };
  /** How far the receiver moved to get there, metres. */
  moved: number;
  /** reply = the receiver's own stroke was seen there; move = only their movement was. */
  how: 'reply' | 'move';
}

export interface ReactionStroke { t: number; x: number; y: number }

/** Longest wait for the reply to a shot, seconds. */
const REPLY_WITHIN = 3;
/** The receiver's movement is read from this long after the hit… */
const MOVE_FROM = 0.3;
/** …until this long after it. */
const MOVE_TO = 1.8;

/**
 * `strokes` in time order with the hitter's court position; `moves` is the session's movement log
 * (slot → t, x, y repeated). Times in both count from the same moment.
 */
export function reactions(strokes: ReactionStroke[], moves: Record<string, number[]>): (Reaction | null)[] {
  const bySide: Record<'near' | 'far', number[][]> = { near: [], far: [] };
  for (const [slot, m] of Object.entries(moves)) if (slot.startsWith('near') || slot.startsWith('far')) bySide[slot.startsWith('near') ? 'near' : 'far'].push(m);
  return strokes.map((s, i) => {
    const near = s.y > NET_Y;
    // 1. The reply: the next stroke, from the other side of the net, soon enough.
    const next = strokes[i + 1];
    const reply = next && next.y > NET_Y !== near && next.t - s.t >= 0.25 && next.t - s.t <= REPLY_WITHIN ? next : null;
    // 2. The receiver's movement: whoever on the other side went furthest right after the hit.
    let best: Reaction | null = null;
    let start: { x: number; y: number } | null = null;
    for (const m of bySide[near ? 'far' : 'near']) {
      let at: { x: number; y: number; gap: number } | null = null;
      for (let k = 0; k + 2 < m.length; k += 3) {
        const gap = Math.abs(m[k] - s.t);
        if (gap <= 1 && m[k] <= s.t + 0.15 && (!at || gap < at.gap)) at = { x: m[k + 1], y: m[k + 2], gap };
        if (m[k] > s.t + MOVE_TO) break;
      }
      if (!at) continue;
      // With two on that side, whoever was nearer the reply is the one who took it.
      if (!start || (reply && Math.hypot(at.x - reply.x, at.y - reply.y) < Math.hypot(start.x - reply.x, start.y - reply.y))) start = at;
      for (let k = 0; k + 2 < m.length; k += 3) {
        const dt = m[k] - s.t;
        if (dt < MOVE_FROM) continue;
        if (dt > MOVE_TO) break;
        const moved = Math.hypot(m[k + 1] - at.x, m[k + 2] - at.y);
        if (!best || moved > best.moved) best = { to: { x: m[k + 1], y: m[k + 2] }, moved, how: 'move' };
      }
    }
    // A feeder sending the next shuttle is no reply: someone who answers a shot has had to go to it, however little.
    if (reply && (!start || Math.hypot(reply.x - start.x, reply.y - start.y) >= 0.5)) return { to: { x: reply.x, y: reply.y }, moved: start ? Math.hypot(reply.x - start.x, reply.y - start.y) : 0, how: 'reply' };
    return best;
  });
}

/** Straight or cross from where the shot was hit and where it was taken: undefined when in between. */
export const reactionDir = (fromX: number, toX: number): 'straight' | 'cross' | undefined => {
  const dx = Math.abs(toX - fromX);
  return dx <= 1.2 ? 'straight' : dx >= 2.2 ? 'cross' : undefined;
};

/** Third of the receiver's half the shot reached, counted from the net: 0 front, 1 mid, 2 rear. */
export const reactionDepth = (toY: number) => Math.min(2, Math.max(0, Math.floor((Math.abs(toY - NET_Y) / NET_Y) * 3)));
