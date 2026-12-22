import { describe, expect, it } from 'vitest';
import { PlayerAnalyzer, type RawStroke, type Sample } from '../src/analysis/playerAnalyzer';
import { evaluateStroke, RULES } from '../src/analysis/rules';
import { Session } from '../src/analysis/session';
import { applyH, courtHomography, NET_Y } from '../src/geometry';
import { Tracker } from '../src/pose/tracker';
import { Scoreboard } from '../src/scoring';
import type { RawPose, SessionSetup, StrokeEvent } from '../src/types';
import { figure, FULL_FRAME, sweep, type ArmPose } from './synth';

const H = courtHomography(FULL_FRAME)!;
const FPS = 30;

function runSwing(armAt: (t: number) => ArmPose, feetY: number, rallyLive = true, dur = 2): RawStroke[] {
  const an = new PlayerAnalyzer('near', 'R');
  const out: RawStroke[] = [];
  for (let i = 0; i < dur * FPS; i++) {
    const t = i / FPS;
    const pose = figure(0.5, feetY, 0.25, armAt(t));
    const court = applyH(H.toCourt, { x: 0.5, y: feetY });
    const s = an.push(t, { ...pose, slot: 'near1', court }, rallyLive);
    if (s) out.push(s);
  }
  return out;
}

const smash = (t: number): ArmPose => ({ phi: sweep(t, 1, 0.25, 100, -100), reach: 0.6 });
const clear = (t: number): ArmPose => ({ phi: sweep(t, 1, 0.3, 100, -40), reach: 0.6 });
const netTouch = (t: number): ArmPose => ({ phi: sweep(t, 1, 0.12, 150, 110), reach: 0.6 });

describe('geometry', () => {
  it('maps image corners onto the court and back', () => {
    const corners = [{ x: 0.3, y: 0.3 }, { x: 0.7, y: 0.3 }, { x: 0.95, y: 0.9 }, { x: 0.05, y: 0.9 }];
    const h = courtHomography(corners)!;
    const p = applyH(h.toCourt, corners[2]);
    expect(p.x).toBeCloseTo(6.1, 5);
    expect(p.y).toBeCloseTo(13.4, 5);
    const back = applyH(h.toImage, { x: 3.05, y: NET_Y });
    expect(applyH(h.toCourt, back).y).toBeCloseTo(NET_Y, 5);
  });
});

describe('stroke detection', () => {
  it('finds nothing while the player just stands', () => {
    expect(runSwing(() => ({ phi: 150, reach: 0.6 }), 0.9)).toHaveLength(0);
  });

  it('classifies a fast overhead with a steep follow-through as a smash', () => {
    const [s, ...rest] = runSwing(smash, 0.9);
    expect(rest).toHaveLength(0);
    expect(s.category).toBe('overhead');
    expect(s.type).toBe('smash');
    expect(s.side).toBe('forehand');
    expect(s.zone).toBe('rear');
    expect(Math.abs(s.t - 1.125)).toBeLessThan(0.08);
  });

  it('classifies an overhead without the steep follow-through as a clear', () => {
    const [s] = runSwing(clear, 0.9);
    expect(s.type).toBe('clear');
  });

  it('classifies a gentle underarm touch in the forecourt as a net shot', () => {
    const [s] = runSwing(netTouch, 0.58);
    expect(s.category).toBe('under');
    expect(s.zone).toBe('front');
    expect(s.type).toBe('net-shot');
  });

  it('treats the first underarm stroke from a standing start as a serve', () => {
    const [s] = runSwing(netTouch, 0.8, false);
    expect(s.type).toBe('serve-low');
  });
});

describe('coaching rules', () => {
  const byRule = (s: RawStroke) => Object.fromEntries(evaluateStroke(s).map((f) => [f.rule, f.ok]));

  it('passes arm extension on a straight-arm overhead and fails a bent one', () => {
    expect(byRule(runSwing(smash, 0.9)[0]).reach).toBe(true);
    const bent = (t: number): ArmPose => ({ ...smash(t), reach: 0.45, bend: 0.25 });
    expect(byRule(runSwing(bent, 0.9)[0]).reach).toBe(false);
  });

  it('flags the non-racket arm hanging down during an overhead', () => {
    expect(byRule(runSwing(smash, 0.9)[0])['balance-arm']).toBe(false);
  });

  it('flags a straight-legged net shot', () => {
    expect(byRule(runSwing(netTouch, 0.58)[0]).lunge).toBe(false);
  });
});

