import { CFG, ShuttleTracker, type Flight } from '@xdab/shared';
import type { Turn } from '../frame';

const FULL = Uint8Array.from({ length: 256 }, (_, i) => i);
const LIMITED = Uint8Array.from({ length: 256 }, (_, i) => Math.max(0, Math.min(255, Math.round(((i - 16) * 255) / 219))));

export interface EyeStats { frames: number; fps: number; cands: number; path?: string; ms?: number }

/**
 * Turns pictures into shuttle flights. Shared by the page and the background worker:
 * draws each frame small and upright, makes it grey, and feeds the tracker.
 */
export class ShuttleEye {
  private canvas: OffscreenCanvas | HTMLCanvasElement;
  private ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  private tracker: ShuttleTracker | null = null;
  private gray = new Uint8Array(0);
  width = 0;
  height = 0;

  /** What the watcher managed: frames judged, frames a second, and candidates kept per frame. */
  stats(): EyeStats {
    const t = this.tracker;
    return { frames: t?.judged ?? 0, fps: t && t.framePace ? Math.round(10 / t.framePace) / 10 : 0, cands: t && t.judged ? Math.round((10 * t.keptTotal) / t.judged) / 10 : 0 };
  }

  constructor() {
    this.canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
  }

  /** `sw` x `sh` is the size of the source as delivered; `turn` stands it upright. */
  push(src: CanvasImageSource, sw: number, sh: number, turn: Turn, t: number): Flight[] {
    if (!sw || !sh) return [];
    const sideways = turn % 180 !== 0;
    const fw = sideways ? sh : sw, fh = sideways ? sw : sh;
    // The longer side is scaled to the width the tracker's pixel sizes assume.
    const scale = CFG.shuttle.width / Math.max(fw, fh);
    const w = Math.round(fw * scale), h = Math.round(fh * scale);
    if (w !== this.width || h !== this.height) {
      this.width = this.canvas.width = w;
      this.height = this.canvas.height = h;
      this.tracker = new ShuttleTracker(w, h);
      this.gray = new Uint8Array(w * h);
    }
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.translate(w / 2, h / 2);
    ctx.rotate((turn * Math.PI) / 180);
    ctx.drawImage(src, (-sw * scale) / 2, (-sh * scale) / 2, sw * scale, sh * scale);
    const px = ctx.getImageData(0, 0, w, h).data;
    const g = this.gray;
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (px[j] * 77 + px[j + 1] * 150 + px[j + 2] * 29) >> 8;
    return this.tracker!.push(g, t);
  }

  /** How frames were read: straight from the camera's own brightness data, or through a canvas. */
  path: 'direct' | 'canvas' | '' = '';
  private raw = new Uint8Array(0);
  private direct = true;

  /**
   * A camera frame in the worker. Cameras deliver brightness and colour separately, so the brightness
   * plane is taken as it is: no drawing, no colour conversion, several times quicker than a canvas.
   */
  async pushFrame(frame: VideoFrame, turn: Turn, t: number): Promise<Flight[]> {
    const fmt = frame.format ?? '';
    const vr = frame.visibleRect;
    const plain = !!vr && vr.width === frame.displayWidth && vr.height === frame.displayHeight && !(frame as unknown as { rotation?: number }).rotation && !(frame as unknown as { flip?: boolean }).flip;
    if (this.direct && plain && /^(I420|I420A|I422|I444|NV12|NV21)$/.test(fmt)) {
      try {
        const need = frame.allocationSize();
        if (this.raw.length < need) this.raw = new Uint8Array(need);
        const layout = await frame.copyTo(this.raw);
        const { offset, stride } = layout[0];
        const sw = vr!.width, sh = vr!.height;
        const sideways = turn % 180 !== 0;
        const fw = sideways ? sh : sw, fh = sideways ? sw : sh;
        const scale = CFG.shuttle.width / Math.max(fw, fh);
        const w = Math.round(fw * scale), h = Math.round(fh * scale);
        if (w !== this.width || h !== this.height) {
          this.width = this.canvas.width = w;
          this.height = this.canvas.height = h;
          this.tracker = new ShuttleTracker(w, h);
          this.gray = new Uint8Array(w * h);
        }
        // Cameras usually keep brightness within 16..235; stretch it to 0..255, as a canvas would.
        const lut = frame.colorSpace?.fullRange ? FULL : LIMITED;
        const g = this.gray, raw = this.raw, inv = 1 / scale;
        const mx = sw - 2, my = sh - 2;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            // Where this small-picture pixel comes from in the camera frame, for each way the phone is held.
            let u: number, v: number;
            if (turn === 0) { u = x * inv; v = y * inv; }
            else if (turn === 180) { u = sw - 1 - x * inv; v = sh - 1 - y * inv; }
            else if (turn === 90) { u = y * inv; v = sh - 1 - x * inv; }
            else { u = sw - 1 - y * inv; v = x * inv; }
            const ux = u < 0 ? 0 : u > mx ? mx : u | 0, vy = v < 0 ? 0 : v > my ? my : v | 0;
            const i = offset + vy * stride + ux;
            g[y * w + x] = lut[(raw[i] + raw[i + 1] + raw[i + stride] + raw[i + stride + 1] + 2) >> 2];
          }
        }
        this.path = 'direct';
        return this.tracker!.push(g, t);
      } catch {
        this.direct = false; // this phone will not hand its frames over this way: use the canvas from now on
      }
    }
    this.path = 'canvas';
    return this.push(frame, frame.displayWidth, frame.displayHeight, turn, t);
  }

  /** Where the shuttle is in the frame just pushed (pixels of the small upright picture). */
  dots(): { id: number; x: number; y: number }[] {
    return this.tracker?.current() ?? [];
  }
}
