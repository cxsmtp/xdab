import type { PlayerListItem } from '@xdab/shared';
import { addMember, cachedUser, createProfile, getAcademy, getRemote, listPlayers, listRemote, movePlayer, removeMember, type Academy } from '../api';
import type { App } from './app';
import { fmtTime, h } from './dom';

/** A coach's view: their players, then one player's sessions. An admin sees everyone and can add profiles. */
export async function coachScreen(app: App, player?: PlayerListItem) {
  const admin = !!cachedUser()?.isAdmin;
  const body = h('section', { class: 'card' }, h('p', { class: 'hint' }, 'Loading…'));
  const adder = h('div', {});
  const academyBox = h('div', {});
  app.root.replaceChildren(
    h('main', { class: 'page' },
      h('header', { class: 'brand row' },
        h('button', { type: 'button', onclick: () => (player ? app.go('coach') : app.go('setup')) }, 'Back'),
        h('h1', {}, player ? player.name : admin ? 'All players' : cachedUser()?.isManager ? 'Academy' : 'My players'),
      ),
      adder,
      academyBox,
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
    const me = cachedUser();
    const [r, ac] = await Promise.all([listPlayers(), me?.isCoach || me?.isManager ? getAcademy() : Promise.resolve(null)]);
    if (!r.ok) return void body.replaceChildren(h('p', { class: 'error' }, r.error));
    const academy: Academy | null = ac && ac.ok ? ac.data : null;
    if (academy && (academy.canEdit || academy.members.length)) academyBox.replaceChildren(academyCard(app, academy));
    const coaches = academy ? [...(academy.head ? [academy.head] : []), ...academy.members.filter((m) => m.role === 'coach' && !m.pending)] : [];
    // Coaches and managers are listed in the academy card; here they only appear once they have sessions of their own.
    const staff = new Set(academy?.members.filter((m) => !m.pending).map((m) => m.id) ?? []);
    r.data = r.data.filter((p) => !staff.has(p.id) || p.sessions > 0);
    const several = new Set(r.data.map((p) => p.coach?.id ?? '')).size > 1;
    const row = (p: PlayerListItem) =>
      h('li', {},
        h('button', { type: 'button', class: 'link', onclick: () => app.go('coach', p) },
          h('span', {}, p.name),
          h('span', { class: 'hint' }, p.lastSession ? `${p.sessions} session${p.sessions === 1 ? '' : 's'} · last ${fmtDate(p.lastSession)}` : 'No sessions yet'),
        ),
        // The head coach can hand a player to another coach of the academy.
        academy?.canEdit && coaches.length > 1 && p.coach && coaches.some((c) => c.id === p.coach!.id) && h('select', {
          'aria-label': `Coach of ${p.name}`,
          onchange: async (e: Event) => { const sel = e.target as HTMLSelectElement; const m = await movePlayer(p.id, sel.value); if (m.ok) void coachScreen(app); else { sel.value = p.coach!.id; alert(m.error); } },
        }, ...coaches.map((c) => h('option', { value: c.id, selected: c.id === p.coach!.id }, c.id === me?.id ? 'With me' : `With ${c.name}`))),
      );
    // Seen from the head coach: players under each coach in turn.
    const groups = new Map<string, PlayerListItem[]>();
    for (const p of r.data) { const k = several ? (p.coach?.name ?? 'No coach') : ''; groups.set(k, [...(groups.get(k) ?? []), p]); }
    body.replaceChildren(
      r.data.length
        ? h('div', {}, ...[...groups].map(([coach, list]) => h('div', {},
            coach ? h('h3', {}, coach === me?.name ? 'My own players' : `Coach ${coach} · ${list.length}`) : '',
            h('ul', { class: 'history' }, list.map(row)))))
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

/** The academy as its head coach (who can change it) or a manager (who cannot) sees it. */
function academyCard(app: App, a: Academy): HTMLElement {
  const msg = h('p', { class: 'hint', role: 'status' });
  const list = h('ul', { class: 'history' }, ...a.members.map((m) =>
    h('li', { class: 'row' },
      h('span', {}, h('strong', {}, m.name), ' ', h('span', { class: 'hint' }, m.pending ? `Invited as ${m.role} · waiting for them to accept` : m.role === 'manager' ? 'Manager · sees everything' : `Coach · ${m.players} player${m.players === 1 ? '' : 's'}`)),
      a.canEdit && h('button', { type: 'button', class: 'danger', onclick: async () => {
        if (!m.pending && !confirm(`Remove ${m.name} from the academy? ${m.role === 'manager' ? 'They will no longer see any players.' : 'You will no longer see their players.'}`)) return;
        const r = await removeMember(m.id);
        if (r.ok) void coachScreen(app); else msg.textContent = r.error;
      } }, m.pending ? 'Cancel' : 'Remove'))));
  const card = h('section', { class: 'card' },
    h('h2', {}, a.canEdit ? 'My academy' : `${a.head?.name ?? ''}\u2019s academy`),
    a.members.length ? list : h('p', { class: 'hint' }, 'No coaches or managers yet.'));
  if (a.canEdit) {
    const email = h('input', { type: 'email', placeholder: 'Their email', 'aria-label': 'Email of the coach or manager', required: true });
    const name = h('input', { type: 'text', maxLength: 60, placeholder: 'Their name', 'aria-label': 'Name of the coach or manager', required: true });
    const role = h('select', { 'aria-label': 'Role' }, h('option', { value: 'coach' }, 'Coach: sees only their own players'), h('option', { value: 'manager' }, 'Manager: sees the whole academy'));
    card.append(h('form', {
      class: 'field',
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const r = await addMember(email.value.trim(), name.value.trim(), role.value as 'coach' | 'manager');
        if (!r.ok) return void (msg.textContent = r.error);
        void coachScreen(app).then(() => { const s = app.root.querySelector('[data-invited]'); if (s) s.textContent = 'Invitation saved. They will see it in their profile when they sign in with that email, and join once they accept.'; });
      },
    },
      h('h3', {}, 'Invite a coach or a manager'),
      h('p', { class: 'hint' }, 'They sign in with this email and accept the invitation in their profile. Then you see every player of every coach here; each coach sees only their own; a manager sees what you see.'),
      email, name, role,
      h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Send invitation'))));
  }
  card.append(msg, h('p', { class: 'hint', role: 'status', 'data-invited': '1' }));
  return card;
}
