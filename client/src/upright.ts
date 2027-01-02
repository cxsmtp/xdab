import type { Turn } from './frame';

/**
 * Which way up the phone really is, from its motion sensor. A phone lying on its side on a stand with
 * screen rotation locked (or inside another app's browser, which never rotates) keeps delivering an
 * upright-phone picture, so everyone in it lies sideways. The sensor says which quarter turn stands
 * the picture up again. Calls back whenever the answer changes; returns a function that stops it.
 */
export function watchUpright(onTurn: (turn: Turn) => void): () => void {
  let gx = 0, gy = 0, n = 0, last: Turn | null = null;
  const onMotion = (e: DeviceMotionEvent) => {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x == null || a.y == null) return;
    // Smoothed, so a knock on the stand changes nothing.
    gx += (a.x - gx) * 0.15; gy += (a.y - gy) * 0.15;
    if (++n < 12) return;
    // When the page itself has rotated with the phone, the browser already delivers an upright picture.
    const pageTurned = (screen.orientation?.angle ?? 0) !== 0;
    let turn: Turn;
    if (pageTurned) turn = 0;
    else {
      // Lying nearly flat: no telling which way is up; keep what there is.
      if (Math.hypot(gx, gy) < 5) return;
      // The reading points away from the ground, in the phone's own axes (x to the right of the screen, y to its top).
      // Up towards the right edge means the picture must be turned a quarter anticlockwise, and so on.
      if (Math.abs(gx) > Math.abs(gy) * 1.5) turn = gx > 0 ? 270 : 90;
      else if (Math.abs(gy) > Math.abs(gx) * 1.5) turn = gy > 0 ? 0 : 180;
      else return; // held at a slant: wait
    }
    if (turn !== last) { last = turn; onTurn(turn); }
  };
  window.addEventListener('devicemotion', onMotion);
  return () => window.removeEventListener('devicemotion', onMotion);
}

/**
 * The same question answered from the picture: people stand upright, so if the bodies the pose model
 * finds lie along the picture, it is sideways. Feed it each body's shoulder and hip midpoints (picture
 * shares, with the picture's width over height); it answers with the extra quarter turn needed, once sure.
 */
export class LyingCheck {
  private votes: Turn[] = [];
  add(shoulder: { x: number; y: number }, hip: { x: number; y: number }, aspect: number): Turn | null {
    const dx = (shoulder.x - hip.x) * aspect, dy = shoulder.y - hip.y;
    if (Math.hypot(dx, dy) < 0.015) return null;
    // Shoulders above hips is upright; shoulders to the right of hips means up is to the right.
    const vote: Turn = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? 0 : 180) : dx > 0 ? 270 : 90;
    this.votes.push(vote);
    if (this.votes.length > 60) this.votes.shift();
    if (this.votes.length < 24) return null;
    for (const t of [90, 270, 180] as Turn[]) if (this.votes.filter((v) => v === t).length >= 0.8 * this.votes.length) return t;
    return null;
  }
  reset() { this.votes = []; }
}
