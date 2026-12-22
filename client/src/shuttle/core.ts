import { CFG, ShuttleTracker, type Flight } from '@xdab/shared';
import type { Turn } from '../frame';

export interface EyeStats { frames: number; fps: number; cands: number }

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

  /** Where the shuttle is in the frame just pushed (pixels of the small upright picture). */
  dots(): { id: number; x: number; y: number }[] {
    return this.tracker?.current() ?? [];
  }
}
