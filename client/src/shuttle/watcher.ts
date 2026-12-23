import type { Flight } from '@xdab/shared';
import type { Turn } from '../frame';
import { ShuttleEye, type EyeStats } from './core';

export interface ShuttleWatcher {
  /** 'background' sees every camera frame; 'page' only sees frames the page has time for. */
  readonly mode: 'background' | 'page' | 'off';
  setTurn(turn: Turn): void;
  /** For 'page' mode: call on every video frame with that frame's time. */
  frame(video: HTMLVideoElement, t: number): void;
  stop(): void;
  stats(): EyeStats;
}

type OnFlight = (f: Flight, width: number, height: number) => void;
/** The shuttle's place right now, as shares of the picture. */
export type OnDots = (dots: { id: number; x: number; y: number }[]) => void;
type Processor = new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => { readable: ReadableStream<VideoFrame> };

/**
 * Starts following the shuttle. With a live camera in a browser that allows it, the frames
 * go to a background worker. Flight times there are wall-clock; `toClock` turns them into
 * the page's clock (seconds). Otherwise frames are read on the page as they are drawn.
 */
export function watchShuttle(stream: MediaStream | null, turn: Turn, onFlight: OnFlight, onDots: OnDots = () => {}): ShuttleWatcher {
  const P = (window as unknown as { MediaStreamTrackProcessor?: Processor }).MediaStreamTrackProcessor;
  const track = stream?.getVideoTracks()[0];
  if (P && track && typeof Worker !== 'undefined') {
    try {
      const clone = track.clone();
      const readable = new P({ track: clone, maxBufferSize: 2 }).readable // never fall behind: old frames are dropped, not queued;
      const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      let stats: EyeStats = { frames: 0, fps: 0, cands: 0 };
      worker.onmessage = (e: MessageEvent<{ flights: Flight[]; width: number; height: number; stats?: EyeStats; dots?: { id: number; x: number; y: number }[] }>) => {
        if (e.data.stats) stats = e.data.stats;
        for (const f of e.data.flights) {
          // Wall-clock seconds to the page's own clock.
          const shift = performance.timeOrigin / 1000;
          // Flights that split from one another share their first points: copy, so each is shifted once.
          f.points = f.points.map((p) => ({ ...p, t: p.t - shift }));
          onFlight(f, e.data.width, e.data.height);
        }
        if (e.data.dots?.length) onDots(e.data.dots.map((d) => ({ id: d.id, x: d.x / e.data.width, y: d.y / e.data.height })));
      };
      worker.onerror = (e) => console.warn('shuttle watcher:', e.message);
      worker.onmessageerror = () => console.warn('shuttle watcher: unreadable message');
      worker.postMessage({ type: 'start', readable, turn }, [readable as unknown as Transferable]);
      return {
        mode: 'background',
        setTurn: (t) => worker.postMessage({ type: 'turn', turn: t }),
        frame() {},
        stats: () => stats,
        stop() { worker.postMessage({ type: 'stop' }); clone.stop(); setTimeout(() => worker.terminate(), 300); },
      };
    } catch { /* fall through to reading frames on the page */ }
  }
  const eye = new ShuttleEye();
  let current = turn;
  return {
    mode: 'page',
    setTurn: (t) => (current = t),
    frame(video, t) {
      for (const f of eye.push(video, video.videoWidth, video.videoHeight, current, t)) onFlight(f, eye.width, eye.height);
      const dots = eye.dots();
      if (dots.length) onDots(dots.map((d) => ({ id: d.id, x: d.x / eye.width, y: d.y / eye.height })));
    },
    stop() {},
    stats: () => eye.stats(),
  };
}
