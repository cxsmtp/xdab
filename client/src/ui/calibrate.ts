import { courtHomography } from '@xdab/shared';
import { saveCorners } from '../storage';
import { createStage, DEFAULT_CORNERS, type App } from './app';
import { projectLines } from './court';
import { h } from './dom';
import { warmEngine } from './live';

const NAMES = ['Far left corner', 'Far right corner', 'Near right corner', 'Near left corner'];

export function calibrateScreen(app: App) {
  const stage = createStage(app.video);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 1 1');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.classList.add('overlay');
  const status = h('span', { class: 'hint' }, 'Loading tracking…');
  const startBtn = h('button', { type: 'button', class: 'primary', disabled: true }, 'Start');

  const drawLines = () => {
    const H = courtHomography(app.corners);
    svg.replaceChildren();
    if (!H) return;
    projectLines(H.toImage).forEach(([a, b], i) => {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(a.x)); line.setAttribute('y1', String(a.y));
      line.setAttribute('x2', String(b.x)); line.setAttribute('y2', String(b.y));
      line.setAttribute('class', i === 0 ? 'net' : i <= 4 ? 'outer' : 'inner');
      svg.append(line);
    });
  };

  const handles = app.corners.map((_, i) => {
    const el = h('div', { class: 'handle', role: 'slider', tabIndex: 0, 'aria-label': NAMES[i] });
    const place = () => {
      el.style.left = `${app.corners[i].x * 100}%`;
      el.style.top = `${app.corners[i].y * 100}%`;
    };
    const moveTo = (x: number, y: number) => {
      app.corners[i] = { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
      place();
      drawLines();
    };
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    el.addEventListener('pointermove', (e) => {
      if (!el.hasPointerCapture(e.pointerId)) return;
      const r = stage.frame.getBoundingClientRect();
      moveTo((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
    });
    el.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d) return;
      e.preventDefault();
      moveTo(app.corners[i].x + d[0] * 0.005, app.corners[i].y + d[1] * 0.005);
    });
    place();
    return el;
  });
  stage.frame.append(svg, ...handles);
  drawLines();

  if (app.source === 'file') {
    // Show a still from the start of the clip to line the court up against.
    app.video.pause();
    const still = () => { app.video.currentTime = 0.05; };
    if (app.video.readyState >= 1) still();
    else app.video.addEventListener('loadedmetadata', still, { once: true });
  }

  let left = false;
  const leave = () => { left = true; stage.dispose(); };

  warmEngine(app.setup).then(
    () => { if (!left) { status.textContent = ''; startBtn.disabled = false; } },
    (e: Error) => { if (!left) status.textContent = `Tracking failed to load: ${e.message}`; },
  );

  startBtn.addEventListener('click', () => {
    if (!courtHomography(app.corners)) return;
    saveCorners(app.corners);
    leave();
    app.go('live');
  });

  app.root.replaceChildren(
    h('div', { class: 'screen' },
      h('div', { class: 'bar' },
        h('button', { type: 'button', onclick: () => { leave(); app.releaseMedia(); app.go('setup'); } }, 'Back'),
        h('div', { class: 'bar-text' },
          h('strong', {}, 'Mark the court'),
          h('span', { class: 'hint' }, 'Drag the four dots onto the outer corners. The red line should sit along the bottom of the net.'),
        ),
        h('button', { type: 'button', onclick: () => { app.corners = DEFAULT_CORNERS.map((c) => ({ ...c })); leave(); calibrateScreen(app); } }, 'Reset'),
        status,
        startBtn,
      ),
      stage.el,
    ),
  );
  stage.fit();
}