describe('session', () => {
  const setup: SessionSetup = {
    mode: 'practice', format: 'singles', usNames: ['A'], themNames: ['B'], usHands: ['R'], voice: false, model: 'lite',
  };

  it('assigns strokes to teams by court half and closes the rally after a pause', () => {
    const session = new Session(setup);
    const tracker = new Tracker(H.toCourt, 'singles');
    const strokes: StrokeEvent[] = [];
    let ended = 0;
    session.onStroke = (s) => strokes.push(s);
    session.onRallyEnd = () => ended++;
    for (let i = 0; i < 9 * FPS; i++) {
      const t = i / FPS;
      const poses: RawPose[] = [
        figure(0.5, 0.9, 0.25, { phi: sweep(t, 1, 0.3, 100, -40), reach: 0.6 }),
        figure(0.5, 0.2, 0.12, { phi: sweep(t, 2.2, 0.25, 100, -100), reach: 0.6 }),
        // A spectator standing well off the side of the court is ignored.
        figure(1.4, 0.7, 0.25, { phi: sweep(t, 1.5, 0.25, 100, -100), reach: 0.6 }),
      ];
      session.onFrame(t, tracker.update(poses, t));
    }
    expect(strokes.map((s) => [s.team, s.slot])).toEqual([['us', 'near1'], ['them', 'far1']]);
    expect(strokes[0].feedback.length).toBeGreaterThan(0);
    expect(strokes[1].feedback).toHaveLength(0);
    expect(ended).toBe(1);
    expect(session.rallies[0].shots).toBe(2);
    // Our player stood upright with the racket down when the opponent hit.
    expect(session.feedback.find((f) => f.rule === 'ready')?.ok).toBe(false);

    session.swapEnds();
    expect(session.teamOf('far1')).toBe('us');
  });
});

describe('scoring', () => {
  it('plays a game to 21 and needs a two-point lead', () => {
    const sb = new Scoreboard('singles');
    for (let i = 0; i < 20; i++) { sb.rallyWon('us'); sb.rallyWon('them'); }
    expect(sb.state.points).toEqual({ us: 20, them: 20 });
    expect(sb.rallyWon('us').gameWon).toBeNull();
    expect(sb.rallyWon('us').gameWon).toBe('us');
    expect(sb.state.games.us).toBe(1);
    expect(sb.state.finishedGames[0]).toEqual({ us: 22, them: 20 });
  });

  it('caps a game at 30', () => {
    const sb = new Scoreboard('singles');
    for (let i = 0; i < 29; i++) { sb.rallyWon('us'); sb.rallyWon('them'); }
    expect(sb.rallyWon('them').gameWon).toBe('them');
  });

  it('awards the match after two games and supports undo', () => {
    const sb = new Scoreboard('singles');
    for (let i = 0; i < 41; i++) sb.rallyWon('us');
    expect(sb.state.matchWinner).toBeNull();
    expect(sb.rallyWon('us').matchWon).toBe('us');
    sb.undo();
    expect(sb.state.matchWinner).toBeNull();
    expect(sb.state.points.us).toBe(20);
  });

  it('rotates the doubles server correctly', () => {
    const sb = new Scoreboard('doubles', 'us');
    expect([sb.serviceCourt, sb.serverIndex]).toEqual(['right', 0]);
    sb.rallyWon('us'); // same server, now from the left
    expect([sb.state.server, sb.serviceCourt, sb.serverIndex]).toEqual(['us', 'left', 0]);
    sb.rallyWon('them'); // 1-1: their left-court player serves
    expect([sb.state.server, sb.serviceCourt, sb.serverIndex]).toEqual(['them', 'left', 1]);
    sb.rallyWon('us'); // 2-1: we serve from the right; our player 1 is standing there
    expect([sb.state.server, sb.serviceCourt, sb.serverIndex]).toEqual(['us', 'right', 1]);
  });
});

describe('stepping rules', () => {
  const rule = (id: string) => RULES.find((r) => r.id === id)!;
  /** A net shot with the feet placed as given (metres, hips at 0, feet 0.9 below when standing). */
  const shot = (feet: { l: [number, number, number]; r: [number, number, number] }, hand: 'R' | 'L' = 'R') => {
    const w = figure(0.5, 0.9, 0.25, { phi: 90, reach: 0.6 }).world.map((p) => ({ ...p }));
    w[27] = { x: feet.l[0], y: feet.l[1], z: feet.l[2] }; w[28] = { x: feet.r[0], y: feet.r[1], z: feet.r[2] };
    w[25] = { x: feet.l[0] / 2 - 0.05, y: feet.l[1] / 2, z: feet.l[2] / 2 }; w[26] = { x: feet.r[0] / 2 + 0.05, y: feet.r[1] / 2, z: feet.r[2] / 2 };
    const sample = { t: 1, w } as unknown as Sample;
    return { type: 'net-shot', zone: 'front', hand, window: { peakT: 1, samples: [sample] } } as unknown as RawStroke;
  };
  it('tells a step from a reach, a dive and the wrong foot', () => {
    const lunge = shot({ l: [-0.1, 0.85, 0.3], r: [0.2, 0.75, -0.6] });
    expect(rule('step').check(lunge)).toBe(true);
    expect(rule('balance').check(lunge)).toBe(true);
    expect(rule('racket-foot').check(lunge)).toBe(true);
    expect(rule('racket-foot').check(shot({ l: [-0.1, 0.85, 0.3], r: [0.2, 0.75, -0.6] }, 'L'))).toBe(false);
    const reach = shot({ l: [-0.1, 0.9, 0], r: [0.1, 0.9, 0] });
    expect(rule('step').check(reach)).toBe(false);
    expect(rule('racket-foot').check(reach)).toBeNull();
    const dive = shot({ l: [-0.3, 0.25, 0.9], r: [0.3, 0.3, -0.9] });
    expect(rule('balance').check(dive)).toBe(false);
  });
});

