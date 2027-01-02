import { driveOn, driveWaiting, driveConnect, driveDisconnect, drivePoll, driveRestore, driveStatus, driveTest, type DriveStatus } from '../drive';
import type { CoachListItem, User } from '@xdab/shared';
import { cachedUser, needsAccount, refreshUser, requestCode, roleName, searchCoaches, signOut, syncAll, updateProfile, verifyCode } from '../api';
import type { App } from './app';
import { h, segmented } from './dom';
import { saveSetup } from '../storage';
import { VERSION } from '../version';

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
      h('p', {}, 'X1 Badminton needs your email before you start. Every session is kept under your profile, on any device, and you can share it with your coach. New here? The same step creates your profile.'),
      email, error,
      h('div', { class: 'actions' }, send),
    ),
  );
}

function profile(app: App, user: User, welcome = false, message = '') {
  const videoLine = h('p', { class: 'hint' });
  void driveWaiting().then((n) => { videoLine.textContent = n ? `${n} session video${n === 1 ? ' is' : 's are'} still on this phone and will be sent when the home screen is open on Wi-Fi.` : driveOn() ? 'All session videos on this phone have been sent.' : ''; });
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

  // A coach can work under a head coach: that opens this coach's players to the head coach and the academy's managers.
  const headBox = h('div', { class: 'field' });
  if (user.isManager && user.head) headBox.replaceChildren(
    h('p', {}, 'You are a manager for ', h('strong', {}, user.head.name), '\u2019s academy. You see every player and session in it; the head coach and other managers can see your own sessions.'),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'danger', onclick: () => void apply({ headId: null }, 'You left the academy.') }, 'Leave academy')));
  else if (user.head) headBox.replaceChildren(
    h('p', {}, 'Your head coach: ', h('strong', {}, user.head.name), '. They and the academy\u2019s managers can see your players\u2019 sessions.'),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'danger', onclick: () => void apply({ headId: null }, 'You left the academy. Your players stay with you.') }, 'Leave academy')));
  else headBox.replaceChildren(h('p', { class: 'hint' }, 'You coach on your own. To work in an academy, ask its head coach to invite you by email; the invitation appears here. To run an academy yourself, invite your coaches from "My players".'));

  page(app, welcome || !user.name ? 'Welcome: set up your profile' : 'Settings',
    h('form', {
      class: 'card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const n = name.value.trim();
        if (!n) return void (error.textContent = 'Please enter your name.');
        if (user.isCoach && !coachToggle.checked && !confirm('Stop being a coach? Your players will no longer be linked to you, and any academy you head is closed.')) return;
        void apply({ name: n, isCoach: coachToggle.checked, hand: hand.value as 'R' | 'L' | 'auto' }, 'Saved.');
      },
    },
      h('h2', {}, 'About you', !!user.name && h('span', { class: 'chip' }, roleName(user))),
      h('p', { class: 'hint' }, user.email),
      name,
      h('label', { class: 'field' }, h('span', {}, 'Racket hand'), hand),
      h('label', { class: 'toggle' }, coachToggle, h('span', {}, 'I am a coach (players can choose me and share their sessions)')),
      h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'primary' }, 'Save')),
      error, status,
    ),
    !!user.invite && h('section', { class: 'card' },
      h('h2', {}, 'Invitation'),
      h('p', {}, h('strong', {}, user.invite.head), user.invite.email ? ` (${user.invite.email})` : '', user.invite.role === 'player'
        ? ' wants to be your coach. If you accept, they see your sessions, can record for you and leave notes. You can remove them at any time.'
        : user.invite.role === 'manager'
        ? ' invites you to manage their academy. If you accept, you will see every player and session in it, and the head coach and managers will see your own sessions.'
        : ' invites you to coach in their academy. If you accept, the head coach and the academy\u2019s managers will see your players\u2019 sessions and your own.'),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', onclick: () => void apply({ invite: 'accept' }, user.invite?.role === 'player' ? 'Accepted. They are your coach now.' : 'You joined the academy.') }, 'Accept'),
        h('button', { type: 'button', onclick: () => void apply({ invite: 'decline' }, 'Invitation declined.') }, 'Decline'))),
    h('section', { class: 'card' }, h('h2', {}, 'My coach'), coachBox),
    (user.isCoach || !!user.isManager) && h('section', { class: 'card' }, h('h2', {}, user.isManager ? 'My academy role' : 'My head coach'), headBox),
    !!user.name && h('section', { class: 'card' },
      h('h2', {}, 'Sessions'),
      h('label', { class: 'toggle' },
        h('input', { type: 'checkbox', checked: app.setup.voice, onchange: (e: Event) => { app.setup.voice = (e.target as HTMLInputElement).checked; saveSetup(app.setup); } }),
        h('span', {}, 'Speak the main coaching cue after each rally')),
      h('div', { class: 'field' },
        h('span', {}, 'Body tracking'),
        segmented([{ value: 'lite', label: 'Faster' }, { value: 'full', label: 'More accurate' }], app.setup.model, (v) => { app.setup.model = v; saveSetup(app.setup); }),
        h('p', { class: 'hint' }, 'Faster reads the players more often and suits most phones. More accurate is for a recent, fast phone.')),
      h('p', { class: 'hint' }, 'Practice or match, singles or doubles and who the session is for are remembered from your last session.'),
      videoLine),
    !!user.isAdmin && driveCard(),
    (user.isCoach || !!user.isAdmin || !!user.isManager) && !!user.name && h('section', { class: 'card' },
      h('h2', {}, user.isAdmin ? 'Admin' : user.isManager ? 'Academy' : 'Coaching'),
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => app.go('coach') }, user.isAdmin ? 'All players' : user.isManager ? 'Academy players' : 'My players')),
    ),
    h('div', { class: 'actions' },
      !!user.name && h('button', { type: 'button', class: 'primary', onclick: () => app.go('setup') }, 'Done'),
      h('button', { type: 'button', class: 'danger', onclick: async () => { await signOut(); app.go('setup'); } }, 'Sign out'),
    ),
    !!user.name && h('p', { class: 'hint' }, `X1 Badminton ${VERSION} · `, h('button', { type: 'button', class: 'textlink', onclick: async () => { if (confirm('Sign out on every phone and browser where you are signed in?')) { await signOut(true); app.go('setup'); } } }, 'Sign out everywhere')),
  );
  // Pick up changes made on another device.
  void refreshUser().then((u) => { if (u && name.isConnected) { user = u; renderCoach(); } });
}

