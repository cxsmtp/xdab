import { CFG } from '../config';
import { angle3, dist, dist3, mid, mid3, NET_Y } from '../geometry';
import { L } from '../pose/landmarks';
import type { Handedness, LM, Pt, Side, StrokeCategory, StrokeType, TrackedPose, Zone } from '../types';

export interface Sample {
  t: number;
  /** Smoothed metric landmarks (hip-centred, y down). */
  w: LM[];
  court: Pt;
  torso: number;
  speedR: number;
  speedL: number;
  /** Image-space hip height in torso lengths (larger = lower). */
  hipYn: number;
  /** Image-space height of the lower foot and torso length, in frame heights. */
  ankleY: number;
  torsoImg: number;
}

export interface SwingWindow {
  samples: Sample[];
  peakT: number;
  hand: 'R' | 'L';
  torso: number;
}

/** A detected swing before the session adds team and coaching feedback. */
export interface RawStroke {
  t: number;
  type: StrokeType;
  category: StrokeCategory;
  side: 'forehand' | 'backhand';
  hand: 'R' | 'L';
  peakSpeed: number;
  contactHeight: number;
  zone: Zone;
  court: Pt;
  jump: boolean;
  /** The player stood in position (still and upright) at some point in the few seconds before: how a rally starts. */
  set: boolean;
  /** Found from the hand going up over the head and coming down, with no fast swing seen. */
  raised?: boolean;
  window: SwingWindow;
}

export const arm = (hand: 'R' | 'L') =>
  hand === 'R'
    ? { sh: L.rShoulder, el: L.rElbow, wr: L.rWrist }
    : { sh: L.lShoulder, el: L.lElbow, wr: L.lWrist };

export const shoulderMid = (w: LM[]) => mid3(w[L.lShoulder], w[L.rShoulder]);

/** Height of a landmark above the shoulder line, in torso lengths. */
export const heightAboveShoulders = (s: Sample, idx: number) => (shoulderMid(s.w).y - s.w[idx].y) / s.torso;

/** The same, but only when the pose model actually saw that landmark (otherwise very low). */
const seenHeight = (s: Sample, idx: number) => ((s.w[idx].visibility ?? 1) >= CFG.stroke.minWristVisibility ? heightAboveShoulders(s, idx) : -9);

export const inRange = (samples: Sample[], t0: number, t1: number) => samples.filter((s) => s.t >= t0 && s.t <= t1);

const median = (xs: number[]) => {
  const a = [...xs].sort((p, q) => p - q);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
};

export function zoneOf(side: Side, court: Pt): Zone {
  const depth = side === 'near' ? court.y - NET_Y : NET_Y - court.y;
  if (depth < CFG.classify.frontDepth) return 'front';
  return depth < CFG.classify.midDepth ? 'mid' : 'rear';
}

type Phase = 'idle' | 'swing' | 'follow';

/** How loud a hit was compared with the usual hits from that side of the court. */
export type Power = 'hard' | 'normal' | 'soft';

/**
 * Per-player kinematics and stroke detection. A stroke is a burst of
 * racket-hand speed relative to the body; what kind of stroke it was follows
 * from where the hand was at the peak, how fast it went, where the player
 * stood, and what the hand did afterwards. No learned classifier involved.
 */
export class PlayerAnalyzer {
  readonly samples: Sample[] = [];
  private smooth: LM[] | null = null;
  private smoothCourt: Pt | null = null;
  private phase: Phase = 'idle';
  private swingStart = 0;
  private peak = { R: 0, L: 0 };
  private peakT = { R: 0, L: 0 };
  private lastStrokeT = -10;
  private rallyLiveAtStart = false;
  private votes = { R: 0, L: 0 };
  private raise: { max: number; t: number; hand: 'R' | 'L'; start: number } | null = null;
  private raisePending: { t: number; hand: 'R' | 'L' } | null = null;
  /** The racket hand as the swings showed it: one arm did clearly more of the fast work. */
  get handSeen(): 'R' | 'L' | null {
    const { R, L } = this.votes;
    if (R + L < 4) return null;
    return R >= 0.7 * (R + L) ? 'R' : L >= 0.7 * (R + L) ? 'L' : null;
  }

