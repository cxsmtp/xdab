/// <reference lib="webworker" />
import type { Turn } from '../frame';
import { ShuttleEye } from './core';

/**
 * Watches the camera for the shuttle off the main thread, so every frame is seen even
 * while the page is busy reading poses. Times are sent back as wall-clock milliseconds.
 */
let turn: Turn = 0;
let running = true;

self.onmessage = async (e: MessageEvent) => {
  const m = e.data as { type: string; readable?: ReadableStream<VideoFrame>; turn?: Turn };
  if (m.type === 'turn') turn = m.turn ?? 0;
  if (m.type === 'stop') running = false;
  if (m.type !== 'start' || !m.readable) return;
  turn = m.turn ?? 0;
  const eye = new ShuttleEye();
  const reader = m.readable.getReader();
  // Frames carry exact capture times; the first one ties them to the wall clock.
  let base: number | null = null;
  let sinceStats = 0;
  let spent = 0, count = 0;
  while (running) {
    const { value: frame, done } = await reader.read();
    if (done || !frame) break;
    try {
      const now = performance.timeOrigin + performance.now();
      const ts = frame.timestamp / 1000;
      if (base === null || Math.abs(base + ts - now) > 500) base = now - ts;
      const t0 = performance.now();
      const flights = await eye.pushFrame(frame, turn, (base + ts) / 1000);
      spent += performance.now() - t0; count++;
      const dots = eye.dots();
      if (flights.length || dots.length || ++sinceStats >= 45) {
        sinceStats = 0;
        (self as DedicatedWorkerGlobalScope).postMessage({ flights, dots, width: eye.width, height: eye.height, stats: { ...eye.stats(), path: eye.path, ms: count ? Math.round((10 * spent) / count) / 10 : 0 } });
      }
    } finally {
      frame.close();
    }
  }
  void reader.cancel().catch(() => {});
};
