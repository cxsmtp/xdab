import { detectCourt, type CourtDetection } from '@xdab/shared';

/** Runs the court detector on the current video frame (downscaled for speed). */
const canvas = document.createElement('canvas');
const WIDTH = 480;

export function findCourt(video: HTMLVideoElement): CourtDetection | null {
  if (video.readyState < 2 || !video.videoWidth) return null;
  canvas.width = WIDTH;
  canvas.height = Math.round((WIDTH * video.videoHeight) / video.videoWidth);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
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
