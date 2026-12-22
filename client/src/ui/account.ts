import { connectDrive, disconnectDrive, driveAvailable, driveOn } from '../drive';
import type { CoachListItem, User } from '@xdab/shared';
import { cachedUser, needsAccount, refreshUser, requestCode, searchCoaches, signOut, syncAll, updateProfile, verifyCode } from '../api';
import type { App } from './app';
import { h } from './dom';

/** Sign-in by emailed code, then the profile: name, coach role, chosen coach. */
export function accountScreen(app: App) {
  const user = cachedUser();
  if (user) profile(app, user);
  else signIn(app);
}

function page(app: App, title: string, ...children: (Node | null | false)[]) {
  app.root.replaceChildren(
    h('main', { class: 'page', 'data-gate': needsAccount() ? '1' : null },
      h('header', { class: 'brand row' },
        !needsAccount() && h('button', { type: 'button', onclick: () => app.go('setup') }, 'Back'),
        h('h1', {}, title),
      ),
      ...children,
    ),
  );
  window.scrollTo(0, 0);
}

function signIn(app: App) {
  const error = h('p', { class: 'error', role: 'alert' });
  const email = h('input', { type: 'email', autocomplete: 'email', inputMode: 'email', placeholder: 'you@example.com', 'aria-label': 'Email address', required: true });
  const send = h('button', { type: 'submit', class: 'primary' }, 'Email me a code');

  const askCode = (address: string, devCode?: string) => {
    const code = h('input', { type: 'text', inputMode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxLength: 6, placeholder: '6-digit code', 'aria-label': 'Sign-in code', value: devCode ?? '', required: true });
    const err = h('p', { class: 'error', role: 'alert' });
    const go = h('button', { type: 'submit', class: 'primary' }, 'Sign in');
    page(app, 'Enter your code',
      h('form', {
        class: 'card',
        onsubmit: async (e: Event) => {
          e.preventDefault();
          go.disabled = true;
          const r = await verifyCode(address, code.value.trim());
          go.disabled = false;
          if (!r.ok) return void (err.textContent = r.error);
          void syncAll();
          profile(app, r.data.user, r.data.isNew || !r.data.user.name);
        },
      },
        h('p', {}, `We sent a 6-digit code to ${address}. It is valid for 10 minutes.`),
        code, err,
        h('div', { class: 'actions' }, go, h('button', { type: 'button', onclick: () => signIn(app) }, 'Use a different email')),
      ),
    );
    code.focus();
  };

  page(app, 'Sign in',
    h('form', {
      class: 'card',
      onsubmit: async (e: Event) => {
        e.preventDefault();
        error.textContent = '';
        send.disabled = true;
        const address = email.value.trim().toLowerCase();
        const r = await requestCode(address);
        send.disabled = false;
        if (!r.ok) return void (error.textContent = r.error);
        askCode(address, r.data.devCode);
      },
    },
      h('p', {}, 'XDab needs your email before you start. Every session is kept under your profile, on any device, and you can share it with your coach. New here? The same step creates your profile.'),
      email, error,
      h('div', { class: 'actions' }, send),
    ),
  );
}

