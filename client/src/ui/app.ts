import type { Pt, SessionSetup } from '@xdab/shared';
import { turnedSize, type Turn } from '../frame';

export type Screen = 'setup' | 'calibrate' | 'live' | 'summary' | 'account' | 'coach';

export interface App {
  root: HTMLElement;
  video: HTMLVideoElement;
  setup: SessionSetup;
  source: 'camera' | 'file';
  stream: MediaStream | null;
  /** What the court-check screen learned about this phone (cameras, how long the court took), saved with the session. */
  diag?: Record<string, unknown>;
  corners: Pt[];
  /** How far the picture is turned so that players stand upright (see frame.ts). */
  turn: Turn;
  /** The player this session is recorded for, when it is not the signed-in person. */
  forPlayer: { id: string; name: string } | null;
  go(screen: Screen, data?: unknown): void;
  /** Stop the camera / release the video file. */
  releaseMedia(): void;
}

export const DEFAULT_CORNERS: Pt[] = [
  { x: 0.33, y: 0.4 },
  { x: 0.67, y: 0.4 },
  { x: 0.96, y: 0.93 },
  { x: 0.04, y: 0.93 },
];

/**
 * A box that holds the video at its true aspect ratio, as large as fits, so
 * overlays positioned in percentages line up with the picture exactly.
 */
export function createStage(video: HTMLVideoElement, getTurn: () => Turn = () => 0) {
  const frame = document.createElement('div');
  frame.className = 'frame';
  frame.append(video);
  const el = document.createElement('div');
  el.className = 'stage';
  el.append(frame);
  const fit = () => {
    const turn = getTurn();
    const { width: vw, height: vh } = turnedSize(video, turn);
    const scale = Math.min(el.clientWidth / vw, el.clientHeight / vh);
    const fw = Math.floor(vw * scale), fh = Math.floor(vh * scale);
    frame.style.width = `${fw}px`;
    frame.style.height = `${fh}px`;
    // The video element itself is turned inside the box; overlays stay in the box's own coordinates.
    const sideways = turn % 180 !== 0;
    Object.assign(video.style, {
      position: 'absolute', left: '50%', top: '50%',
      width: `${sideways ? fh : fw}px`, height: `${sideways ? fw : fh}px`,
      transform: `translate(-50%, -50%) rotate(${turn}deg)`,
    });
  };
  const ro = new ResizeObserver(fit);
  ro.observe(el);
  video.addEventListener('loadedmetadata', fit);
  video.addEventListener('resize', fit);
  return {
    el, frame, fit,
    dispose() {
      ro.disconnect();
      video.removeEventListener('loadedmetadata', fit);
      video.removeEventListener('resize', fit);
      video.removeAttribute('style');
    },
  };
}
