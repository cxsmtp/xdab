import { CFG } from '../config';
import { COURT_L, COURT_W, dist, NET_Y } from '../geometry';
import type { StrokeLogEntry } from '../saved';
import type { Feedback, Pt, RallySummary, SessionSetup, Side, SlotId, StrokeEvent, StrokeType, Team, TrackedPose } from '../types';
import type { Hit } from '../audio/hits';
import { arm, heightAboveShoulders, inRange, kneeAngles, PlayerAnalyzer, type Power, type RawStroke, type Sample } from './playerAnalyzer';
import { ALL_RULE_LABELS, evaluateStroke, MOVEMENT_RULES } from './rules';

export type PlayerKey = 'us1' | 'us2' | 'them1' | 'them2';

export interface FeedbackRecord extends Feedback {
  player: PlayerKey;
  t: number;
  rally: number;
}

export const HEAT_COLS = 13;
export const HEAT_ROWS = 14;
const CELL = 0.5;

export interface PlayerStats {
  distance: number;
  heat: number[];
  reactions: number[];
}

export interface TechniqueRow {
  rule: string;
  label: string;
  pass: number;
  total: number;
  fix: string;
  good: string;
}

export interface SessionSummary {
  duration: number;
  strokes: Record<Team, Partial<Record<StrokeType, number>>>;
  strokeTotal: Record<Team, number>;
  technique: Record<string, TechniqueRow[]>;
  players: Record<string, PlayerStats>;
  rallies: RallySummary[];
}

interface Pending {
  due: number;
  run: () => void;
}

const sideOf = (slot: SlotId): Side => (slot.startsWith('near') ? 'near' : 'far');
const SLOTS: SlotId[] = ['near1', 'near2', 'far1', 'far2'];

/**
 * Ties everything together for one practice session or match: feeds tracked
 * players into their analyzers, groups strokes into rallies, runs the movement
 * checks that depend on what the opponent did, and keeps the running stats.
 */
export class Session {
  usSide: Side = 'near';
  readonly strokes: StrokeEvent[] = [];
  readonly feedback: FeedbackRecord[] = [];
  readonly rallies: RallySummary[] = [];
  private analyzers = new Map<SlotId, PlayerAnalyzer>();
  private stats = new Map<PlayerKey, PlayerStats>();
  private pending: Pending[] = [];
  private rally: RallySummary | null = null;
  private lastStrokeT = 0;
  private lastT = 0;
  private startT: number | null = null;
  private nextId = 1;
  private strokeRally = new Map<number, number>();
  private keyAtStroke = new Map<number, PlayerKey>();
  /** When a hit was last heard; while hits keep coming they, not the swing, decide when a stroke happened. */
  private lastHeardT: number | null = null;
  /** Recent hit loudness per side of the court (the near side is closer to the mic, so louder). */
  private levels: Record<Side, number[]> = { near: [], far: [] };
  /** Hits heard that no tracked player could be matched to. */
  unmatchedHits = 0;
  /** Times of recent sounds, clear or faint. */
  private heard: number[] = [];

  onStroke: (s: StrokeEvent) => void = () => {};
  onMovement: (f: FeedbackRecord) => void = () => {};
  onRallyEnd: (r: RallySummary, cues: FeedbackRecord[]) => void = () => {};

  constructor(readonly setup: SessionSetup) {
    this.buildAnalyzers();
  }

  private buildAnalyzers() {
    this.analyzers.clear();
    for (const slot of SLOTS) {
      const idx = Number(slot.slice(-1)) - 1;
      const hand = (this.teamOf(slot) === 'us' ? this.setup.usHands : this.setup.themHands ?? [])[idx] ?? 'auto';
      this.analyzers.set(slot, new PlayerAnalyzer(sideOf(slot), hand));
    }
  }

  teamOf(slot: SlotId): Team {
    return sideOf(slot) === this.usSide ? 'us' : 'them';
  }

  keyOf(slot: SlotId): PlayerKey {
    return `${this.teamOf(slot)}${slot.slice(-1)}` as PlayerKey;
  }

  nameOf(key: PlayerKey): string {
    const idx = Number(key.slice(-1)) - 1;
    const names = key.startsWith('us') ? this.setup.usNames : this.setup.themNames;
    return names[idx] || (key.startsWith('us') ? `Player ${idx + 1}` : `Opponent ${idx + 1}`);
  }

  get rallyLive() {
    return this.rally !== null;
  }

  /** Teams change ends between games; the camera stays where it is. */
  swapEnds() {
    this.usSide = this.usSide === 'near' ? 'far' : 'near';
    this.buildAnalyzers();
    this.pending = [];
  }

  private statsFor(key: PlayerKey): PlayerStats {
    let s = this.stats.get(key);
    if (!s) this.stats.set(key, (s = { distance: 0, heat: new Array(HEAT_COLS * HEAT_ROWS).fill(0), reactions: [] }));
    return s;
  }

