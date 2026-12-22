import { detectCourt, type CourtDetection } from '@xdab/shared';
import { currentFrame, type Turn } from './frame';

/** Runs the court detector on the current video frame (downscaled for speed). */
const canvas = document.createElement('canvas');
const WIDTH = 480;

export function findCourt(video: HTMLVideoElement, turn: Turn = 0): CourtDetection | null {
  if (video.readyState < 2 || !video.videoWidth) return null;
  const frame = currentFrame(video, turn);
  canvas.width = WIDTH;
  canvas.height = Math.round((WIDTH * frame.height) / frame.width);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(frame.src, 0, 0, canvas.width, canvas.height);
  try {
    return detectCourt(ctx.getImageData(0, 0, canvas.width, canvas.height));
  } catch {
    return null;
  }
}

/** Confidence above which a detection is used without asking the user. */
export const AUTO_ACCEPT = 0.6;
/** One number to compare camera views: a confident fit that shows more of the court wins. */
export const viewScore = (d: CourtDetection | null) => (d ? d.confidence * (0.5 + 0.5 * d.visible) : 0);
