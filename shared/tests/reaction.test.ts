import { describe, expect, it } from 'vitest';
import { reactionDepth, reactionDir, reactions } from '../src/analysis/reaction';

describe('where a shot went, from the receiver\'s reaction', () => {
  // The coached player is on the near half (y > 6.7) at the back left; the receiver waits mid-court on the far half.
  const wait = (t: number) => [t, 3, 3.5];
  it('takes the place the receiver ran to when the shuttle was not followed', () => {
    // Hit at t=10 from (1.5, 12). The receiver runs to the net on their right: a cross drop.
    const far1 = [...wait(9.2), ...wait(9.9), 10.5, 3.8, 4.6, 11.0, 4.8, 5.8, 11.5, 5.0, 6.0, 12.5, 3, 3.5];
    const [r] = reactions([{ t: 10, x: 1.5, y: 12 }], { far1, near1: [10, 1.5, 12] });
    expect(r!.how).toBe('move');
    expect(r!.to).toEqual({ x: 5.0, y: 6.0 });
    expect(r!.moved).toBeGreaterThan(3);
    expect(reactionDir(1.5, r!.to.x)).toBe('cross');
    expect(reactionDepth(r!.to.y)).toBe(0);
  });
  it('prefers the spot the reply was hit from', () => {
    const r = reactions([{ t: 10, x: 1.5, y: 12 }, { t: 11.2, x: 1.2, y: 0.8 }], { far1: [...wait(9.9), 10.6, 2, 2] });
    expect(r[0]!.how).toBe('reply');
    expect(reactionDir(1.5, r[0]!.to.x)).toBe('straight');
    expect(reactionDepth(r[0]!.to.y)).toBe(2);
  });
  it('says nothing when the other side was not seen', () => {
    expect(reactions([{ t: 10, x: 1.5, y: 12 }], { near1: [10, 1.5, 12] })[0]).toBeNull();
  });
});
