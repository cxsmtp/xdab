/** Quarter turns applied to the camera picture: 0 = as delivered, 90 = turned clockwise, and so on. */
export type Turn = 0 | 90 | 180 | 270;

export interface Frame {
  src: CanvasImageSource;
  width: number;
  height: number;
}

const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

export const loadTurn = (): Turn => {
  const v = Number(localStorage.getItem('xdab.turn'));
  return v === 90 || v === 180 || v === 270 ? v : 0;
};
export const saveTurn = (t: Turn) => localStorage.setItem('xdab.turn', String(t));
export const nextTurn = (t: Turn): Turn => ((t + 90) % 360) as Turn;

/** Size of the picture after turning. */
export function turnedSize(video: HTMLVideoElement, turn: Turn) {
  const w = video.videoWidth || 16, h = video.videoHeight || 9;
  return turn % 180 === 0 ? { width: w, height: h } : { width: h, height: w };
}

/**
 * The current video frame the right way up. Everything that reads pixels
 * (court finder, pose model) goes through this, so a phone lying on its side
 * with rotation locked still gives upright players.
 */
export function currentFrame(video: HTMLVideoElement, turn: Turn): Frame {
  const { width, height } = turnedSize(video, turn);
  if (turn === 0) return { src: video, width, height };
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  ctx.save();
  ctx.translate(width / 2, height / 2);
  ctx.rotate((turn * Math.PI) / 180);
  ctx.drawImage(video, -video.videoWidth / 2, -video.videoHeight / 2);
  ctx.restore();
  return { src: canvas, width, height };
}