  onFrame(t: number, tracked: TrackedPose[]) {
    if (t < this.lastT - 1) {
      // The clock jumped backwards (a video was rewound): drop timing state.
      this.pending = [];
      this.rally = null;
    }
    this.lastT = t;
    this.startT ??= t;

    for (const p of tracked) {
      const an = this.analyzers.get(p.slot)!;
      const prev = an.lastSample;
      const raw = an.push(t, p, this.rallyLive);
      const cur = an.lastSample!;
      const st = this.statsFor(this.keyOf(p.slot));
      if (prev && an.samples.length > 1) {
        const d = dist(prev.court, cur.court);
        if (d / (cur.t - prev.t) < CFG.movement.maxSpeed) st.distance += d;
      }
      const own = this.toOwnHalf(an.side, cur.court);
      const cx = Math.min(HEAT_COLS - 1, Math.max(0, Math.floor(own.x / CELL)));
      const cy = Math.min(HEAT_ROWS - 1, Math.max(0, Math.floor((own.y - NET_Y) / CELL)));
      st.heat[cy * HEAT_COLS + cx]++;

      // A swing that was seen. With no hits being heard it stands on its own. While hits are being
      // heard, a swing that goes with a heard hit is left to that hit; one with no sound at all
      // still counts if it was clearly a full swing, because a noisy hall can drown a hit out.
      if (raw && this.possible(raw.t, this.teamOf(p.slot))) {
        const c = CFG.stroke;
        const heardIt = this.heard.some((ht) => Math.abs(ht - raw.t) <= c.sameAsHit);
        const lastOne = this.strokes[this.strokes.length - 1];
        const theirTurn = !lastOne || lastOne.team !== this.teamOf(p.slot) || raw.t - lastOne.t > CFG.rally.gap;
        if (!this.hearing || (!heardIt && theirTurn && raw.peakSpeed >= c.seenOnlyPeak)) this.accept(p.slot, raw, 'seen');
      }
    }

    if (this.pending.length) {
      const due = this.pending.filter((p) => t >= p.due);
      if (due.length) {
        this.pending = this.pending.filter((p) => t < p.due);
        due.forEach((p) => p.run());
      }
    }
    if (this.rally && t - this.lastStrokeT > CFG.rally.gap) this.endRally();
  }

  private accept(slot: SlotId, raw: RawStroke, source: 'heard' | 'seen', loud?: number) {
    const team = this.teamOf(slot);
    this.recordStroke({
      id: this.nextId++, slot, team, t: raw.t, type: raw.type, category: raw.category, side: raw.side,
      hand: raw.hand, peakSpeed: raw.peakSpeed, zone: raw.zone, court: raw.court, jump: raw.jump,
      source,
      ...(loud === undefined ? {} : { loud }),
      feedback: team === 'us' ? evaluateStroke(raw) : [],
    });
  }

  /** True while the microphone is hearing hits, so strokes are timed by sound. */
  get hearing() {
    return this.lastHeardT !== null && this.lastT - this.lastHeardT < CFG.audio.silentAfter;
  }

  /**
   * A shuttle hit was heard. Who hit it is decided a moment later, once the
   * follow-through has been seen: the player whose racket hand was moving
   * fastest at that instant, given that the two sides must take turns.
   */
  onHit(hit: Hit) {
    this.heard.push(hit.t);
    if (this.heard.length > 40) this.heard.shift();
    // Only a clear click shows the mic can hear play; faint ones may be anything.
    if (hit.contrast >= CFG.audio.minContrast) this.lastHeardT = Math.max(this.lastHeardT ?? hit.t, hit.t);
    this.pending.push({ due: hit.t + CFG.stroke.followThrough + 0.06, run: () => this.resolveHit(hit) });
  }

