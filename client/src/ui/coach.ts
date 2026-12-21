import type { PlayerListItem } from '@xdab/shared';
import { getRemote, listPlayers, listRemote } from '../api';
import type { App } from './app';
import { fmtTime, h } from './dom';

/** A coach's view: their players, then one player's sessions. */
export async function coachScreen(app: App, player?: PlayerListItem) {
  const body = h('section', { class: 'card' }, h('p', { class: 'hint' }, 'Loading…'));
  app.root.replaceChildren(
    h('main', { class: 'page' },
      h('header', { class: 'brand row' },
        h('button', { type: 'button', onclick: () => (player ? app.go('coach') : app.go('setup')) }, 'Back'),
        h('h1', {}, player ? player.name : 'My players'),
      ),
      body,
    ),
  );
  window.scrollTo(0, 0);
  const fmtDate = (d: string) => new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

  if (!player) {
    const r = await listPlayers();
    if (!r.ok) return void body.replaceChildren(h('p', { class: 'error' }, r.error));
    body.replaceChildren(
      r.data.length
        ? h('ul', { class: 'history' },
            r.data.map((p) =>
              h('li', {},
                h('button', { type: 'button', class: 'link', onclick: () => app.go('coach', p) },
                  h('span', {}, p.name),
                  h('span', { class: 'hint' }, p.lastSession ? `${p.sessions} session${p.sessions === 1 ? '' : 's'} · last ${fmtDate(p.lastSession)}` : 'No sessions yet'),
                ),
              ),
            ),
          )
        : h('p', { class: 'hint' }, 'No players have chosen you as their coach yet. Ask them to sign in, open their profile and pick you under "My coach".'),
    );
    return;
  }

  const r = await listRemote(player.id);
  if (!r.ok) return void body.replaceChildren(h('p', { class: 'error' }, r.error));
  const error = h('p', { class: 'error', role: 'alert' });
  body.replaceChildren(
    r.data.length
      ? h('ul', { class: 'history' },
          r.data.map((x) =>
            h('li', {},
              h('button', {
                type: 'button', class: 'link',
                onclick: async () => {
                  const s = await getRemote(x.id);
                  if (s.ok) app.go('summary', { session: s.data, back: () => app.go('coach', player) });
                  else error.textContent = s.error;
                },
              },
                h('span', {}, fmtDate(x.date)),
                h('span', { class: 'hint' }, `${x.mode} · ${x.format} · ${fmtTime(x.duration)} · ${x.strokes} strokes`),
              ),
            ),
          ),
        )
      : h('p', { class: 'hint' }, 'This player has not recorded any sessions yet.'),
    error,
  );
}