/** Admin only: connect the Google Drive that every session's video and data are sent to. */
function driveCard(): HTMLElement {
  const box = h('div', {});
  const note = h('p', { class: 'hint', role: 'status' });
  const error = h('p', { class: 'error', role: 'alert' });
  let timer = 0;
  const say = (r: { ok: false; error: string }) => void (error.textContent = r.error);

  const draw = (st: DriveStatus) => {
    clearInterval(timer);
    error.textContent = '';
    const id = h('input', { type: 'text', value: st.clientId, placeholder: 'OAuth client ID', 'aria-label': 'OAuth client ID', autocomplete: 'off' });
    const secret = h('input', { type: 'password', placeholder: st.hasSecret ? 'Client secret: saved (hidden)' : 'Client secret', 'aria-label': 'Client secret', autocomplete: 'off' });
    const restore = h('textarea', { rows: 3, placeholder: 'Or paste "Copy restore details" from your other portal here', 'aria-label': 'Restore details' });
    const connect = async () => {
      error.textContent = '';
      if (restore.value.trim()) {
        const r = await driveRestore(restore.value);
        return r.ok ? draw(r.data) : say(r);
      }
      const r = await driveConnect(id.value, secret.value);
      if (!r.ok) return say(r);
      box.replaceChildren(
        h('p', {}, 'Open Google, enter this code and approve:'),
        h('p', { class: 'code' }, r.data.userCode),
        h('div', { class: 'actions' }, h('a', { class: 'button primary', href: r.data.url, target: '_blank', rel: 'noopener' }, 'Open google.com/device')),
        h('p', { class: 'hint' }, 'This screen carries on by itself once you approve.'),
      );
      timer = window.setInterval(async () => {
        const p = await drivePoll();
        if (!p.ok || p.data.state === 'pending') return;
        draw(p.data.status);
        if (p.data.state !== 'connected') error.textContent = p.data.state === 'denied' ? 'Google access was refused.' : 'The code ran out. Try again.';
      }, (r.data.interval + 1) * 1000);
    };
    note.textContent = st.connected
      ? `Connected${st.since ? ` since ${new Date(st.since).toLocaleDateString()}` : ''}. Every session's video and data go to the folder "${st.folder}" in that Google Drive. XDab sees only the files it puts there.`
      : 'Connect a Google Drive once and every session\'s video and data are saved to a folder "XDab" there. Use the same OAuth client as your other portal (type "TVs and Limited Input devices").';
    box.replaceChildren(
      ...(st.connected ? [] : [id, secret, restore]),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: st.connected ? '' : 'primary', onclick: () => void connect() }, st.connected ? 'Reconnect Google Drive' : 'Connect Google Drive'),
        st.connected && h('button', { type: 'button', onclick: async () => { const r = await driveTest(); note.textContent = r.ok ? 'Test passed: Google Drive accepted a file.' : `Test failed: ${r.error}`; } }, 'Test connection'),
        st.connected && h('button', { type: 'button', class: 'danger', onclick: async () => { const r = await driveDisconnect(); if (r.ok) draw(r.data); else say(r); } }, 'Disconnect'),
      ),
    );
  };
  void driveStatus().then((r) => (r.ok ? draw(r.data) : say(r)));
  return h('section', { class: 'card' }, h('h2', {}, 'Google Drive'), note, box, error);
}