function profile(app: App, user: User, welcome = false, message = '') {
  const status = h('p', { class: 'hint', role: 'status' }, message);
  const error = h('p', { class: 'error', role: 'alert' });
  const name = h('input', { type: 'text', maxLength: 60, value: user.name, placeholder: 'Your name', autocomplete: 'name', 'aria-label': 'Your name' });
  const coachToggle = h('input', { type: 'checkbox', checked: user.isCoach });
  const hand = h('select', { 'aria-label': 'Racket hand' },
    ([['auto', 'Work it out from play'], ['R', 'Right-handed'], ['L', 'Left-handed']] as const)
      .map(([value, label]) => h('option', { value, selected: (user.hand ?? 'auto') === value }, label)));
  const coachBox = h('div', { class: 'field' });

  const apply = async (patch: Parameters<typeof updateProfile>[0], done: string) => {
    error.textContent = '';
    const r = await updateProfile(patch);
    if (!r.ok) return void (error.textContent = r.error);
    // Redraw so sections that depend on the profile (such as "My players") appear at once.
    profile(app, r.data, false, done);
  };

  const renderCoach = () => {
    if (user.coach) {
      coachBox.replaceChildren(
        h('p', {}, 'Your coach: ', h('strong', {}, user.coach.name), '. They can see your sessions and add notes.'),
        h('div', { class: 'actions' }, h('button', { type: 'button', class: 'danger', onclick: () => void apply({ coachId: null }, 'Coach removed. They can no longer see your sessions.') }, 'Remove coach')),
      );
      return;
    }
    const results = h('ul', { class: 'history' });
    const search = h('input', { type: 'search', placeholder: 'Search coaches by name', 'aria-label': 'Search coaches by name' });
    let seq = 0;
    const find = async () => {
      const mine = ++seq;
      const r = await searchCoaches(search.value);
      if (mine !== seq) return;
      const items: CoachListItem[] = r.ok ? r.data : [];
      results.replaceChildren(
        ...(items.length
          ? items.map((c) => h('li', {}, h('button', { type: 'button', class: 'link', onclick: () => void apply({ coachId: c.id }, `${c.name} is now your coach.`) }, c.name)))
          : [h('li', { class: 'hint' }, r.ok ? 'No coaches found. Ask your coach to sign in and switch on "I am a coach".' : r.error)]),
      );
    };
    search.addEventListener('input', () => void find());
    coachBox.replaceChildren(h('p', { class: 'hint' }, 'Choose a coach to share your sessions with. You can remove them at any time.'), search, results);
    void find();
  };
  renderCoach();

  page(app, welcome || !user.name ? 'Welcome: set up your profile' : 'Your profile',
    h('form', {
      class: 'card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const n = name.value.trim();
        if (!n) return void (error.textContent = 'Please enter your name.');
        void apply({ name: n, isCoach: coachToggle.checked, hand: hand.value as 'R' | 'L' | 'auto' }, 'Saved.');
      },
    },
      h('h2', {}, 'About you'),
      h('p', { class: 'hint' }, user.email),
      name,
      h('label', { class: 'field' }, h('span', {}, 'Racket hand'), hand),
      h('label', { class: 'toggle' }, coachToggle, h('span', {}, 'I am a coach (players can choose me and share their sessions)')),
      h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Save')),
      error, status,
    ),
    h('section', { class: 'card' }, h('h2', {}, 'My coach'), coachBox),
    driveAvailable() && driveCard(),
    (user.isCoach || !!user.isAdmin) && !!user.name && h('section', { class: 'card' },
      h('h2', {}, user.isAdmin ? 'Admin' : 'Coaching'),
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => app.go('coach') }, user.isAdmin ? 'All players' : 'My players')),
    ),
    h('div', { class: 'actions' },
      !!user.name && h('button', { type: 'button', class: 'primary', onclick: () => app.go('setup') }, 'Done'),
      h('button', { type: 'button', class: 'danger', onclick: async () => { await signOut(); app.go('setup'); } }, 'Sign out'),
    ),
  );
  // Pick up changes made on another device.
  void refreshUser().then((u) => { if (u && name.isConnected) { user = u; renderCoach(); } });
}

/** Turning on automatic upload of each session's video and data to the user's own Google Drive. */
function driveCard(): HTMLElement {
  const note = h('p', { class: 'hint', role: 'status' });
  const btn = h('button', { type: 'button' });
  const show = (msg = '') => {
    btn.textContent = driveOn() ? 'Stop sending to Google Drive' : 'Connect Google Drive';
    note.textContent = msg || (driveOn()
      ? 'On: after each session on this phone, the video and data go to the folder "XDab" in your Drive.'
      : 'Send each session\'s video and data to a folder called "XDab" in your own Google Drive. XDab can only see the files it puts there.');
  };
  btn.onclick = async () => {
    if (driveOn()) { disconnectDrive(); return show(); }
    try { await connectDrive(); show(); } catch (e) { show(`Not connected: ${(e as Error).message}.`); }
  };
  show();
  return h('section', { class: 'card' }, h('h2', {}, 'Google Drive'), note, h('div', { class: 'actions' }, btn));
}
