import { applyH, COURT_L, COURT_W, NET_Y, type Homography } from '@xdab/shared';
import type { Pt } from '@xdab/shared';

/** Court markings as line segments in court metres; the net is listed first. */
export const COURT_LINES: [Pt, Pt][] = (() => {
  const seg = (x1: number, y1: number, x2: number, y2: number): [Pt, Pt] => [{ x: x1, y: y1 }, { x: x2, y: y2 }];
  const ssl = 1.98, side = 0.46, back = 0.76;
  return [
    seg(0, NET_Y, COURT_W, NET_Y),
    seg(0, 0, COURT_W, 0), seg(COURT_W, 0, COURT_W, COURT_L), seg(COURT_W, COURT_L, 0, COURT_L), seg(0, COURT_L, 0, 0),
    seg(side, 0, side, COURT_L), seg(COURT_W - side, 0, COURT_W - side, COURT_L),
    seg(0, back, COURT_W, back), seg(0, COURT_L - back, COURT_W, COURT_L - back),
    seg(0, NET_Y - ssl, COURT_W, NET_Y - ssl), seg(0, NET_Y + ssl, COURT_W, NET_Y + ssl),
    seg(COURT_W / 2, 0, COURT_W / 2, NET_Y - ssl), seg(COURT_W / 2, NET_Y + ssl, COURT_W / 2, COURT_L),
  ];
})();

export const projectLines = (toImage: Homography): [Pt, Pt][] =>
  COURT_LINES.map(([a, b]) => [applyH(toImage, a), applyH(toImage, b)]);
