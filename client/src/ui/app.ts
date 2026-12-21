import type { Pt, SessionSetup } from '@xdab/shared';

export type Screen = 'setup' | 'calibrate' | 'live' | 'summary' | 'account' | 'coach';

export interface App {
  root: HTMLElement;
  video: HTMLVideoElement;
  setup: SessionSetup;
  source: 'camera' | 'file';
  stream: MediaStream | null;
  corners: Pt[];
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
export function createStage(video: HTMLVideoElement) {
  const frame = document.createElement('div');
  frame.className = 'frame';
  frame.append(video);
  const el = document.createElement('div');
  el.className = 'stage';
  el.append(frame);
  const fit = () => {
    const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
    const scale = Math.min(el.clientWidth / vw, el.clientHeight / vh);
    frame.style.width = `${Math.floor(vw * scale)}px`;
    frame.style.height = `${Math.floor(vh * scale)}px`;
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
    },
  };
}