  private resolveHit(hit: Hit) {
    const c = CFG.audio;
    const faint = hit.contrast < c.minContrast;
    const swings = [...this.analyzers]
      .map(([slot, an]) => ({ slot, an, sw: an.swingNear(hit.t) }))
      .filter((x) => x.sw && x.sw.speed >= (faint ? c.weakSwing : c.minSwing))
      .sort((a, b) => b.sw!.speed - a.sw!.speed);
    const prev = this.strokes[this.strokes.length - 1];
    const recent = prev && hit.t - prev.t < 1.5 ? prev : null;
    let pick: (typeof swings)[number] | undefined = swings[0];
    if (recent && pick && this.teamOf(pick.slot) === recent.team) {
      // The sides take turns, so the same side again means either the wrong player was picked
      // or the hit in between was missed. Prefer a swing from the other side; accept the same
      // side only when its swing is far stronger and there was time for a missed hit in between.
      const other = swings.find((x) => this.teamOf(x.slot) !== recent.team);
      const roomForMissed = hit.t - recent.t >= CFG.audio.missedHitGap;
      const clearSwing = pick.sw!.speed >= CFG.stroke.speedOn && (!other || pick.sw!.speed >= CFG.audio.missedHitRatio * other.sw!.speed);
      if (!(roomForMissed && clearSwing)) pick = other;
    }
    if (recent && hit.t - recent.t < CFG.stroke.minBetweenHits) pick = undefined; // an echo of the same hit
    if (!pick) {
      if (faint) return; // a faint sound with no swing is just noise
      this.unmatchedHits++;
      // Play is clearly still going on even though nobody could be matched to this hit.
      if (this.rally) this.lastStrokeT = Math.max(this.lastStrokeT, hit.t);
      return;
    }
    const side = pick.an.side;
    const usual = this.levels[side];
    const median = usual.length >= 3 ? [...usual].sort((a, b) => a - b)[usual.length >> 1] : null;
    const loud = median === null ? undefined : hit.level - median;
    const power: Power | null = loud === undefined ? null : loud >= c.hardAbove ? 'hard' : loud <= c.softBelow ? 'soft' : 'normal';
    usual.push(hit.level);
    if (usual.length > 40) usual.shift();
    const raw = pick.an.strokeAt(hit.t, this.rallyLive, power);
    if (raw) this.accept(pick.slot, raw, 'heard', loud === undefined ? undefined : Math.round(loud));
  }

