import { HEAT_COLS, HEAT_ROWS, type TechniqueRow } from '../analysis/session';
import { STROKE_LABEL, STROKE_ORDER } from '../labels';
import type { SavedSession } from '../storage';
import type { App } from './app';
import { fmtTime, h } from './dom';

function heatmap(heat: number[]): HTMLCanvasElement {
  const cell = 14;
  const c = h('canvas', { class: 'heat', width: HEAT_COLS * cell, height: HEAT_ROWS * cell, role: 'img', 'aria-label': 'Court coverage map of your half; the net is at the top' });
  const ctx = c.getContext('2d')!;
  const max = Math.max(1, ...heat);
  ctx.fillStyle = '#12201b';
  ctx.fillRect(0, 0, c.width, c.height);
  heat.forEach((v, i) => {
    if (!v) return;
    ctx.fillStyle = `rgba(61, 220, 132, ${0.12 + 0.88 * Math.sqrt(v / max)})`;
    ctx.fillRect((i % HEAT_COLS) * cell, Math.floor(i / HEAT_COLS) * cell, cell - 1, cell - 1);
  });
  ctx.strokeStyle = '#ff6b6b';
  ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(0, 1.5); ctx.lineTo(c.width, 1.5); ctx.stroke();
  return c;
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function summaryScreen(app: App, saved: SavedSession) {
  const { summary: sm, setup } = saved;
  const n = setup.format === 'singles' ? 1 : 2;
  const usKeys = Array.from({ length: n }, (_, i) => `us${i + 1}`);
  const name = (key: string) => {
    const i = Number(key.slice(-1)) - 1;
    return (key.startsWith('us') ? setup.usNames[i] : setup.themNames[i]) || (key.startsWith('us') ? `Player ${i + 1}` : `Opponent ${i + 1}`);
  };

  const allRows: (TechniqueRow & { who: string })[] = usKeys.flatMap((k) => (sm.technique[k] ?? []).map((r) => ({ ...r, who: name(k) })));
  const judged = allRows.filter((r) => r.total >= 3);
  const fixes = judged.filter((r) => r.pass / r.total < 0.7).sort((a, b) => (b.total - b.pass) - (a.total - a.pass)).slice(0, 3);
  const strengths = judged.filter((r) => r.pass / r.total >= 0.8).sort((a, b) => b.pass - a.pass).slice(0, 3);
  const tag = (r: { who: string }) => (n > 1 ? `${r.who}: ` : '');

  const scoreLine = saved.score
    ? [...saved.score.games, ...(saved.score.current.us + saved.score.current.them > 0 ? [saved.score.current] : [])]
        .map((g) => `${g.us}-${g.them}`).join(', ')
    : null;

  const techniqueTable = (key: string) => {
    const rows = sm.technique[key] ?? [];
    if (!rows.length) return h('p', { class: 'hint' }, 'Not enough strokes were seen to judge technique.');
    return h('table', { class: 'tech' },
      h('tbody', {},
        rows.map((r) =>
          h('tr', {},
            h('th', { scope: 'row' }, r.label),
            h('td', { class: 'bar-cell' }, h('div', { class: 'meter' }, h('div', { class: 'fill', style: `width:${(100 * r.pass) / r.total}%` }))),
            h('td', { class: 'num' }, `${r.pass}/${r.total}`),
          ),
        ),
      ),
    );
  };

  const types = STROKE_ORDER.filter((t) => sm.strokes.us[t] || sm.strokes.them[t]);
  const shots = sm.rallies.map((r) => r.shots);

  const exportJson = () => {
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' })), download: `xdab-session-${saved.id}.json` });
    a.click();
    URL.revokeObjectURL(a.href);
  };

  app.root.replaceChildren(
    h('main', { class: 'page' },
      h('header', { class: 'brand' },
        h('h1', {}, 'Session summary'),
        h('p', {}, `${new Date(saved.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · ${setup.mode} · ${setup.format} · ${fmtTime(sm.duration)}`),
        scoreLine && h('p', { class: 'final-score' }, `Score: ${scoreLine}`),
      ),
      h('section', { class: 'card' },
        h('h2', {}, 'Work on next'),
        fixes.length
          ? h('ol', { class: 'cues' }, fixes.map((r) => h('li', {}, h('strong', {}, `${tag(r)}${r.label}. `), r.fix, h('span', { class: 'hint' }, ` (missed ${r.total - r.pass} of ${r.total})`))))
          : h('p', { class: 'hint' }, judged.length ? 'No repeated faults stood out in this session.' : 'Not enough strokes were seen to pick out patterns yet.'),
        strengths.length ? h('h3', {}, 'Going well') : null,
        strengths.length ? h('ul', { class: 'cues good' }, strengths.map((r) => h('li', {}, `${tag(r)}${r.good || r.label}`, h('span', { class: 'hint' }, ` (${r.pass} of ${r.total})`)))) : null,
      ),
      ...usKeys.map((k) => {
        const st = sm.players[k];
        const rt = st ? avg(st.reactions) : null;
        return h('section', { class: 'card' },
          h('h2', {}, n > 1 ? `${name(k)}: technique and movement` : 'Technique and movement'),
          techniqueTable(k),
          st && h('div', { class: 'move' },
            heatmap(st.heat),
            h('dl', {},
              h('dt', {}, 'Distance covered'), h('dd', {}, `${Math.round(st.distance)} m`),
              h('dt', {}, 'Average reaction to opponent hit'), h('dd', {}, rt === null ? 'not measured' : `${rt.toFixed(2)} s (${st.reactions.length} measured)`),
              h('dt', {}, 'Court coverage'), h('dd', { class: 'hint' }, 'Your half, net at the top (red line)'),
            ),
          ),
        );
      }),
      h('section', { class: 'card' },
        h('h2', {}, 'Strokes'),
        types.length
          ? h('table', { class: 'strokes' },
              h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Stroke'), h('th', { scope: 'col', class: 'num' }, 'You'), h('th', { scope: 'col', class: 'num' }, 'Opponents'))),
              h('tbody', {},
                types.map((t) => h('tr', {}, h('th', { scope: 'row' }, STROKE_LABEL[t]), h('td', { class: 'num' }, sm.strokes.us[t] ?? 0), h('td', { class: 'num' }, sm.strokes.them[t] ?? 0))),
                h('tr', { class: 'total' }, h('th', { scope: 'row' }, 'Total'), h('td', { class: 'num' }, sm.strokeTotal.us), h('td', { class: 'num' }, sm.strokeTotal.them)),
              ),
            )
          : h('p', { class: 'hint' }, 'No strokes were detected.'),
      ),
      h('section', { class: 'card' },
        h('h2', {}, 'Rallies'),
        shots.length
          ? h('dl', {},
              h('dt', {}, 'Rallies'), h('dd', {}, shots.length),
              h('dt', {}, 'Average length'), h('dd', {}, `${avg(shots)!.toFixed(1)} shots`),
              h('dt', {}, 'Longest'), h('dd', {}, `${Math.max(...shots)} shots`),
            )
          : h('p', { class: 'hint' }, 'No rallies were recorded.'),
      ),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', onclick: () => app.go('setup') }, 'New session'),
        h('button', { type: 'button', onclick: exportJson }, 'Export data'),
      ),
    ),
  );
  window.scrollTo(0, 0);
}
