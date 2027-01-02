import { CFG } from '../config';
import { applyH, COURT_L, COURT_W, dist, mid, NET_Y, type Homography } from '../geometry';
import type { Format, Pt, RawPose, Side, SlotId, TrackedPose } from '../types';
import { L } from './landmarks';

interface Candidate {
  pose: RawPose;
  court: Pt;
  size: number;
}

const SLOTS: Record<Side, SlotId[]> = { near: ['near1', 'near2'], far: ['far1', 'far2'] };

/**
 * Turns the anonymous list of people the pose model returns each frame into
 * stable player slots. Which half of the court someone stands in decides the
 * side; continuity of position decides which player they are within a pair.
 * People standing off the court (coach, spectators) are ignored.
 */
export class Tracker {
  private last = new Map<SlotId, { court: Pt; t: number }>();

  constructor(private toCourt: Homography, private format: Format) {}

  /** The court outline moved in the picture (the phone shifted): players keep their slots. */
  setCourt(toCourt: Homography) { this.toCourt = toCourt; }

  update(poses: RawPose[], t: number): TrackedPose[] {
    const bySide: Record<Side, Candidate[]> = { near: [], far: [] };
    const m = CFG.track.courtMargin;
    for (const pose of poses) {
      const im = pose.image;
      if (!im || im.length < 29 || !pose.world || pose.world.length < 29) continue;
      const core = [L.lShoulder, L.rShoulder, L.lHip, L.rHip];
      const vis = core.reduce((s, i) => s + (im[i].visibility ?? 1), 0) / core.length;
      if (vis < CFG.track.minVisibility) continue;
      const court = applyH(this.toCourt, mid(im[L.lAnkle], im[L.rAnkle]));
      if (!Number.isFinite(court.x) || !Number.isFinite(court.y)) continue;
      // A jump lifts the feet in the image, which projects further up-court, so
      // the margin behind the far baseline is deliberately generous.
      if (court.x < -m || court.x > COURT_W + m || court.y < -3 * m || court.y > COURT_L + m) continue;
      const size = dist(mid(im[L.lShoulder], im[L.rShoulder]), mid(im[L.lHip], im[L.rHip]));
      bySide[court.y > NET_Y ? 'near' : 'far'].push({ pose, court, size });
    }

    const out: TrackedPose[] = [];
    const n = this.format === 'singles' ? 1 : 2;
    for (const side of ['near', 'far'] as Side[]) {
      const slots = SLOTS[side].slice(0, n);
      const cands = bySide[side];
      const assigned = new Map<SlotId, Candidate>();
      const used = new Set<Candidate>();

      // 1. Keep identities by matching to where each slot was last seen.
      const pairs: { slot: SlotId; c: Candidate; d: number }[] = [];
      for (const slot of slots) {
        const prev = this.last.get(slot);
        if (!prev || t - prev.t > CFG.track.staleAfter || t < prev.t) continue;
        for (const c of cands) pairs.push({ slot, c, d: dist(prev.court, c.court) });
      }
      pairs.sort((a, b) => a.d - b.d);
      for (const p of pairs) {
        if (assigned.has(p.slot) || used.has(p.c) || p.d > 3) continue;
        assigned.set(p.slot, p.c);
        used.add(p.c);
      }

      // 2. Fill empty slots with the largest unclaimed people, left to right.
      const freeSlots = slots.filter((s) => !assigned.has(s));
      const rest = cands
        .filter((c) => !used.has(c))
        .sort((a, b) => b.size - a.size)
        .slice(0, freeSlots.length)
        .sort((a, b) => a.court.x - b.court.x);
      rest.forEach((c, i) => assigned.set(freeSlots[i], c));

      for (const [slot, c] of assigned) {
        this.last.set(slot, { court: c.court, t });
        out.push({ slot, image: c.pose.image, world: c.pose.world, court: c.court });
      }
    }
    return out;
  }
}