  /**
   * Physics check: the shuttle needs time to cross the net, so two hits cannot
   * come almost together, and one pair cannot hit twice in quick succession.
   * A swing that breaks this is a practice swing, a feint or a tracking glitch.
   */
  private possible(t: number, team: Team): boolean {
    const c = CFG.stroke;
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      const gap = Math.abs(t - s.t);
      if (gap >= c.minBetweenTeamHits) break;
      if (gap < c.minBetweenHits || s.team === team) return false;
    }
    return true;
  }

  private recordStroke(ev: StrokeEvent) {
    if (!this.rally) {
      this.rally = { index: this.rallies.length + 1, start: ev.t, end: ev.t, shots: 0, usShots: 0, themShots: 0 };
    }
    this.rally.shots++;
    this.rally[ev.team === 'us' ? 'usShots' : 'themShots']++;
    this.rally.end = ev.t;
    this.lastStrokeT = Math.max(this.lastT, ev.t);
    this.strokes.push(ev);
    this.strokeRally.set(ev.id, this.rally.index);
    const key = this.keyOf(ev.slot);
    this.keyAtStroke.set(ev.id, key);
    for (const f of ev.feedback) this.feedback.push({ ...f, player: key, t: ev.t, rally: this.rally.index });
    this.onStroke(ev);

    const m = CFG.movement;
    if (ev.team === 'them') {
      for (const [slot, an] of this.analyzers) {
        if (this.teamOf(slot) === 'us') this.pending.push({ due: ev.t + m.reactWindow, run: () => this.checkResponse(slot, an, ev.t) });
      }
    } else if (this.setup.format === 'singles') {
      const an = this.analyzers.get(ev.slot)!;
      this.pending.push({ due: ev.t + m.recoverWindow, run: () => this.checkRecovery(ev.slot, an, ev.t) });
    }
  }

  /** How did our player respond to the opponent's hit at t0? */
  private checkResponse(slot: SlotId, an: PlayerAnalyzer, t0: number) {
    const m = CFG.movement;
    const win = inRange(an.samples, t0 - m.splitWindow, t0 + m.reactWindow);
    const at = [...win].reverse().find((s) => s.t <= t0);
    if (!at || win.length < 5) return;

    const k = kneeAngles(at);
    const hand = an.handedness === 'auto' ? null : an.handedness;
    const wristH = hand
      ? heightAboveShoulders(at, arm(hand).wr)
      : Math.max(heightAboveShoulders(at, arm('R').wr), heightAboveShoulders(at, arm('L').wr));
    this.addMovement(slot, 'ready', (k.l + k.r) / 2 <= 165 && wristH >= -0.8, t0);

    const hop = inRange(win, t0 - m.splitWindow, t0 + m.splitWindow);
    if (hop.length >= 3 && dist(hop[0].court, hop[hop.length - 1].court) < 0.8) {
      const ys = hop.map((s) => s.hipYn);
      this.addMovement(slot, 'split', Math.max(...ys) - Math.min(...ys) >= m.splitAmplitude, t0);
    }

    const speed = (a: Sample, b: Sample) => dist(a.court, b.court) / (b.t - a.t);
    const i0 = win.indexOf(at);
    if (i0 > 0 && speed(win[i0 - 1], at) < m.reactSpeed) {
      for (let i = i0 + 2; i < win.length; i++) {
        if (speed(win[i - 1], win[i]) > m.reactSpeed && speed(win[i - 2], win[i - 1]) > m.reactSpeed) {
          const rt = win[i - 1].t - t0;
          if (rt > 0.08) this.statsFor(this.keyOf(slot)).reactions.push(rt);
          break;
        }
      }
    }
  }

  private checkRecovery(slot: SlotId, an: PlayerAnalyzer, t0: number) {
    const m = CFG.movement;
    const start = an.courtAt(t0);
    const later = inRange(an.samples, t0 + 0.2, t0 + m.recoverWindow);
    if (!start || later.length < 3) return;
    const base = this.fromOwnHalf(an.side, { x: COURT_W / 2, y: NET_Y + 3.3 });
    const d0 = dist(start, base);
    if (d0 <= m.recoverRadius) return;
    const d1 = Math.min(...later.map((s) => dist(s.court, base)));
    this.addMovement(slot, 'recovery', d1 <= m.recoverRadius || d0 - d1 >= m.recoverGain * d0, t0);
  }

  private addMovement(slot: SlotId, rule: keyof typeof MOVEMENT_RULES, ok: boolean, t: number) {
    const r = MOVEMENT_RULES[rule];
    const rec: FeedbackRecord = {
      rule, label: r.label, ok, msg: ok ? r.good : r.fix, player: this.keyOf(slot), t,
      rally: this.rally?.index ?? this.rallies.length,
    };
    this.feedback.push(rec);
    this.onMovement(rec);
  }

  private toOwnHalf(side: Side, p: Pt): Pt {
    return side === 'near' ? p : { x: COURT_W - p.x, y: COURT_L - p.y };
  }

  private fromOwnHalf(side: Side, p: Pt): Pt {
    return this.toOwnHalf(side, p);
  }

  private endRally() {
    const r = this.rally;
    if (!r) return;
    this.rally = null;
    this.rallies.push(r);
    this.onRallyEnd(r, this.feedback.filter((f) => f.rally === r.index));
  }

  /** Close the rally in progress now (a point was awarded, or the session ended). */
  finishRally(winner?: Team) {
    this.endRally();
    const last = this.rallies[this.rallies.length - 1];
    if (winner && last && !last.winner) last.winner = winner;
  }

  /** Every stroke as one compact row: what is stored instead of video. */
  strokeLog(): StrokeLogEntry[] {
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const t0 = this.startT ?? 0;
    return this.strokes.map((s) => {
      const bad = s.feedback.filter((f) => !f.ok).map((f) => f.rule);
      const ok = s.feedback.filter((f) => f.ok).map((f) => f.rule);
      return {
        t: r1(s.t - t0), p: this.keyAtStroke.get(s.id) ?? this.keyOf(s.slot), r: this.strokeRally.get(s.id) ?? 0,
        type: s.type, side: s.side === 'forehand' ? 'f' : 'b', zone: s.zone, v: r1(s.peakSpeed),
        x: r1(s.court.x), y: r1(s.court.y),
        hand: s.hand,
        ...(s.source ? { src: s.source === 'heard' ? 'h' as const : 's' as const } : {}),
        ...(s.loud === undefined ? {} : { db: s.loud }),
        ...(bad.length ? { bad } : {}), ...(ok.length ? { ok } : {}),
      };
    });
  }

  summary(): SessionSummary {
    const strokes: SessionSummary['strokes'] = { us: {}, them: {} };
    const strokeTotal = { us: 0, them: 0 };
    for (const s of this.strokes) {
      strokes[s.team][s.type] = (strokes[s.team][s.type] ?? 0) + 1;
      strokeTotal[s.team]++;
    }
    const technique: Record<string, TechniqueRow[]> = {};
    for (const f of this.feedback) {
      const rows = (technique[f.player] ??= []);
      let row = rows.find((r) => r.rule === f.rule);
      if (!row) rows.push((row = { rule: f.rule, label: ALL_RULE_LABELS[f.rule] ?? f.label, pass: 0, total: 0, fix: '', good: '' }));
      row.total++;
      if (f.ok) { row.pass++; row.good = f.msg; } else row.fix = f.msg;
    }
    return {
      duration: this.startT === null ? 0 : this.lastT - this.startT,
      strokes, strokeTotal, technique,
      players: Object.fromEntries(this.stats),
      rallies: this.rallies,
    };
  }
}

/** The single most useful cue from a set of feedback: the most repeated fault. */
export function topCue(records: Feedback[]): Feedback | null {
  const fails = new Map<string, { n: number; f: Feedback }>();
  for (const f of records) {
    if (f.ok) continue;
    const e = fails.get(f.rule) ?? { n: 0, f };
    e.n++;
    fails.set(f.rule, e);
  }
  let best: { n: number; f: Feedback } | null = null;
  for (const e of fails.values()) if (!best || e.n > best.n) best = e;
  return best?.f ?? null;
}
