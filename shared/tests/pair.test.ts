import { describe, expect, it } from 'vitest';
import { pairSessions } from '../src/analysis/pair';
import type { SavedSession, StrokeLogEntry } from '../src/saved';

const stroke = (t: number, type: string): StrokeLogEntry => ({ t, p: 'us1', r: 1, type, side: 'f', zone: 'mid', v: 5, x: 3, y: 10 });
const session = (start: number, duration: number, log: StrokeLogEntry[]): SavedSession =>
  ({ id: 'x', date: '', setup: {}, summary: { duration }, clock: { start, zone: 0 }, log } as unknown as SavedSession);

describe('two phones, one behind each player', () => {
  // Player A's phone started at 1000 s; player B's started 4 s later and its clock runs 0.7 s behind.
  // Rally 1: A serves, B lifts, A smashes, B blocks. Rally 2 (after a pause): B serves, A clears, B drops.
  const real = [
    { t: 10.0, who: 'a', type: 'serve-low' }, { t: 11.1, who: 'b', type: 'lift' }, { t: 12.4, who: 'a', type: 'smash' }, { t: 12.9, who: 'b', type: 'block' },
    { t: 20.0, who: 'b', type: 'serve-high' }, { t: 21.5, who: 'a', type: 'clear' }, { t: 23.0, who: 'b', type: 'drop' },
  ];
  const a = session(1_000_000, 30, real.filter((e) => e.who === 'a').map((e) => stroke(e.t, e.type)));
  const b = session(1_004_000 - 700, 30, real.filter((e) => e.who === 'b').map((e) => stroke(e.t - 4, e.type)));

  it('puts the strokes of both in order, correcting the difference between the two clocks', () => {
    const r = pairSessions(a, b)!;
    expect(r.strokes.map((s) => s.who + ':' + s.type)).toEqual(real.map((e) => e.who + ':' + e.type));
    // Turn-taking alone cannot pin the clocks down to the tenth: the smallest shift that puts every reply after its hit is used.
    expect(r.clockShift).toBeGreaterThan(0.2);
    expect(r.clockShift).toBeLessThanOrEqual(0.7);
    expect(r.overlap).toBe(27);
  });

  it('counts rallies and how each player answered what came at them', () => {
    const r = pairSessions(a, b)!;
    expect(r.rallies).toEqual({ count: 2, longest: 4, average: 3.5 });
    const smash = r.replies.b.find((x) => x.incoming === 'smash')!;
    expect(smash.replies).toEqual([{ type: 'block', count: 1 }]);
    expect(Math.abs(smash.time - 0.5)).toBeLessThan(0.3);
    expect(r.replies.a.find((x) => x.incoming === 'lift')!.replies[0].type).toBe('smash');
  });

  it('says nothing when the two recordings do not cover the same time', () => {
    expect(pairSessions(a, session(2_000_000, 30, [stroke(1, 'clear')]))).toBeNull();
  });
});
