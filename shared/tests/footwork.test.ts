import { describe, expect, it } from 'vitest';
import { findReaches, summariseFootwork, type TrackPoint } from '../src/analysis/footwork';

/** A player at base (3, 3.5) who goes to a point and back, 10 readings a second. */
function trip(track: TrackPoint[], t0: number, to: [number, number], outS: number, backS: number, knee: number, comeBack = true) {
  const base: [number, number] = [3, 3.5];
  const add = (t: number, k: number, kn: number) => track.push({ t, x: base[0] + (to[0] - base[0]) * k, y: base[1] + (to[1] - base[1]) * k, knee: kn });
  for (let t = 0; t < outS; t += 0.1) add(t0 + t, t / outS, 165);
  add(t0 + outS, 1, knee);
  if (comeBack) for (let t = 0.1; t <= backS; t += 0.1) add(t0 + outS + t, 1 - t / backS, 165);
  return t0 + outS + (comeBack ? backS : 0);
}
const stand = (track: TrackPoint[], from: number, to: number) => { for (let t = from; t < to; t += 0.1) track.push({ t, x: 3, y: 3.5, knee: 170 }); };

describe('footwork reaches', () => {
  it('finds each trip to a corner and back, with times and knee bend', () => {
    const tr: TrackPoint[] = [];
    stand(tr, 0, 3);
    let t = trip(tr, 3, [1, 1], 0.8, 1.2, 110);
    stand(tr, t + 0.1, t + 2);
    t = trip(tr, t + 2, [5, 6], 1.0, 1.4, 150);
    stand(tr, t + 0.1, t + 2);
    t = trip(tr, t + 2, [3, 1], 0.7, 1.0, 125);
    stand(tr, t + 0.1, t + 3);
    const r = findReaches(tr);
    expect(r.map((x) => x.corner)).toEqual(['front-left', 'rear-right', 'front']);
    expect(r[0].out).toBeGreaterThan(0.5); expect(r[0].out).toBeLessThan(1.0);
    expect(r[0].back).toBeGreaterThan(0.6); expect(r[0].back).toBeLessThan(1.4);
    expect(r[0].knee).toBe(110);
    expect(r[0].dist).toBeGreaterThan(2.5);
    const s = summariseFootwork(r);
    expect(s.reaches).toBe(3);
    expect(s.recovered).toBe(1);
    expect(s.lunged).toBe(1);
  });

  it('does not call standing about or small shuffles a reach', () => {
    const tr: TrackPoint[] = [];
    stand(tr, 0, 5);
    const t = trip(tr, 5, [3.6, 3.9], 0.5, 0.5, 160);
    stand(tr, t + 0.1, t + 5);
    expect(findReaches(tr)).toEqual([]);
  });

  it('marks a reach the player did not come back from', () => {
    const tr: TrackPoint[] = [];
    stand(tr, 0, 12);
    const t = trip(tr, 12, [1, 1], 0.8, 0, 120, false);
    for (let k = 0.1; k < 7; k += 0.1) tr.push({ t: t + k, x: 1, y: 1, knee: 170 });
    const r = findReaches(tr);
    expect(r.length).toBe(1);
    expect(r[0].back).toBeNull();
    expect(summariseFootwork(r).recovered).toBe(0);
  });
});
