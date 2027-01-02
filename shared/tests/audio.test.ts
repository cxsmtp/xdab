import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CFG } from '../src/config';
import { Session } from '../src/analysis/session';
import { HitDetector, type Hit } from '../src/audio/hits';
import { ShuttleTracker, type Flight } from '../src/vision/shuttle';
import { applyH, courtHomography } from '../src/geometry';
import type { SessionSetup, StrokeEvent, TrackedPose } from '../src/types';
import { figure, FULL_FRAME, sweep, type ArmPose } from './synth';

const SR = 44100;

/** Background hiss with sharp clicks (shuttle hits) and low thumps (footsteps, voices) mixed in. */
function soundtrack(seconds: number, clicks: { t: number; amp: number }[], thumps: number[] = []) {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const x = new Float32Array(seconds * SR);
  for (let i = 0; i < x.length; i++) x[i] = 0.002 * rnd();
  for (const c of clicks) {
    const i0 = Math.round(c.t * SR);
    for (let i = 0; i < 0.006 * SR; i++) x[i0 + i] += c.amp * Math.exp(-i / (0.0015 * SR)) * Math.sin((2 * Math.PI * 4500 * i) / SR);
  }
  for (const t of thumps) {
    const i0 = Math.round(t * SR);
    for (let i = 0; i < 0.08 * SR; i++) x[i0 + i] += 0.5 * Math.exp(-i / (0.02 * SR)) * Math.sin((2 * Math.PI * 180 * i) / SR);
  }
  return x;
}

function listen(x: Float32Array, block = 2048): Hit[] {
  const d = new HitDetector(SR);
  const hits: Hit[] = [];
  for (let i = 0; i < x.length; i += block) hits.push(...d.push(x.subarray(i, i + block), i / SR));
  return hits;
}

// Sound no longer decides strokes by default; these tests cover the logic for when it is switched on.
beforeAll(() => { CFG.audio.decide = 1; });
afterAll(() => { CFG.audio.decide = 0; });

