import { describe, expect, it } from 'vitest';
import { applyH, COURT_L, COURT_W, courtHomography } from '../src/geometry';
import { detectCourt, type CourtDetection, type Frame } from '../src/vision/courtDetect';
import { evaluate, makeNegative, makeScene, renderScene, type NegativeKind, type Scene, type SceneKind } from './courtSynth';

/** A caller auto-accepts detections at or above this confidence. */
const ACCEPT = 0.6;
/** "Correct": every visible court point within 2 % of the frame size of its true position. */
const IMG_TOL = 0.02;
/** A "false accept" is an accepted detection that is off by more than 3 % of the frame. */
const FALSE_TOL = 0.03;

interface Tally {
  n: number;
  correct: number;
  accepted: number;
  falseAccepts: number;
  nulls: number;
  imgErrs: number[];
  metreErrs: number[];
  ms: number;
  notes: string[];
}

/** Let vitest's worker talk to the main process between (slow, synchronous) scene renders. */
const breathe = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function run(kind: SceneKind, seeds: number[], allowRotated = false): Promise<Tally> {
  const t: Tally = { n: seeds.length, correct: 0, accepted: 0, falseAccepts: 0, nulls: 0, imgErrs: [], metreErrs: [], ms: 0, notes: [] };
  for (const seed of seeds) {
    await breathe();
    const scene = makeScene(kind, seed);
    const t0 = Date.now();
    const det = detectCourt(scene.frame);
    t.ms += Date.now() - t0;
    if (!det) {
      t.nulls++;
      t.notes.push(`${seed}: null`);
      continue;
    }
    const e = evaluate(det.corners, scene, allowRotated);
    const good = e.img < IMG_TOL;
    if (good) {
      t.correct++;
      t.imgErrs.push(e.img);
      t.metreErrs.push(e.metresMean);
      if (det.confidence >= ACCEPT) t.accepted++;
    } else {
      t.notes.push(`${seed}: img ${e.img.toFixed(3)} conf ${det.confidence.toFixed(2)}`);
      if (det.confidence >= ACCEPT && e.img > FALSE_TOL) t.falseAccepts++;
    }
  }
  return t;
}

const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : NaN);
const seeds = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i);
const summary = (kind: string, t: Tally) =>
  `${kind}: correct ${t.correct}/${t.n}, accepted ${t.accepted}, false accepts ${t.falseAccepts}, null ${t.nulls}, ` +
  `median img err ${median(t.imgErrs).toFixed(4)}, median mean court err ${median(t.metreErrs).toFixed(3)} m, ` +
  `${(t.ms / t.n).toFixed(0)} ms/frame${t.notes.length ? ' | ' + t.notes.join('; ') : ''}`;

/** Scenes per class. Kept small because rendering is slow; wider runs are quoted in the notes below. */
const N = 6;

/**
 * Scenario classes with the floor each one must reach on N seeded scenes. The floors are what
 * the detector actually achieves on these seeds (each test logs its numbers), not aspirations.
 * On 50 held-out seeds per class (301-350, not run here, final code) the results were:
 * behind, side, endToEnd, otherLines, players, yellowOnBlue, portrait 50/50 correct and accepted;
 * partial, hd, sideBySide 49/50 (partial and hd each with one confident error of 2 % of the frame);
 * diagonal 48/50 (2 null); behindLow 47/50 correct, 45 accepted; degraded 44/50 correct,
 * 40 accepted, 5 null. No class had more than one confident error in 50.
 */
const CLASSES: { kind: SceneKind; minCorrect: number; minAccepted: number; rotated?: boolean }[] = [
  { kind: 'behind', minCorrect: N, minAccepted: N },
  // Seed 6 (camera 1.26 m high, far half hidden behind the net mesh) puts the far baseline about
  // 5 px too high; its confidence (0.50) is below the accept threshold, so it is not a false accept.
  { kind: 'behindLow', minCorrect: N - 1, minAccepted: N - 1 },
  { kind: 'partial', minCorrect: N, minAccepted: N },
  { kind: 'diagonal', minCorrect: N, minAccepted: N },
  { kind: 'side', minCorrect: N, minAccepted: N, rotated: true },
  { kind: 'sideBySide', minCorrect: N, minAccepted: N },
  { kind: 'endToEnd', minCorrect: N, minAccepted: N },
  { kind: 'otherLines', minCorrect: N, minAccepted: N },
  { kind: 'players', minCorrect: N, minAccepted: N },
  { kind: 'degraded', minCorrect: N, minAccepted: N },
  { kind: 'yellowOnBlue', minCorrect: N, minAccepted: N },
  { kind: 'portrait', minCorrect: N, minAccepted: N },
  { kind: 'hd', minCorrect: N, minAccepted: N },
];

