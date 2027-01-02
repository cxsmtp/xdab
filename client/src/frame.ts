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

/**
 * A camera picture only needs turning when the phone itself lies turned while the page has not
 * followed it (rotation locked). Then the controls are sideways for whoever looks at the phone too,
 * so the whole screen is laid the other way: the picture fills the glass again and the buttons read upright.
 */
export function layScreen(el: HTMLElement, turn: Turn): void {
  const rot = (360 - turn) % 360;
  const s = el.style;
  for (const k of ['top', 'left', 'right', 'bottom', 'width', 'height', 'transform', 'transformOrigin'] as const) s[k] = '';
  if (rot === 0) return;
  if (rot === 180) { s.transform = 'rotate(180deg)'; return; }
  s.right = 'auto'; s.bottom = 'auto';
  s.width = '100dvh'; s.height = '100dvw';
  s.transformOrigin = '0 0';
  if (rot === 90) { s.top = '0'; s.left = '100%'; s.transform = 'rotate(90deg)'; }
  else { s.top = '100%'; s.left = '0'; s.transform = 'rotate(-90deg)'; }
}

/** Where a touch falls inside an element (shares of its own width and height) when the screen is laid as above. */
export function touchShare(el: HTMLElement, clientX: number, clientY: number, turn: Turn): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  const u = (clientX - r.left) / r.width, v = (clientY - r.top) / r.height;
  const rot = (360 - turn) % 360;
  return rot === 90 ? { x: v, y: 1 - u } : rot === 270 ? { x: 1 - v, y: u } : rot === 180 ? { x: 1 - u, y: 1 - v } : { x: u, y: v };
}