  constructor(readonly side: Side, public handedness: Handedness = 'auto') {}

  get lastSample(): Sample | undefined {
    return this.samples[this.samples.length - 1];
  }

  /** Feed one frame; returns a stroke once its follow-through has been seen. */
  push(t: number, p: TrackedPose, rallyLive: boolean): RawStroke | null {
    const prev = this.lastSample;
    if (prev && (t <= prev.t || t - prev.t > CFG.stroke.maxGap)) this.reset();
    const last = this.lastSample;

    // Smoothing is for jitter between frames a thirtieth of a second apart; at a low frame rate
    // it would only blur the swing, so it fades out as frames get further apart.
    const a = last ? Math.min(1, 0.6 * Math.max(1, (t - last.t) / 0.034)) : 1;
    const w: LM[] = this.smooth
      ? p.world.map((q, i) => {
          const s = this.smooth![i];
          return { x: s.x + a * (q.x - s.x), y: s.y + a * (q.y - s.y), z: s.z + a * (q.z - s.z), visibility: q.visibility };
        })
      : p.world.map((q) => ({ x: q.x, y: q.y, z: q.z, visibility: q.visibility }));
    this.smooth = w;
    const sc = this.smoothCourt;
    const court = sc ? { x: sc.x + 0.35 * (p.court.x - sc.x), y: sc.y + 0.35 * (p.court.y - sc.y) } : { ...p.court };
    this.smoothCourt = court;

    const torso = Math.max(0.2, dist3(shoulderMid(w), mid3(w[L.lHip], w[L.rHip])));
    const im = p.image;
    const torsoImg = Math.max(1e-4, Math.abs(mid(im[L.lShoulder], im[L.rShoulder]).y - mid(im[L.lHip], im[L.rHip]).y));
    // Speed over a two-frame baseline: a real swing lasts several frames, while a
    // one-frame glitch in the pose model is halved. A wrist the model can't see
    // well (hidden behind the body or the net) is not trusted at all.
    // The baseline is the latest sample at least a twentieth of a second old: two frames at 30 a
    // second, one frame on a slow phone, so a slow frame rate does not average a swing away.
    let ref = last;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      ref = this.samples[i];
      if (t - ref.t >= 0.05) break;
    }
    const speed = (idx: number) => {
      if (!ref || (p.world[idx].visibility ?? 1) < CFG.stroke.minWristVisibility) return 0;
      return Math.hypot(w[idx].x - ref.w[idx].x, w[idx].y - ref.w[idx].y) / (t - ref.t);
    };
    const s: Sample = {
      t,
      w,
      court,
      torso,
      speedR: speed(L.rWrist),
      speedL: speed(L.lWrist),
      hipYn: mid(im[L.lHip], im[L.rHip]).y / torsoImg,
      ankleY: Math.max(im[L.lAnkle].y, im[L.rAnkle].y),
      torsoImg,
    };
    this.samples.push(s);
    while (this.samples.length && t - this.samples[0].t > 4) this.samples.shift();