describe('detectCourt: synthetic scenes', () => {
  for (const c of CLASSES) {
    it(`${c.kind}: finds the court in seeded random scenes`, { timeout: 120_000 }, async () => {
      const t = await run(c.kind, seeds(N), c.rotated);
      console.log(summary(c.kind, t));
      expect(t.falseAccepts).toBe(0);
      expect(t.correct).toBeGreaterThanOrEqual(c.minCorrect);
      expect(t.accepted).toBeGreaterThanOrEqual(c.minAccepted);
      // Accuracy of the correct ones: well under 1 % of the frame, a few cm on the court.
      expect(median(t.imgErrs)).toBeLessThan(0.006);
      expect(median(t.metreErrs)).toBeLessThan(0.08);
    });
  }
});

describe('detectCourt: output conventions', () => {
  const scene = renderScene({ width: 640, height: 360, cam: { pos: [3.4, 18.2, 2.6], lookAt: [3.05, 7], hfov: 68 }, noise: 2, seed: 5 });
  const det = detectCourt(scene.frame) as CourtDetection;

  it('returns far-left, far-right, near-right, near-left in normalised coordinates', () => {
    expect(det).not.toBeNull();
    const [fl, fr, nr, nl] = det.corners;
    expect(fl.y).toBeLessThan(nl.y);
    expect(fr.y).toBeLessThan(nr.y);
    expect(fl.x).toBeLessThan(fr.x);
    expect(nl.x).toBeLessThan(nr.x);
    for (let k = 0; k < 4; k++) {
      expect(Math.abs(det.corners[k].x - scene.corners[k].x)).toBeLessThan(0.006);
      expect(Math.abs(det.corners[k].y - scene.corners[k].y)).toBeLessThan(0.006);
    }
    expect(det.confidence).toBeGreaterThan(0.8);
    expect(det.confidence).toBeLessThanOrEqual(1);
    expect(det.visible).toBeGreaterThan(0.95);
  });

  it('feeds courtHomography directly', () => {
    const H = courtHomography(det.corners)!;
    const nearLeft = applyH(H.toCourt, det.corners[3]);
    expect(nearLeft.x).toBeCloseTo(0, 5);
    expect(nearLeft.y).toBeCloseTo(COURT_L, 5);
    // The true image position of the court centre maps to the court centre within 10 cm.
    const centre = applyH(H.toCourt, applyH(courtHomography(scene.corners)!.toImage, { x: COURT_W / 2, y: COURT_L / 2 }));
    expect(Math.hypot(centre.x - COURT_W / 2, centre.y - COURT_L / 2)).toBeLessThan(0.1);
  });

  it('is deterministic', () => {
    expect(detectCourt(scene.frame)).toEqual(det);
  });

  it('reports partial visibility and corners outside the frame', () => {
    const s = renderScene({ width: 640, height: 360, cam: { pos: [3.05, 14.6, 2.0], lookAt: [3.05, 7], hfov: 60 }, noise: 2, seed: 2 });
    const d = detectCourt(s.frame) as CourtDetection;
    expect(d).not.toBeNull();
    expect(d.visible).toBeGreaterThan(0.5);
    expect(d.visible).toBeLessThan(0.9);
    expect(d.corners[2].y).toBeGreaterThan(1);
    expect(d.corners[3].y).toBeGreaterThan(1);
    expect(evaluate(d.corners, s).img).toBeLessThan(IMG_TOL);
  });

  it('picks the nearest court when a farther one is fully visible too', () => {
    const s = renderScene({
      width: 640, height: 360, cam: { pos: [3.05, 17.5, 3.5], lookAt: [3.05, 4], hfov: 70 }, noise: 2, seed: 3,
      courts: [{ dx: 0, dy: -15.6 }, { dx: 7.6, dy: 0 }, { dx: -7.6, dy: 0 }], hall: [-11, -20, 17, 22],
    });
    const d = detectCourt(s.frame) as CourtDetection;
    expect(d).not.toBeNull();
    expect(evaluate(d.corners, s).img).toBeLessThan(IMG_TOL);
  });
});