describe('hit sounds', () => {
  it('hears each click once, at the right time, and ranks them by loudness', () => {
    const hits = listen(soundtrack(4, [{ t: 1.0, amp: 0.5 }, { t: 1.6, amp: 0.05 }, { t: 2.5, amp: 0.2 }]));
    expect(hits.map((h) => +h.t.toFixed(2))).toEqual([1.0, 1.6, 2.5]);
    expect(hits[0].level).toBeGreaterThan(hits[2].level + 5);
    expect(hits[2].level).toBeGreaterThan(hits[1].level + 5);
  });

  it('ignores hiss, footsteps and other low thumps', () => {
    expect(listen(soundtrack(4, [], [0.8, 1.5, 2.2, 3.0]))).toHaveLength(0);
  });

  it('copes with a jittery clock, as when blocks are timed by a video element', () => {
    const x = soundtrack(4, [{ t: 1.0, amp: 0.3 }, { t: 2.5, amp: 0.3 }]);
    const d = new HitDetector(SR);
    const hits: Hit[] = [];
    let seed = 3;
    for (let i = 0; i < x.length; i += 2048) {
      const jitter = (((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5) * 0.24;
      hits.push(...d.push(x.subarray(i, i + 2048), i / SR + jitter));
    }
    expect(hits).toHaveLength(2);
    expect(Math.abs(hits[0].t - 1.0)).toBeLessThan(0.08);
    expect(Math.abs(hits[1].t - 2.5)).toBeLessThan(0.08);
  });

  it('gives the same answer whatever size the audio blocks arrive in', () => {
    const x = soundtrack(3, [{ t: 0.9, amp: 0.3 }, { t: 2.0, amp: 0.3 }]);
    expect(listen(x, 128).map((h) => h.t.toFixed(2))).toEqual(listen(x, 4096).map((h) => h.t.toFixed(2)));
  });
});

const H = courtHomography(FULL_FRAME)!;
const FPS = 30;
const setup: SessionSetup = { mode: 'practice', format: 'singles', usNames: [], themNames: [], usHands: ['R'], voice: false, model: 'lite' };

/** One player per side; each swings at the times given. Hits are heard at `hits`. */
// A full swing down, then the arm comes back up slowly enough not to look like another swing.
const swing = (t: number, at: number): ArmPose => ({ phi: t < at + 0.4 ? sweep(t, at, 0.25, 100, -100) : sweep(t, at + 0.4, 1.2, -100, 100), reach: 0.6 });

function play(seconds: number, nearSwings: number[], farSwings: number[], hits: Hit[], arm = swing) {
  const session = new Session(setup);
  const strokes: StrokeEvent[] = [];
  session.onStroke = (s) => strokes.push(s);
  const queue = [...hits].sort((a, b) => a.t - b.t);
  const pose = (t: number, swings: number[], slot: 'near1' | 'far1', feetY: number): TrackedPose => {
    const at = [...swings].reverse().find((s) => t >= s - 0.3);
    const p = figure(0.5, feetY, slot === 'near1' ? 0.25 : 0.12, at === undefined ? { phi: 100, reach: 0.6 } : arm(t, at - 0.12));
    return { ...p, slot, court: applyH(H.toCourt, { x: 0.5, y: feetY }) };
  };
  for (let i = 0; i < seconds * FPS; i++) {
    const t = i / FPS;
    while (queue.length && queue[0].t <= t) session.onHit(queue.shift()!);
    session.onFrame(t, [pose(t, nearSwings, 'near1', 0.9), pose(t, farSwings, 'far1', 0.25)]);
  }
  return { session, strokes };
}
const hit = (t: number, level = -30): Hit => ({ t, contrast: 8, level });

describe('shuttle seen in the picture', () => {
  const W = 320, HH = 180;
  const frame = (dots: { x: number; y: number }[]) => {
    const g = new Uint8Array(W * HH).fill(60);
    for (const d of dots) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) g[Math.round(d.y + dy) * W + Math.round(d.x + dx)] = 230;
    return g;
  };

  it('follows a small bright thing that moves steadily, and ignores one that stays put', () => {
    const tr = new ShuttleTracker(W, HH);
    const flights: Flight[] = [];
    for (let i = 0; i < 40; i++) {
      const t = i / 60;
      // one dot crossing the picture, one fixed light
      flights.push(...tr.push(frame([{ x: 20 + i * 6, y: 90 - i }, { x: 250, y: 30 }]), t));
    }
    flights.push(...tr.flush());
    const ended = flights.filter((f) => f.ended);
    expect(ended).toHaveLength(1);
    expect(ended[0].points.length).toBeGreaterThan(20);
    expect(ended[0].vx).toBeGreaterThan(300);
    expect(ended[0].vy).toBeLessThan(0);
  });

  it('counts a stroke nobody heard when the shuttle is seen leaving the player', () => {
    const session = new Session(setup);
    const strokes: StrokeEvent[] = [];
    session.onStroke = (st) => strokes.push(st);
    // a gentle push at 1.3 s: far too slow to count as a swing by itself
    const push = (t: number): ArmPose => ({ phi: sweep(t, 1.0, 0.6, 30, 0), reach: 0.5 });
    let sent = false;
    for (let i = 0; i < 3 * FPS; i++) {
      const t = i / FPS;
      const near = figure(0.5, 0.9, 0.25, push(t)), far = figure(0.5, 0.25, 0.12, { phi: 100, reach: 0.6 });
      session.onFrame(t, [
        { ...near, slot: 'near1', court: applyH(H.toCourt, { x: 0.5, y: 0.9 }) },
        { ...far, slot: 'far1', court: applyH(H.toCourt, { x: 0.5, y: 0.25 }) },
      ]);
      if (!sent && t >= 1.5) {
        sent = true;
        // the shuttle leaving the near player (lower in the picture) towards the far one
        const points = Array.from({ length: 24 }, (_, k) => ({ x: 400 - k * 2, y: 330 - k * 12, t: 1.35 + k / 60 }));
        session.onFlight({ id: 1, points: points.slice(0, 8), vx: -120, vy: -720, ended: false }, 800, 480);
        session.onFlight({ id: 1, points, vx: -120, vy: -720, ended: true }, 800, 480);
        // a few sightings in a row are not a stroke
        session.onFlight({ id: 2, points: points.slice(0, 5), vx: -120, vy: -720, ended: true }, 800, 480);
      }
    }
    expect(strokes.map((st) => [st.slot, st.source])).toEqual([['near1', 'shuttle']]);
    expect(session.flightsSeen).toBe(1);
    expect(session.flightsWithin).toBe(1);
  });

  it('tells a straight shot from a cross-court one by where the shuttle was last seen', () => {
    const run = (endX: number) => {
      const session = new Session(setup);
      session.toImage = H.toImage;
      const strokes: StrokeEvent[] = [];
      session.onStroke = (st) => strokes.push(st);
      const push = (t: number): ArmPose => ({ phi: sweep(t, 1.0, 0.6, 30, 0), reach: 0.5 });
      let sent = false;
      for (let i = 0; i < 3 * FPS; i++) {
        const t = i / FPS;
        const near = figure(0.5, 0.9, 0.25, push(t)), far = figure(0.5, 0.25, 0.12, { phi: 100, reach: 0.6 });
        session.onFrame(t, [
          { ...near, slot: 'near1', court: applyH(H.toCourt, { x: 0.5, y: 0.9 }) },
          { ...far, slot: 'far1', court: applyH(H.toCourt, { x: 0.5, y: 0.25 }) },
        ]);
        if (!sent && t >= 1.5) {
          sent = true;
          const points = Array.from({ length: 30 }, (_, k) => ({ x: 400 + ((endX - 400) * k) / 29, y: 330 - k * 10, t: 1.35 + k / 60 }));
          session.onFlight({ id: 1, points, vx: (endX - 400) * 3, vy: -600, ended: false }, 800, 480);
          session.onFlight({ id: 1, points, vx: (endX - 400) * 3, vy: -600, ended: true }, 800, 480);
        }
      }
      return [strokes[0]?.dir, session.summary().directions?.us];
    };
    expect(run(410)[0]).toBe('straight');
    expect(run(700)[0]).toBe('cross');
    expect(Object.values(run(700)[1] ?? {})[0]).toEqual({ straight: 0, cross: 1 });
  });

  it('ignores a shuttle on the next court', () => {
    const session = new Session(setup);
    const strokes: StrokeEvent[] = [];
    session.onStroke = (st) => strokes.push(st);
    for (let i = 0; i < 2 * FPS; i++) {
      const t = i / FPS;
      const near = figure(0.5, 0.9, 0.25, { phi: 100, reach: 0.6 }), far = figure(0.5, 0.25, 0.12, { phi: 100, reach: 0.6 });
      session.onFrame(t, [
        { ...near, slot: 'near1', court: applyH(H.toCourt, { x: 0.5, y: 0.9 }) },
        { ...far, slot: 'far1', court: applyH(H.toCourt, { x: 0.5, y: 0.25 }) },
      ]);
    }
    // an arc far off to the right of both players
    const points = Array.from({ length: 10 }, (_, k) => ({ x: 720 - k * 10, y: 200 - k * 6, t: 1.5 + k / 60 }));
    session.onFlight({ id: 7, points, vx: -600, vy: -360, ended: false }, 800, 480);
    expect(strokes).toHaveLength(0);
    expect(session.flightsSeen).toBe(0);
    expect(session.flightsElsewhere).toBe(1);
  });
});

describe('strokes timed by sound', () => {
  it('credits each hit to the player who was swinging, at the time of the sound', () => {
    const { strokes, session } = play(6, [1, 3], [2, 4], [hit(1), hit(2), hit(3), hit(4)]);
    expect(strokes.map((s) => [s.slot, +s.t.toFixed(1)])).toEqual([['near1', 1], ['far1', 2], ['near1', 3], ['far1', 4]]);
    expect(session.unmatchedHits).toBe(0);
  });

  it('counts a clear swing the mic missed, but not a sound nobody swung at', () => {
    // near swings at 1 (heard) and 3 (hit drowned out by noise); a stray click at 4.5 with everyone standing still
    const { strokes, session } = play(6, [1, 3], [2], [hit(1), hit(2), hit(4.5)]);
    expect(strokes.map((s) => [s.slot, s.source])).toEqual([['near1', 'heard'], ['far1', 'heard'], ['near1', 'seen']]);
    expect(session.unmatchedHits).toBe(1);
  });

  it('counts a faint click only when a swing goes with it', () => {
    const faint = (t: number): Hit => ({ t, contrast: 2.2, level: -46 });
    // near's hit at 3 is faint (a soft drop); another faint click at 4.5 has no swing with it
    const { strokes, session } = play(6, [1, 3], [2], [hit(1), hit(2), faint(3), faint(4.5)]);
    expect(strokes.map((s) => [s.slot, s.source, +s.t.toFixed(1)])).toEqual([['near1', 'heard', 1], ['far1', 'heard', 2], ['near1', 'heard', 3]]);
    expect(session.unmatchedHits).toBe(0);
  });

  it('treats a second sound straight after a hit as an echo', () => {
    const { strokes } = play(4, [1], [2], [hit(1), hit(1.1), hit(2)]);
    expect(strokes).toHaveLength(2);
  });

  it('uses loudness to tell a smash from a drop when the swing looks the same', () => {
    // Same overhead action every time; five ordinary hits set the usual level, then a loud one and a soft one.
    const times = [1, 3, 5, 7, 9, 11, 13];
    const far = [2, 4, 6, 8, 10, 12];
    const hits = [...times.map((t, i) => hit(t, i === 5 ? -18 : i === 6 ? -42 : -30)), ...far.map((t) => hit(t, -40))];
    const { strokes } = play(15, times, far, hits);
    const near = strokes.filter((s) => s.slot === 'near1');
    expect(near).toHaveLength(7);
    expect(near[5].type).toBe('smash');
    expect(near[6].type).toBe('drop');
    expect(near[5].loud).toBeGreaterThan(8);
  });

  it('falls back to reading the swing when no hits are heard at all', () => {
    const { strokes } = play(4, [1], [], []);
    expect(strokes.length).toBeGreaterThan(0);
    expect(strokes[0].slot).toBe('near1');
    expect(strokes[0].loud).toBeUndefined();
  });
});

describe('stroke type from the shuttle', () => {
  // An overhead stroke read from the body alone, then corrected by how the shuttle left: its pace
  // (in torso heights a second) and whether it climbed or came down.
  const after = (vx: number, vy: number, dy: number) => {
    const session = new Session({ mode: 'practice', format: 'singles', usNames: [], themNames: [], usHands: ['auto', 'auto'], voice: false, model: 'lite' });
    const ev = { type: 'drop', category: 'overhead', zone: 'rear' } as unknown as StrokeEvent;
    const points = [0, 1, 2, 3, 4, 5].map((i) => ({ x: 400 + (vx * i) / 30, y: 200 + (dy * i) / 5, t: 1 + i / 30 }));
    // torso = 0.1 of a 480-high picture = 48 px
    (session as unknown as { refineFromFlight(e: StrokeEvent, f: Flight, h: number, torso: number): void }).refineFromFlight(ev, { id: 1, points, vx, vy, ended: true }, 480, 0.1);
    return ev.type;
  };
  it('calls a steep, medium-paced overhead a half smash, between a drop and a smash', () => {
    expect(after(60, 120, 30)).toBe('drop');        // about 2.8 torso heights a second
    expect(after(120, 280, 60)).toBe('half-smash'); // about 6.3
    expect(after(200, 480, 100)).toBe('smash');     // about 10.8
    expect(after(60, -300, -140)).toBe('clear');    // climbs well above the hitter
  });
});
