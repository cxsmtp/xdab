import { CFG } from '../config';

/** One shuttle hit heard by the microphone. */
export interface Hit {
  /** Time of the hit in seconds, on the clock passed to `HitDetector.push`. */
  t: number;
  /** How far the click stood out from the background just before it (a ratio, 1 = not at all). */
  contrast: number;
  /** Loudness of the click itself in decibels relative to full scale (0 = as loud as the mic can record). */
  level: number;
}

/** Second-order filter section (direct form 1). */
class Biquad {
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  private constructor(private b0: number, private b1: number, private b2: number, private a1: number, private a2: number) {}

  static pass(kind: 'high' | 'low', freq: number, sampleRate: number): Biquad {
    const w = (2 * Math.PI * Math.min(freq, sampleRate * 0.45)) / sampleRate;
    const cos = Math.cos(w), alpha = Math.sin(w) / Math.SQRT2;
    const a0 = 1 + alpha;
    const k = kind === 'high' ? (1 + cos) / 2 : (1 - cos) / 2;
    return new Biquad(k / a0, ((kind === 'high' ? -2 : 2) * k) / a0, k / a0, (-2 * cos) / a0, (1 - alpha) / a0);
  }

  step(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

/**
 * Hears shuttle hits in a stream of microphone samples.
 *
 * A racket striking a shuttle makes a very short, sharp click with most of its
 * energy well above speech and footsteps. So the detector keeps only that band,
 * measures its loudness in 5 ms steps, and reports a hit when the loudness
 * jumps far above what it was over the previous third of a second. Nothing is
 * learned: it is a filter, a running median and a threshold.
 */
export class HitDetector {
  private filters: Biquad[];
  private hop: number;
  private acc = 0;
  private n = 0;
  private samples = 0;
  /** Recent step energies, oldest first, used for the background level. */
  private history: number[] = [];
  private prev = 0;
  private candidate: Hit | null = null;
  private candidateEnds = 0;
  private lastHitT = -10;
  private lastContrast = 0;
  /** Time of the first sample of the current stream. */
  private t0: number | null = null;

  constructor(private sampleRate: number) {
    const c = CFG.audio;
    this.filters = [
      Biquad.pass('high', c.bandLow, sampleRate), Biquad.pass('high', c.bandLow, sampleRate),
      Biquad.pass('low', c.bandHigh, sampleRate),
    ];
    this.hop = Math.max(1, Math.round(sampleRate * c.step));
  }

  /**
   * Feed the next block of samples (-1..1). `t` is the time of the block's
   * first sample; hits are returned on the same clock.
   */
  push(block: Float32Array, t: number): Hit[] {
    const c = CFG.audio;
    // The caller's clock jitters (it is read when a block happens to be delivered), while samples
    // arrive at an exact rate. So time is counted in samples and only nudged towards the caller's
    // clock; a real jump (a seek in a video, a long gap) starts afresh.
    const expected = this.t0 === null ? null : this.t0 + this.samples / this.sampleRate;
    if (expected === null || Math.abs(t - expected) > c.clockJump) {
      this.t0 = t; this.samples = 0; this.acc = 0; this.n = 0; this.history = []; this.candidate = null; this.prev = 0;
    } else this.t0! += 0.1 * (t - expected);
    const out: Hit[] = [];
    for (let i = 0; i < block.length; i++) {
      let y = block[i];
      for (const f of this.filters) y = f.step(y);
      this.acc += y * y;
      this.samples++;
      if (++this.n < this.hop) continue;

      const e = Math.sqrt(this.acc / this.n);
      this.acc = 0; this.n = 0;
      const now = this.t0! + this.samples / this.sampleRate;
      // Two steps together cover a click that straddles a step boundary.
      const loud = Math.max(e, this.prev);
      this.prev = e;
      const base = this.background();
      this.history.push(e);
      if (this.history.length > c.backgroundSteps) this.history.shift();
      if (base === null) continue;

      const contrast = loud / (base + c.floor);
      if (this.candidate) {
        if (contrast > this.candidate.contrast) this.candidate = { t: now - c.step, contrast, level: toDb(loud) };
        if (now >= this.candidateEnds) {
          out.push(this.candidate);
          this.lastHitT = this.candidate.t;
          this.lastContrast = this.candidate.contrast;
          this.candidate = null;
        }
      } else if (
        contrast >= c.weakContrast && toDb(loud) >= c.minLevel &&
        // A faint click must not shut out a real hit that follows straight after it.
        (now - this.lastHitT >= c.minGap || (contrast >= c.minContrast && contrast >= 2 * this.lastContrast))
      ) {
        this.candidate = { t: now - c.step, contrast, level: toDb(loud) };
        this.candidateEnds = now + c.peakWindow;
      }
    }
    return out;
  }

  /** Median loudness before the newest few steps (so a click does not raise its own baseline). */
  private background(): number | null {
    const usable = this.history.length - 4;
    if (usable < 20) return null;
    const a = this.history.slice(0, usable).sort((p, q) => p - q);
    return a[a.length >> 1];
  }
}

const toDb = (rms: number) => 20 * Math.log10(Math.max(rms, 1e-6));