describe('detectCourt: no court', () => {
  const blank = (w: number, h: number, v: number): Frame => ({ data: new Uint8ClampedArray(w * h * 4).fill(v), width: w, height: h });

  it('returns null for blank and tiny frames', () => {
    expect(detectCourt(blank(640, 360, 90))).toBeNull();
    expect(detectCourt(blank(16, 16, 200))).toBeNull();
    expect(detectCourt(blank(1, 1, 0))).toBeNull();
  });

  const expectations: { kind: NegativeKind; maxNonNull: number }[] = [
    { kind: 'empty', maxNonNull: 0 },
    { kind: 'noise', maxNonNull: 0 },
    { kind: 'colouredLines', maxNonNull: 1 },
    { kind: 'randomWhiteLines', maxNonNull: 2 },
    // Evenly spaced white rungs between two white rails look a lot like a court: the detector
    // often returns something, but never with enough confidence to be auto-accepted.
    { kind: 'ladder', maxNonNull: 10 },
  ];
  for (const e of expectations) {
    it(`${e.kind}: never auto-accepts a court that is not there`, { timeout: 120_000 }, async () => {
      let nonNull = 0, maxConf = 0;
      for (const seed of seeds(N)) {
        await breathe();
        const d = detectCourt(makeNegative(e.kind, seed).frame);
        if (d) {
          nonNull++;
          maxConf = Math.max(maxConf, d.confidence);
        }
      }
      console.log(`negative ${e.kind}: non-null ${nonNull}/${N}, highest confidence ${maxConf.toFixed(2)}`);
      expect(maxConf).toBeLessThan(ACCEPT);
      expect(nonNull).toBeLessThanOrEqual(e.maxNonNull);
    });
  }
});

/**
 * Harder conditions. What is asserted here is the measured behaviour, including the weak spots,
 * so a regression (or an improvement that should tighten the numbers) is visible.
 */
describe('detectCourt: hard conditions (measured limits)', () => {
  const HARD: { kind: SceneKind; minCorrect: number; maxFalseAccepts: number }[] = [
    // Another sport's court painted in the same colour as the badminton lines.
    { kind: 'whiteClutter', minCorrect: N, maxFalseAccepts: 0 },
    { kind: 'glare', minCorrect: N, maxFalseAccepts: 0 },
    { kind: 'wide', minCorrect: N, maxFalseAccepts: 0 },
    // 3 % barrel distortion: still found, but about 0.6 % of the frame off instead of 0.1 %.
    { kind: 'distortMild', minCorrect: N, maxFalseAccepts: 0 },
    // KNOWN LIMITATION. Fisheye-like distortion (about 20 % at the frame corners): lines are
    // curves, the straight-line model fits the middle of the picture and is 2-8 % of the frame
    // off elsewhere, and confidence stays high. Undistort such footage before calling detectCourt.
    { kind: 'distortStrong', minCorrect: 2, maxFalseAccepts: 3 },
  ];
  for (const c of HARD) {
    it(`${c.kind}`, { timeout: 120_000 }, async () => {
      const t = await run(c.kind, seeds(N));
      console.log(summary(c.kind, t));
      expect(t.correct).toBeGreaterThanOrEqual(c.minCorrect);
      expect(t.falseAccepts).toBeLessThanOrEqual(c.maxFalseAccepts);
    });
  }
});

describe('detectCourt: speed', () => {
  it('runs in well under 300 ms per frame in node', { timeout: 120_000 }, () => {
    const scenes: Scene[] = [makeScene('behind', 3), makeScene('sideBySide', 4), makeScene('otherLines', 5), makeScene('hd', 6)];
    for (const s of scenes) detectCourt(s.frame); // warm up the JIT
    const t0 = Date.now();
    const reps = 5;
    for (let i = 0; i < reps; i++) for (const s of scenes) detectCourt(s.frame);
    const per = (Date.now() - t0) / (reps * scenes.length);
    console.log(`speed: ${per.toFixed(1)} ms per frame (mean over ${scenes.length} scenes)`);
    expect(per).toBeLessThan(200);
  });
});