    return this.step(s, rallyLive);
  }

  private reset() {
    this.samples.length = 0;
    this.smooth = null;
    this.smoothCourt = null;
    this.phase = 'idle';
    this.raise = null;
    this.raisePending = null;
  }

  private step(s: Sample, rallyLive: boolean): RawStroke | null {
    const c = CFG.stroke;
    const useR = this.handedness !== 'L';
    const useL = this.handedness !== 'R';
    const sp = Math.max(useR ? s.speedR : 0, useL ? s.speedL : 0);

    // The hand going up over the head and coming down again is followed on its own: from behind the
    // player a forward swing hardly moves in the picture, so speed alone misses many overheads.
    const k = CFG.classify;
    const known = this.handedness !== 'auto' ? this.handedness : this.handSeen;
    const hR = useR ? seenHeight(s, L.rWrist) : -9, hL = useL ? seenHeight(s, L.lWrist) : -9;
    const h = known ? (known === 'R' ? hR : hL) : Math.max(hR, hL);
    const hh: 'R' | 'L' = known ?? (hR >= hL ? 'R' : 'L');
    if (!this.raise) {
      if (h > k.raiseOn) this.raise = { max: h, t: s.t, hand: hh, start: s.t };
    } else {
      if (h > this.raise.max) { this.raise.max = h; this.raise.t = s.t; this.raise.hand = hh; }
      if (h < k.raiseOff || s.t - this.raise.start > k.raiseMax) {
        if (s.t - this.raise.start <= k.raiseMax) this.raisePending = { t: this.raise.t, hand: this.raise.hand };
        this.raise = null;
      }
    }
    if (this.phase === 'idle' && this.raisePending) {
      const r = this.raisePending;
      // A swing counted at the same moment already covers it.
      if (r.t - this.lastStrokeT <= c.refractory) this.raisePending = null;
      else if (sp <= c.speedOn && s.t - r.t >= c.followThrough) {
        this.raisePending = null;
        this.lastStrokeT = r.t;
        this.rallyLiveAtStart = rallyLive;
        const fastest = Math.max(0, ...inRange(this.samples, r.t - 0.2, r.t + 0.3).map((x) => (r.hand === 'R' ? x.speedR : x.speedL)));
        return { ...this.classify(r.hand, r.t, fastest), raised: true };
      }
    }

    if (this.phase === 'idle') {
      if (sp > c.speedOn && s.t - this.lastStrokeT > c.refractory) {
        this.phase = 'swing';
        this.swingStart = s.t;
        this.peak = { R: 0, L: 0 };
        this.rallyLiveAtStart = rallyLive;
      } else return null;
    }
    if (this.phase === 'swing') {
      if (useR && s.speedR > this.peak.R) { this.peak.R = s.speedR; this.peakT.R = s.t; }
      if (useL && s.speedL > this.peak.L) { this.peak.L = s.speedL; this.peakT.L = s.t; }
      if (sp < c.speedOff || s.t - this.swingStart > c.maxSwing) {
        if (Math.max(this.peak.R, this.peak.L) < c.minPeak) this.phase = 'idle';
        else this.phase = 'follow';
      }
      return null;
    }
    // follow: wait until the follow-through is visible, then classify.
    const hand = this.pickHand();
    if (s.t - this.peakT[hand] < c.followThrough) return null;
    this.phase = 'idle';
    this.lastStrokeT = this.peakT[hand];
    return this.classify(hand, this.peakT[hand], this.peak[hand]);
  }

  private pickHand(): 'R' | 'L' {
    if (this.handedness !== 'auto') return this.handedness;
    const total = this.votes.R + this.votes.L;
    const bias = (h: 'R' | 'L') => 1 + (total >= 4 ? 0.6 * (this.votes[h] / total) : 0);
    const hand = this.peak.R * bias('R') >= this.peak.L * bias('L') ? 'R' : 'L';
    const other = hand === 'R' ? 'L' : 'R';
    if (this.peak[hand] > 1.3 * this.peak[other]) this.votes[hand]++;
    return hand;
  }

  /** The fastest the racket hand moved around time `t`, or null if this player wasn't being tracked then. */
  swingNear(t: number): { hand: 'R' | 'L'; speed: number; t: number } | null {
    const c = CFG.audio;
    const win = inRange(this.samples, t - c.swingBefore, t + c.swingAfter);
    if (win.length < 2) return null;
    let best: { hand: 'R' | 'L'; speed: number; t: number } | null = null;
    for (const s of win) {
      for (const hand of ['R', 'L'] as const) {
        if (this.handedness !== 'auto' && this.handedness !== hand) continue;
        const speed = hand === 'R' ? s.speedR : s.speedL;
        if (!best || speed > best.speed) best = { hand, speed, t: s.t };
      }
    }
    return best;
  }

  /**
   * Describe the stroke this player made when a hit was heard at `hitT`.
   * `power` says how loud the hit was compared with this side's usual hits.
   */
  strokeAt(hitT: number, rallyLive: boolean, power: Power | null): RawStroke | null {
    const sw = this.swingNear(hitT);
    if (!sw) return null;
    this.rallyLiveAtStart = rallyLive;
    if (this.handedness === 'auto') this.votes[sw.hand]++;
    this.lastStrokeT = hitT;
    this.phase = 'idle';
    return this.classify(sw.hand, sw.t, sw.speed, hitT, power);
  }

  private classify(hand: 'R' | 'L', peakT: number, peakSpeed: number, contactT = peakT, power: Power | null = null): RawStroke {
    const k = CFG.classify;
    const win = inRange(this.samples, peakT - 0.6, peakT + CFG.stroke.followThrough + 0.05);
    const torso = median(win.map((x) => x.torso));
    const { wr, sh } = arm(hand);

    // With a heard hit the moment of contact is known; otherwise it is taken as the fastest point of the swing.
    const near = contactT === peakT ? inRange(win, peakT - 0.1, peakT + 0.06) : inRange(win, contactT - CFG.audio.contactBefore, contactT + CFG.audio.contactAfter);
    const contact = near.reduce((b, x) => (Math.abs(x.t - contactT) < Math.abs(b.t - contactT) ? x : b), near[0] ?? win[win.length - 1]);
    // The highest the racket hand was seen shortly before: the moment of an overhead, whatever the speed says.
    const lookBack = inRange(this.samples, contactT - k.raiseLookBack, contactT + 0.06);
    const reach = lookBack.reduce<Sample | null>((b, x) => (seenHeight(x, wr) > (b ? seenHeight(b, wr) : -9) ? x : b), null);
    const raisedTo = reach ? seenHeight(reach, wr) : -9;
    const handKnown = this.handedness !== 'auto' || this.handSeen === hand;
    const hC = Math.max(...near.map((x) => heightAboveShoulders(x, wr)), raisedTo);
    const after = inRange(win, peakT, peakT + 0.3);
    const drop = hC - Math.min(...after.map((x) => heightAboveShoulders(x, wr)));

    const court = contact.court;
    const zone = zoneOf(this.side, court);
    // A jump: the lower foot leaves the floor and comes back down. Measured in
    // torso lengths against one steady torso size, so leaning doesn't count, and
    // feet that only move up the picture (running away from the camera) don't either.
    const torsoPx = median(win.map((x) => x.torsoImg));
    const base = median(inRange(win, peakT - 0.6, peakT - 0.3).map((x) => x.ankleY));
    const top = Math.min(...inRange(win, peakT - 0.15, peakT + 0.15).map((x) => x.ankleY));
    const landed = median(inRange(win, peakT + 0.2, peakT + 0.4).map((x) => x.ankleY));
    // A jump lasts a few tenths of a second: with too few readings through it, none is claimed.
    const jump = inRange(win, peakT - 0.2, peakT + 0.2).length >= 3 && base > 0 && (base - top) / torsoPx >= k.jumpRise && (landed - top) / torsoPx >= 0.6 * k.jumpRise;

    // Which side of the body the hand came from on its way to the shuttle.
    const approach = inRange(win, peakT - 0.15, peakT - 0.02);
    const lateral = (approach.length ? approach : [contact])
      .map((x) => (x.w[wr].x - shoulderMid(x.w).x) * Math.sign(x.w[sh].x - shoulderMid(x.w).x))
      .reduce((a, b) => a + b, 0);
    const side = lateral >= 0 ? 'forehand' : 'backhand';

    // During a fast overhead swing the picture blurs and the pose model often loses the arm at
    // the moment of contact. The arm is raised well before that, so a hand clearly above the
    // head in the wind-up also marks an overhead stroke.
    // Either hand counts: the free arm points up at the shuttle before a smash or clear.
    const windUp = Math.max(
      ...inRange(win, contactT - 0.35, contactT + CFG.audio.contactAfter).map((x) => Math.max(seenHeight(x, L.rWrist), seenHeight(x, L.lWrist))),
      hC,
    );
    const category: StrokeCategory =
      hC > k.overheadHeight || (windUp > k.windUpHeight && zone !== 'front') || (handKnown && raisedTo > k.raisedHeight && zone !== 'front') ? 'overhead' : hC > k.underHeight ? 'side' : 'under';
    // With no heard hit to time it, an overhead is timed at the top of the reach, not at the late speed peak.
    const when = category === 'overhead' && contactT === peakT && reach && raisedTo > k.raisedHeight ? reach.t : contactT;

    const before = inRange(this.samples, peakT - 1.0, peakT - 0.2);
    const still = before.length >= 2 && dist(before[0].court, before[before.length - 1].court) < 0.5;
    const isServe = !this.rallyLiveAtStart && category !== 'overhead' && still;
    // In position before play: stood on one spot, upright, for most of a second. Someone walking
    // about, or bent over picking shuttles up, never is.
    const lead = inRange(this.samples, peakT - CFG.rally.setLookBack, peakT - 0.15);
    const upright = (x: Sample) => -shoulderMid(x.w).y / Math.max(1e-6, x.torso) >= CFG.rally.setUpright;
    let set = false;
    for (let i = 0; i < lead.length && !set; i++) {
      if (!upright(lead[i])) continue;
      for (let j = i + 1; j < lead.length; j++) {
        if (dist(lead[i].court, lead[j].court) > CFG.rally.setRadius || !upright(lead[j])) break;
        if (lead[j].t - lead[i].t >= CFG.rally.setFor) { set = true; break; }
      }
    }

    // How hard it was hit: from the loudness of the hit when one was heard, otherwise from the swing speed.
    const hard = power ? power === 'hard' : peakSpeed >= 0.8 * k.powerSpeed;
    const soft = power ? power === 'soft' : peakSpeed < k.softSpeed;
    let type: StrokeType;
    if (isServe) type = (power ? !soft : peakSpeed >= k.softSpeed + 1) ? 'serve-high' : 'serve-low';
    else if (category === 'overhead') {
      if (zone === 'front') type = 'net-kill';
      else if (power) type = hard && drop >= 0.6 * k.smashDrop ? 'smash' : soft ? 'drop' : 'clear';
      else if ((peakSpeed >= k.powerSpeed && drop >= k.smashDrop) || (peakSpeed >= 0.8 * k.powerSpeed && drop >= 1.25 * k.smashDrop)) type = 'smash';
      else type = soft ? 'drop' : 'clear';
    } else if (category === 'side') {
      type = hard ? 'drive' : zone === 'front' ? 'net-shot' : 'block';
    } else {
      const lifted = power ? !soft && (hard || zone !== 'front') : peakSpeed >= k.softSpeed + 0.5;
      type = lifted ? 'lift' : zone === 'front' ? 'net-shot' : 'block';
    }

    return {
      t: when, type, category, side, hand, peakSpeed, contactHeight: hC, zone, court, jump, set,
      window: { samples: win, peakT, hand, torso },
    };
  }

  /** Smoothed court position at (or just before) time t. */
  courtAt(t: number): Pt | null {
    for (let i = this.samples.length - 1; i >= 0; i--) if (this.samples[i].t <= t) return this.samples[i].court;
    return null;
  }
}

export const kneeAngles = (s: Sample) => ({
  l: angle3(s.w[L.lHip], s.w[L.lKnee], s.w[L.lAnkle]),
  r: angle3(s.w[L.rHip], s.w[L.rKnee], s.w[L.rAnkle]),
});
