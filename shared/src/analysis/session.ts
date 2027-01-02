import { reactionDepth, reactionDir, reactions } from './reaction';
import { CFG } from '../config';
import { applyH, COURT_L, COURT_W, dist, NET_Y, type Homography } from '../geometry';
import { findReaches, summariseFootwork, type FootworkSummary, type Reach, type TrackPoint } from './footwork';
import type { StrokeLogEntry } from '../saved';
import type { Feedback, Pt, RallySummary, SessionSetup, Side, SlotId, StrokeEvent, StrokeType, Team, TrackedPose } from '../types';
import type { Hit } from '../audio/hits';
import type { Flight } from '../vision/shuttle';
import { arm, heightAboveShoulders, inRange, kneeAngles, PlayerAnalyzer, type Power, type RawStroke, type Sample } from './playerAnalyzer';
import { ALL_RULE_LABELS, detailLevel, evaluateStroke, MOVEMENT_RULES } from './rules';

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
  /** The hand the racket was seen in, when that was clear from the swings. */
  handSeen?: 'R' | 'L';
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
  /** For strokes whose shuttle was followed far enough: how many went straight and how many cross-court. */
  directions?: Partial<Record<Team, Partial<Record<StrokeType, { straight: number; cross: number }>>>>;
  technique: Record<string, TechniqueRow[]>;
  players: Record<string, PlayerStats>;
  rallies: RallySummary[];
  /**
   * What kind of practice it looked like: shuttles fed to one side (the other side hardly ever
   * hits with a racket), one stroke repeated, or rallies. `focus` is the repeated stroke.
   */
  drill?: { kind: 'feeding' | 'single-stroke' | 'rally'; focus?: StrokeType };
  /** Moments (session seconds) the opponent's reply was heard though their swing was not seen. */
  repliesHeard?: number[];
  /** Every swing of ours: [time, hand speed m/s, seconds to the nearest heard hit or null, shuttle seen leaving 1/0]. */
  swings?: [number, number, number | null, number][];
  /** Whether a shuttle was being hit at all, judged from how often our swings had a hit sound with them. */
  /** Swings between rallies that were not counted because nobody was in position. */
  idleSwings?: number;
  /** How many of our strokes could be judged in detail (arm and shoulders), only roughly (legs and body), or not at all. */
  detail?: { fine: number; coarse: number; none: number };
  play?: { verdict: 'shuttle' | 'none' | 'unsure'; swings: number; withHit: number; chance: number; auto: 'shuttle' | 'none' | 'unsure' };
  /** Trips away from base and back, per player of ours (see footwork.ts). */
  footwork?: Record<string, FootworkSummary & { list: Reach[] }>;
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
  /** Off during footwork-only practice and breaks. */
  countStrokes = true;
  /** Set when the person recording said what is going on (a rally, feeding...): then nothing is second-guessed. */
  playTagged = false;
  /** Swings between rallies that were not counted because nobody was in position. */
  idleSwings = 0;
  /** Which side looked to be serving the rally in progress (or the last one). */
  serveBy: Team | null = null;
  private startCand: { t: number; team: Team } | null = null;
  /** Set when the whole session so far was tagged as footwork with no shuttle. */
  footworkTagged = false;
  private heardTotal = 0;
  private tracks: Record<string, TrackPoint[]> = {};
  /** Every swing of ours: [time, hand speed m/s, seconds to the nearest heard hit or null, shuttle seen leaving 1/0]. */
  readonly swingLog: [number, number, number | null, number][] = [];
  /** When the opponent's reply was heard without their swing being seen (session seconds). */
  readonly replies: number[] = [];
  private replyFor = -1;
  /** Shuttle flights followed so far. */
  /** Each player's place on the court over time: t (s from start), x, y (m), repeated. */
  readonly moveLog: Record<string, number[]> = {};
  /** The clock reading at the session's first frame (same clock as the frame times), or null before it. */
  get firstT() { return this.startT; }
  /** Seconds since the session's first frame. */
  get elapsed() { return this.startT === null ? 0 : Math.round((this.lastT - this.startT) * 100) / 100; }
  flightsSeen = 0;
  /** Movements that looked like flights but never left the player's reach (arm, racket, shuttle bounced on the strings). */
  flightsWithin = 0;
  private elsewhere = new Set<number>();
  /** Paths of the flights that counted: x, y, x, y… as shares of the picture. */
  readonly flightPaths: number[][] = [];
  /** Flights that did not start at one of the players (another court, something else moving). */
  flightsElsewhere = 0;
  /** Every finished flight, compact, for the saved session (at most 400). */
  readonly flightLog: number[][] = [];
  private flights: { id: number; hitT: number; team: Team; side: 'near' | 'far'; torso: number; stroke?: StrokeEvent; taken?: boolean; centre?: Pt; out?: boolean }[] = [];
  /** Where each side's player was last seen in the picture (0..1), and their torso height there. */
  private sideSeen: { near?: { x: number; y: number; torso: number }; far?: { x: number; y: number; torso: number } } = {};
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
    if (this.setup.coachView) return names[idx] || (key.startsWith('us') ? `Position ${idx + 1}` : `Other side ${idx + 1}`);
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
      // Where each player stood, a few times a second, for looking at movement before and between strokes.
      const mv = (this.moveLog[p.slot] ??= []);
      if (mv.length < 60000 && (mv.length === 0 || t - this.startT - mv[mv.length - 3] >= 0.25) && Number.isFinite(p.court.x)) {
        mv.push(Math.round((t - this.startT) * 100) / 100, Math.round(p.court.x * 100) / 100, Math.round(p.court.y * 100) / 100);
      }
      const im = p.image;
      if (im[23] && im[24] && im[11] && im[12]) {
        const hy = (im[23].y + im[24].y) / 2, sy = (im[11].y + im[12].y) / 2;
        this.sideSeen[an.side] = { x: (im[23].x + im[24].x + im[11].x + im[12].x) / 4, y: (hy + sy) / 2, torso: Math.max(0.01, Math.abs(hy - sy)) };
      }
      const prev = an.lastSample;
      const raw = an.push(t, p, this.rallyLive);
      const cur = an.lastSample!;
      const st = this.statsFor(this.keyOf(p.slot));
      if (this.teamOf(p.slot) === 'us' && Number.isFinite(cur.court.x)) {
        const tr = (this.tracks[this.keyOf(p.slot)] ??= []);
        if (tr.length < 30000 && (!tr.length || cur.t - tr[tr.length - 1].t >= 0.08)) {
          const own0 = this.toOwnHalf(an.side, cur.court);
          const k = kneeAngles(cur);
          tr.push({ t: cur.t - (this.startT ?? cur.t), x: own0.x, y: own0.y - NET_Y, knee: Math.min(k.l, k.r) || 0 });
        }
      }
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
      if (raw && this.teamOf(p.slot) === 'us') {
        // What else agreed with this swing: a hit heard at the same moment, a shuttle seen leaving.
        const sw = raw;
        this.pending.push({ due: sw.t + 0.6, run: () => {
          const dts = this.heard.map((ht) => ht - sw.t).sort((a, b) => Math.abs(a) - Math.abs(b));
          const flew = this.flights.some((f) => f.out && f.team === 'us' && Math.abs(f.hitT - sw.t) <= 0.4);
          this.swingLog.push([Math.round(sw.t * 100) / 100, Math.round(sw.peakSpeed * 10) / 10, dts.length && Math.abs(dts[0]) <= 1 ? Math.round(dts[0] * 100) / 100 : null, flew ? 1 : 0]);
          if (this.swingLog.length > 3000) this.swingLog.shift();
        } });
      }
      if (raw && this.possible(raw.t, this.teamOf(p.slot))) {
        const c = CFG.stroke;
        const heardIt = this.heard.some((ht) => Math.abs(ht - raw.t) <= c.sameAsHit);
        const lastOne = this.strokes[this.strokes.length - 1];
        const theirTurn = !lastOne || lastOne.team !== this.teamOf(p.slot) || raw.t - lastOne.t > CFG.rally.gap;
        if (!this.hearing || (!heardIt && theirTurn && (raw.peakSpeed >= c.seenOnlyPeak || raw.raised))) this.accept(p.slot, raw, 'seen');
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

  private accept(slot: SlotId, raw: RawStroke, source: 'heard' | 'seen' | 'shuttle', loud?: number): StrokeEvent | null {
    // Footwork practice: arms swing and other courts' hits are heard, but no shuttle is being played here.
    if (!this.countStrokes) return null;
    const team = this.teamOf(slot);
    if (!this.rally && CFG.rally.startSet) {
      // Between rallies. Play starts from players in position; anything else is somebody fetching a
      // shuttle, stretching or talking. The one exception is a clear exchange: a swing from each side.
      const c0 = this.startCand;
      const exchange = !!c0 && c0.team !== team && raw.t > c0.t && raw.t - c0.t <= CFG.rally.exchange;
      if (!raw.set && !exchange) {
        this.startCand = { t: raw.t, team };
        this.idleSwings++;
        return null;
      }
      this.startCand = null;
      // By the rules the side that won the last rally serves this one. A serve-like first stroke means
      // that side is serving; anything else is taken as the return of the other side's serve.
      this.serveBy = raw.type.startsWith('serve') ? team : team === 'us' ? 'them' : 'us';
    }
    const ev: StrokeEvent = {
      id: this.nextId++, slot, team, t: raw.t, type: raw.type, category: raw.category, side: raw.side,
      hand: raw.hand, peakSpeed: raw.peakSpeed, zone: raw.zone, court: raw.court, jump: raw.jump,
      source,
      ...(loud === undefined ? {} : { loud }),
      feedback: team === 'us' ? evaluateStroke(raw) : [],
      ...(team === 'us' ? { detail: detailLevel(raw) } : {}),
    };
    this.recordStroke(ev);
    return ev;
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
    this.heardTotal++;
    this.heard.push(hit.t);
    if (this.heard.length > 40) this.heard.shift();
    // Heard hits are kept for the record; they no longer decide what counts as a stroke.
    if (!CFG.audio.decide) return;
    // Only a clear click shows the mic can hear play; faint ones may be anything.
    if (hit.contrast >= CFG.audio.minContrast) this.lastHeardT = Math.max(this.lastHeardT ?? hit.t, hit.t);
    this.pending.push({ due: hit.t + CFG.stroke.followThrough + 0.16, run: () => this.resolveHit(hit) });
  }

  private resolveHit(hit: Hit) {
    const c = CFG.audio;
    const faint = hit.contrast < c.minContrast;
    // A shuttle seen leaving at this moment says which side hit it, whatever the swings look like.
    // It must really have left the player: an arm or racket moving near them is not a shuttle.
    const seen = this.flights.find((f) => f.out && Math.abs(f.hitT - hit.t) <= 0.3);
    const swings = [...this.analyzers]
      .map(([slot, an]) => ({ slot, an, sw: an.swingNear(hit.t) }))
      .filter((x) => x.sw && (seen ? this.teamOf(x.slot) === seen.team : x.sw.speed >= (faint ? c.weakSwing : c.minSwing)))
      .sort((a, b) => b.sw!.speed - a.sw!.speed);
    const prev = this.strokes[this.strokes.length - 1];
    const recent = prev && hit.t - prev.t < 1.5 ? prev : null;
    let pick: (typeof swings)[number] | undefined = swings[0];
    if (!seen && recent && pick && this.teamOf(pick.slot) === recent.team) {
      // The sides take turns, so the same side again means either the wrong player was picked
      // or the hit in between was missed. Prefer a swing from the other side; accept the same
      // side only when its swing is far stronger and there was time for a missed hit in between.
      const other = swings.find((x) => this.teamOf(x.slot) !== recent.team);
      const roomForMissed = hit.t - recent.t >= CFG.audio.missedHitGap;
      const clearSwing = pick.sw!.speed >= CFG.stroke.speedOn && (!other || pick.sw!.speed >= CFG.audio.missedHitRatio * other.sw!.speed);
      // When shuttles are being fed (by hand or from a pile) one side hits again and again, about
      // a second or more apart, and nobody on the other side swings.
      const fed = hit.t - recent.t >= CFG.audio.feedGap && (this.fedSide() === recent.team || (!other && pick.sw!.speed >= CFG.audio.weakSwing));
      if (!(fed || (roomForMissed && clearSwing))) pick = other;
    }
    if (recent && hit.t - recent.t < CFG.stroke.minBetweenHits) pick = undefined; // an echo of the same hit
    if (!pick) {
      if (faint) return; // a faint sound with no swing is just noise
      this.unmatchedHits++;
      // Play is clearly still going on even though nobody could be matched to this hit.
      if (this.rally) this.lastStrokeT = Math.max(this.lastStrokeT, hit.t);
      this.replyHeard(hit.t);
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
    if (raw) {
      const ev = this.accept(pick.slot, raw, 'heard', loud === undefined ? undefined : Math.round(loud));
      if (seen && ev) { ev.shuttle = true; seen.stroke = ev; }
    }
  }

  /**
   * A clear hit that nobody's swing explains, a moment after our own stroke in a live rally, is the
   * opponent's reply: they are read too rarely for their swing to show, but the sides take turns.
   * The kind of stroke stays unknown, but the moment is exact, and that is what our player's
   * reaction and split step are timed against. Only the first such hit after each of our strokes counts.
   */
  private replyHeard(t: number) {
    const c = CFG.audio;
    const last = this.strokes[this.strokes.length - 1];
    if (!this.rally || !last || last.team !== 'us') return;
    const gap = t - last.t;
    if (gap < c.replyAfter || gap > c.replyWithin || this.replyFor === last.id) return;
    this.replyFor = last.id;
    this.replies.push(Math.round(t * 100) / 100);
    this.rally.shots++;
    this.rally.themShots++;
    this.rally.end = t;
    for (const [slot, an] of this.analyzers) {
      if (this.teamOf(slot) === 'us') this.pending.push({ due: t + CFG.movement.reactWindow, run: () => this.checkResponse(slot, an, t) });
    }
  }

  /**
   * The shuttle was seen flying (see vision/shuttle.ts). Called once when a flight becomes
   * certain and again when it ends. Which way it left says which side hit it, and when; that
   * confirms a stroke already found, or finds one that made no sound and showed no clear swing,
   * as soft drops and net shots often do. How it flew then refines the kind of stroke.
   * Positions are in pixels of a frame `width` by `height`.
   */
  /** Returns true when the flight belongs to the rally being coached (it started at one of the players). */
  onFlight(f: Flight, width: number, height: number): boolean {
    const c = CFG.shuttle;
    if (f.ended && this.flightLog.length < 400 && this.startT !== null) {
      const p = f.points[0], q = f.points[f.points.length - 1];
      const r = (v: number) => Math.round(v * 1000) / 1000;
      this.flightLog.push([Math.round((p.t - this.startT) * 100) / 100, f.points.length, r(p.x / width), r(p.y / height), r(q.x / width), r(q.y / height)]);
    }
    if (this.elsewhere.has(f.id)) return false;
    let rec = this.flights.find((x) => x.id === f.id);
    if (!rec) {
      const p0 = f.points[0];
      const start = { x: p0.x / height, y: p0.y / height };
      const v = { x: f.vx / height, y: f.vy / height };
      const near = this.sideSeen.near, far = this.sideSeen.far;
      // Towards the far players means the near side hit it. With only one side in view, up the picture is away.
      // Something moving along the floor in front of the camera (a rolling shuttle, a shadow, feet) is not a shot:
      // a real flight is, at some point, above the near player's waist as the camera sees it.
      const skip = () => { this.flightsElsewhere++; this.elsewhere.add(f.id); return false; };
      if (near && Math.min(...f.points.map((p) => p.y / height)) > near.y + c.floorBelow * near.torso) return skip();
      // Towards the far players means the near side hit it. With only one side in view, up the picture is away.
      let away = near && far ? v.x * (far.x * width / height - near.x * width / height) + v.y * (far.y - near.y) > 0 : v.y < 0;
      // Only the court being coached counts. A shuttle on the next court, a light or a passer-by
      // does not start at one of our players: such a flight is counted apart and otherwise ignored.
      const sp = Math.hypot(v.x, v.y) || 1e-6;
      /** How far the flight, followed back `backT` seconds along its line, passes from a player (in that player's reach). */
      const miss = (pl: { x: number; y: number; torso: number }, backT: number) => {
        const hx = pl.x * width / height - start.x, hy = pl.y - start.y;
        const along = Math.max(-backT * sp, Math.min(0, (hx * v.x + hy * v.y) / sp));
        return Math.hypot(hx - (along * v.x) / sp, hy - (along * v.y) / sp) / (c.startReach * pl.torso + c.startSlack);
      };
      const first = away ? near : far, other = away ? far : near;
      if (first && miss(first, c.startBack) > 1) {
        // Players can stand almost level in the picture, which makes the direction a poor guide:
        // a flight that begins right at the other player was hit by that player.
        if (other && miss(other, 0) <= 1) away = !away;
        else return skip();
      }
      const hitter = away ? near : far;
      const side: 'near' | 'far' = away ? 'near' : 'far';
      const team = [...this.analyzers].find(([, an]) => an.side === side);
      if (!team) return false;
      const speed = Math.hypot(v.x, v.y);
      const back = hitter ? Math.hypot(start.x - hitter.x * width / height, start.y - hitter.y) / Math.max(speed, 1e-3) : 0.1;
      rec = { id: f.id, hitT: p0.t - Math.min(c.maxBackdate, back), team: this.teamOf(team[0]), side, torso: hitter?.torso ?? 0.1, ...(hitter ? { centre: { x: hitter.x * width / height, y: hitter.y } } : {}) };
      this.flights.push(rec);
      if (this.flights.length > 30) this.flights.shift();
      if (this.beyondReach(rec, f.points.map((p) => ({ x: p.x / height, y: p.y / height })))) rec.out = true;
      const hitT = rec.hitT;
      const match = [...this.strokes].reverse().find((s) => Math.abs(s.t - hitT) <= c.sameAsStroke);
      if (match && match.team === rec.team) { match.shuttle = true; rec.stroke = match; }
      else if (match) rec.taken = true;
    }
    // An arm, a racket or a shuttle bounced on the strings moves too, but never gets away from the player.
    // A flight is one only if it leaves the reach of whoever hit it.
    if (f.ended) {
      if (!this.beyondReach(rec, f.points.map((p) => ({ x: p.x / height, y: p.y / height })))) { this.flightsWithin++; return false; }
      rec.out = true;
      this.flightsSeen++;
    }
    // A stroke nobody heard and no swing showed is counted on the shuttle alone only once the flight is
    // over and was a real one: followed for a while and across some distance. A few sightings in a row
    // near a moving player are not enough.
    if (f.ended && !rec.stroke && !rec.taken) {
      const p0 = f.points[0], pn = f.points[f.points.length - 1];
      const travel = Math.hypot(pn.x - p0.x, pn.y - p0.y) / height / rec.torso;
      const hitT = rec.hitT;
      const later = this.strokes.find((s) => Math.abs(s.t - hitT) <= c.sameAsStroke);
      if (later) { if (later.team === rec.team) { later.shuttle = true; rec.stroke = later; } }
      else if (pn.t - p0.t >= c.aloneMinDur && travel >= c.aloneMinTravel && this.possible(hitT, rec.team)) {
        const pick = [...this.analyzers]
          .filter(([slot]) => this.teamOf(slot) === rec!.team)
          .map(([slot, an]) => ({ slot, an, sw: an.swingNear(hitT) }))
          .filter((x) => x.sw)
          .sort((a, b) => b.sw!.speed - a.sw!.speed)[0];
        const raw = pick?.an.strokeAt(hitT, this.rallyLive, null);
        if (pick && raw) {
          const ev = this.accept(pick.slot, raw, 'shuttle');
          if (ev) { ev.shuttle = true; rec.stroke = ev; }
        }
      }
    }
    if (f.ended) {
      if (rec.stroke) { this.refineFromFlight(rec.stroke, f, height, rec.torso); this.directionFromFlight(rec.stroke, f, width); }
      // The path, thinned to a dozen points, for the picture of the session.
      if (this.flightPaths.length < 300) {
        const step = Math.max(1, Math.ceil(f.points.length / 12));
        const pts = f.points.filter((_, i) => i % step === 0 || i === f.points.length - 1);
        this.flightPaths.push(pts.flatMap((p) => [Math.round((p.x / width) * 1000) / 1000, Math.round((p.y / height) * 1000) / 1000]));
      }
    }
    return true;
  }

  private beyondReach(rec: { torso: number; centre?: Pt }, pts: Pt[]) {
    const hc = rec.centre;
    return !hc || pts.some((p) => Math.hypot(p.x - hc.x, p.y - hc.y) >= CFG.shuttle.leaveReach * rec.torso);
  }

  /** For the live red dot: is this sighting of flight `id` a shuttle in play (ours, and already clear of the hitter)? x, y are shares of the picture. */
  dotCounts(id: number, x: number, y: number, aspect: number) {
    const rec = this.flights.find((r) => r.id === id);
    if (rec && !rec.out && this.beyondReach(rec, [{ x: x * aspect, y }])) rec.out = true;
    return !!rec?.out;
  }

  /** How the shuttle flew says more about the stroke than the arm does: high and long, fast and flat, or slow and short. */
  /** Court-to-picture mapping, set by the screen that knows the court corners; needed to tell straight from cross. */
  toImage: Homography | null = null;

  /**
   * Straight or cross-court. The shuttle's height moves it up and down the picture but not sideways, so where
   * it was last seen left-to-right says where across the court it was. How far away it was is not known, so
   * the sideways travel is worked out twice, as if it were at the net and as if at the far baseline; the shot
   * is named only when both agree.
   */
  private directionFromFlight(ev: StrokeEvent, f: Flight, width: number) {
    const c = CFG.shuttle, H = this.toImage;
    const last = f.points[f.points.length - 1];
    if (!H || ev.type.startsWith('serve') || last.t - f.points[0].t < c.dirMinDur) return;
    // Left and right in the picture only mean left and right on the court when the camera looks down
    // the court from behind a baseline. From the side or a corner, a shuttle in the air cannot be placed.
    const n0 = applyH(H, { x: 0, y: NET_Y }), n1 = applyH(H, { x: COURT_W, y: NET_Y });
    if (Math.abs(n1.y - n0.y) > 0.3 * Math.abs(n1.x - n0.x)) return;
    const xi = last.x / width;
    const across = (depth: number) => {
      const a = applyH(H, { x: 0, y: depth }).x, b = applyH(H, { x: COURT_W, y: depth }).x;
      return Math.abs(b - a) < 1e-6 ? NaN : (COURT_W * (xi - a)) / (b - a);
    };
    const end = ev.court.y > NET_Y ? 0 : COURT_L;
    const d1 = across(NET_Y) - ev.court.x, d2 = across(end) - ev.court.x;
    if (!Number.isFinite(d1) || !Number.isFinite(d2)) return;
    if (Math.abs(d1) <= c.straightWithin && Math.abs(d2) <= c.straightWithin) ev.dir = 'straight';
    else if (Math.sign(d1) === Math.sign(d2) && Math.min(Math.abs(d1), Math.abs(d2)) >= c.crossBeyond) ev.dir = 'cross';
    if (ev.dir) ev.toX = Math.round(Math.min(COURT_W, Math.max(0, ev.court.x + (d1 + d2) / 2)) * 10) / 10;
  }

  private refineFromFlight(ev: StrokeEvent, f: Flight, height: number, torso: number) {
    const c = CFG.shuttle;
    const p0 = f.points[0], pn = f.points[f.points.length - 1];
    const top = Math.min(...f.points.map((p) => p.y));
    const rise = (p0.y - top) / height / torso;
    const speed = Math.hypot(f.vx, f.vy) / height / torso;
    ev.flight = { speed: Math.round(speed * 10) / 10, rise: Math.round(rise * 10) / 10, dur: Math.round((pn.t - p0.t) * 100) / 100 };
    if (ev.type.startsWith('serve')) return;
    const high = rise >= c.highRise, fast = speed >= c.fastSpeed, slow = speed <= c.slowSpeed;
    let type: StrokeType = ev.type;
    // A half smash is hit like a drop but comes down quicker: steep, and neither slow nor at full pace.
    const down = pn.y - p0.y > 0.3 * torso * height;
    if (ev.category === 'overhead') type = high ? 'clear' : fast ? 'smash' : slow ? 'drop' : down ? 'half-smash' : ev.type;
    else if (ev.category === 'under') type = high ? 'lift' : slow || ev.zone === 'front' ? 'net-shot' : ev.type;
    else type = high ? 'lift' : fast ? 'drive' : slow ? (ev.zone === 'front' ? 'net-shot' : 'block') : ev.type;
    ev.type = type;
  }

  /**
   * Physics check: the shuttle needs time to cross the net, so two hits cannot
   * come almost together, and one pair cannot hit twice in quick succession.
   * A swing that breaks this is a practice swing, a feint or a tracking glitch.
   */
  /**
   * Was a shuttle being hit at all? In a hall, other courts' hits are heard all the time, so a swing
   * with a hit sound proves little by itself. But when our player really hits, nearly every swing has
   * a sound with it; in shadow or resistance-band work a swing meets a sound only as often as chance
   * allows. So: compare how many swings had a hit (or a shuttle seen leaving) with how many chance
   * alone would give at this hall's rate of hits. What was chosen at set-up or tagged always decides.
   */
  private playVerdict(): NonNullable<SessionSummary['play']> {
    const c = CFG.play;
    const dur = this.startT === null ? 0 : this.lastT - this.startT;
    const n = this.swingLog.length;
    const k = this.swingLog.filter((w) => w[3] === 1 || (w[2] !== null && Math.abs(w[2]) <= c.together)).length;
    const chance = dur > 0 ? 1 - Math.exp((-this.heardTotal / dur) * 2 * c.together) : 0;
    const z = n ? (k - n * chance) / Math.sqrt(Math.max(1e-6, n * chance * (1 - chance))) : 0;
    // What the numbers alone would say. Measured on real clips it separated band work from play when
    // read frame by frame, but not on the phone's own path, so for now it is only recorded with the
    // session (to learn from tagged sessions) and decides nothing.
    const auto = this.heardTotal < 5 || n < c.minSwings ? 'unsure' : z >= c.playZ ? 'shuttle' : z <= c.noneZ ? 'none' : 'unsure';
    const base = { swings: n, withHit: k, chance: Math.round(chance * 100) / 100, auto } as const;
    if (this.setup.footwork || this.footworkTagged) return { verdict: 'none', ...base };
    if (this.playTagged) return { verdict: 'shuttle', ...base };
    return { verdict: 'unsure', ...base };
  }

  /** The side that has hit the last few strokes in a row, if any: shuttles are being fed to it. */
  private fedSide(): Team | null {
    const last = this.strokes.slice(-3);
    return last.length === 3 && last.every((s) => s.team === last[0].team) ? last[0].team : null;
  }

  private drill(strokeTotal: Record<Team, number>, strokes: SessionSummary['strokes']): SessionSummary['drill'] {
    const all = strokeTotal.us + strokeTotal.them;
    if (all < 6) return undefined;
    const top = (Object.entries(strokes.us) as [StrokeType, number][]).sort((a, b) => b[1] - a[1])[0];
    const focus = top && top[1] >= 0.7 * strokeTotal.us && strokeTotal.us >= 5 ? top[0] : undefined;
    if (Math.max(strokeTotal.us, strokeTotal.them) >= 0.85 * all) return { kind: 'feeding', ...(focus ? { focus } : {}) };
    return focus ? { kind: 'single-stroke', focus } : { kind: 'rally' };
  }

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
    } else if (this.setup.format === 'singles' && CFG.movement.coverCheck) {
      const an = this.analyzers.get(ev.slot)!;
      this.pending.push({ due: ev.t + m.recoverWindow, run: () => this.checkRecovery(ev.slot, an, ev.t, ev) });
    }
  }

  /** How did our player respond to the opponent's hit at t0? */
  private checkResponse(slot: SlotId, an: PlayerAnalyzer, t0: number) {
    const m = CFG.movement;
    const win = inRange(an.samples, t0 - m.splitWindow, t0 + m.reactWindow);
    const at = [...win].reverse().find((s) => s.t <= t0);
    if (!at || win.length < 5) return;
    // Too small in the picture to say what the knees and racket were doing.
    if (at.torsoImg < CFG.detail.coarseTorso) return;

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

  private checkRecovery(slot: SlotId, an: PlayerAnalyzer, t0: number, ev?: StrokeEvent) {
    const m = CFG.movement;
    const start = an.courtAt(t0);
    const later = inRange(an.samples, t0 + 0.2, t0 + m.recoverWindow);
    if (!start || later.length < 3) return;
    // There is no one base. Where to stand depends on what was played: nearer the net after a net
    // shot or drop, deeper after a clear or lift, and a little to the side the shuttle went to, since
    // the straight reply comes back quickest. Only standing still where the shot was hit is a fault.
    const depth = !ev ? 3.3 : ['net-shot', 'drop', 'net-kill', 'block'].includes(ev.type) ? 2.7 : ['clear', 'lift', 'serve-high'].includes(ev.type) ? 3.8 : 3.3;
    const base = this.fromOwnHalf(an.side, { x: COURT_W / 2, y: NET_Y + depth });
    const toX = ev?.toX ?? ev?.to?.x;
    if (toX !== undefined) base.x += Math.max(-m.coverShiftMax, Math.min(m.coverShiftMax, (toX - COURT_W / 2) * m.coverShift));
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
    this.judgeByReaction();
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
        ...(s.source ? { src: s.source === 'heard' ? 'h' as const : s.source === 'shuttle' ? 'f' as const : 's' as const } : {}),
        ...(s.shuttle ? { sh: 1 as const } : {}),
        ...(s.dir ? { dir: s.dir === 'cross' ? 'c' as const : 's' as const } : {}),
        ...(s.toX !== undefined ? { tx: s.toX } : {}),
        ...(s.to ? { to: [r1(s.to.x), r1(s.to.y)] as [number, number] } : {}),
        ...(s.flight ? { fl: [s.flight.speed, s.flight.rise, s.flight.dur] as [number, number, number] } : {}),
        ...(s.loud === undefined ? {} : { db: s.loud }),
        ...(bad.length ? { bad } : {}), ...(ok.length ? { ok } : {}),
      };
    });
  }

  /**
   * Fills in where shots went from the receiver's reaction, for strokes whose shuttle was not followed.
   * Only a clear reaction counts: a reply seen from the other side, or the receiver moving a metre or more.
   */
  private judgeByReaction() {
    const t0 = this.startT ?? 0;
    // Strokes found from the shuttle alone are added late with an earlier time: put them in time order first.
    const inOrder = [...this.strokes].sort((a, b) => a.t - b.t);
    const found = reactions(inOrder.map((s) => ({ t: s.t - t0, x: s.court.x, y: s.court.y })), this.moveLog);
    inOrder.forEach((s, i) => {
      const r = found[i];
      // A feeder stands still, so only a receiver who really moved counts.
      if (!r || s.to || (r.how === 'move' && r.moved < 1)) return;
      s.to = r.to;
      if (s.dir) return; // the shuttle's own flight is the better witness
      const dir = reactionDir(s.court.x, r.to.x);
      if (dir) { s.dir = dir; s.by = 'reaction'; }
      if (s.toX === undefined) s.toX = Math.round(r.to.x * 10) / 10;
      // An overhead read from the body alone: a receiver drawn to the net was dropped, one pushed to the back was cleared.
      if (s.category === 'overhead' && !s.flight && r.moved >= 1) {
        const depth = reactionDepth(r.to.y);
        if (s.type === 'clear' && depth === 0) s.type = 'drop';
        else if (s.type === 'drop' && depth === 2) s.type = 'clear';
      }
    });
  }

  summary(): SessionSummary {
    this.judgeByReaction();
    const strokes: SessionSummary['strokes'] = { us: {}, them: {} };
    const strokeTotal = { us: 0, them: 0 };
    const directions: NonNullable<SessionSummary['directions']> = {};
    for (const s of this.strokes) {
      strokes[s.team][s.type] = (strokes[s.team][s.type] ?? 0) + 1;
      if (s.dir) { const d = ((directions[s.team] ??= {})[s.type] ??= { straight: 0, cross: 0 }); d[s.dir]++; }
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
      ...(Object.keys(directions).length ? { directions } : {}),
      drill: this.drill(strokeTotal, strokes),
      players: Object.fromEntries([...this.stats].map(([k, st]) => {
        const seen = this.analyzers.get(k as SlotId)?.handSeen;
        return [k, seen ? { ...st, handSeen: seen } : st];
      })),
      rallies: this.rallies,
      ...(this.replies.length ? { repliesHeard: this.replies } : {}),
      ...(this.swingLog.length ? { swings: this.swingLog } : {}),
      play: this.playVerdict(),
      detail: this.strokes.filter((x) => x.team === 'us').reduce((a, x) => { a[x.detail ?? 'none']++; return a; }, { fine: 0, coarse: 0, none: 0 }),
      idleSwings: this.idleSwings,
      footwork: Object.fromEntries(Object.entries(this.tracks).map(([k, tr]) => {
        const reaches = findReaches(tr);
        return [k, { ...summariseFootwork(reaches), list: reaches.slice(0, 600) }];
      }).filter(([, f]) => (f as { reaches: number }).reaches > 0)),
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
