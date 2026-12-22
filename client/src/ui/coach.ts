import type { PlayerListItem } from '@xdab/shared';
import { cachedUser, createProfile, getRemote, listPlayers, listRemote } from '../api';
import type { App } from './app';
import { fmtTime, h } from './dom';

/** A coach's view: their players, then one player's sessions. An admin sees everyone and can add profiles. */
export async function coachScreen(app: App, player?: PlayerListItem) {
  const admin = !!cachedUser()?.isAdmin;
  const body = h('section', { class: 'card' }, h('p', { class: 'hint' }, 'Loading…'));
  const adder = h('div', {});
  app.root.replaceChildren(
    h('main', { class: 'page' },
      h('header', { class: 'brand row' },
        h('button', { type: 'button', onclick: () => (player ? app.go('coach') : app.go('setup')) }, 'Back'),
        h('h1', {}, player ? player.name : admin ? 'All players' : 'My players'),
      ),
      adder,
      body,
    ),
  );
  window.scrollTo(0, 0);
  const fmtDate = (d: string) => new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

  if (!player) {
    if (admin) {
      const email = h('input', { type: 'email', placeholder: 'Their email', 'aria-label': 'Email of the new player', required: true });
      const name = h('input', { type: 'text', maxLength: 60, placeholder: 'Their name', 'aria-label': 'Name of the new player', required: true });
      const isCoach = h('input', { type: 'checkbox' });
      const hand = h('select', { 'aria-label': 'Racket hand' },
        h('option', { value: 'auto' }, 'Racket hand: not known'), h('option', { value: 'R' }, 'Right-handed'), h('option', { value: 'L' }, 'Left-handed'));
      const msg = h('p', { class: 'hint', role: 'status' });
      adder.replaceChildren(
        h('form', {
          class: 'card',
          onsubmit: async (e: Event) => {
            e.preventDefault();
            const r = await createProfile(email.value.trim(), name.value.trim(), isCoach.checked, hand.value as 'R' | 'L' | 'auto');
            if (!r.ok) return void (msg.textContent = r.error);
            void coachScreen(app).then(() => {
              const m = app.root.querySelector('[data-added]');
              if (m) m.textContent = `${r.data.name} has a profile now. They sign in with that email to see their sessions.`;
            });
          },
        },
          h('h2', {}, 'Add a player'),
          h('p', { class: 'hint' }, 'Create a profile for someone. You can record sessions for them straight away; they see everything when they sign in with this email.'),
          email, name,
          hand,
          h('label', { class: 'toggle' }, isCoach, h('span', {}, 'This person is a coach')),
          h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Create profile')),
          msg, h('p', { class: 'hint', role: 'status', 'data-added': '1' }),
        ),
      );
    }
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
        : h('p', { class: 'hint' }, admin ? 'No players yet. Add one above.' : 'No players have chosen you as their coach yet. Ask them to sign in, open their profile and pick you under "My coach".'),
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
