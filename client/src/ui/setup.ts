import { toListItem, type SessionListItem } from '@xdab/shared';
import { cachedUser, getRemote, listPlayers, listRemote, roleName } from '../api';
import { openCamera } from '../camera';
import { loadNewerVersion } from '../version';
import { driveBusy, driveProblem, driveProgress, driveWaiting, sendUnsent } from '../drive';
import { loadSessions, saveSetup } from '../storage';
import type { Handedness } from '@xdab/shared';
import type { App } from './app';
import { fmtTime, h, segmented } from './dom';

export function setupScreen(app: App) {
  void loadNewerVersion(driveBusy).then(() => sendUnsent());
  // Videos still on this phone: say so, and why, instead of leaving it to be discovered later.
  const driveLine = h('p', { class: 'hint', hidden: true });
  const sendBtn = h('button', { type: 'button', class: 'mini', hidden: true, onclick: () => { void sendUnsent(); window.setTimeout(showDrive, 500); } }, 'Send now');
  let driveTimer = 0;
  const showDrive = () => void driveWaiting().then((n) => {
    window.clearTimeout(driveTimer);
    if (!driveLine.isConnected) return;
    const p = driveProblem();
    driveLine.hidden = sendBtn.hidden = n === 0;
    driveLine.textContent = n === 0 ? '' : `${n} session video${n === 1 ? ' is' : 's are'} still on this phone, waiting to go to Google Drive${driveBusy() ? ` (sending now${driveProgress() !== null ? `, ${Math.round(driveProgress()! * 100)}%` : ''}: keep the app open)` : ''}.${p && !driveBusy() ? ` Last try failed: ${p.msg}.` : ''}`;
    sendBtn.hidden = n === 0 || driveBusy();
    driveTimer = window.setTimeout(showDrive, driveBusy() ? 1500 : 5000);
  });
  window.setTimeout(showDrive, 800);
  const s = app.setup;
  const user = cachedUser();
  const error = h('p', { class: 'error', role: 'alert' });
  const players = h('div', { class: 'players' });

  const hands = (team: 'us' | 'them') => (team === 'us' ? s.usHands : (s.themHands ??= ['auto', 'auto']));
  // The first player on your side is whoever the session is for: use the hand saved on their profile.
  const useProfileHand = (hand?: Handedness) => {
    if (!hand || hand === 'auto' || s.usHands[0] === hand) return;
    s.usHands[0] = hand;
    renderPlayers();
  };

  const groupHint = h('p', { class: 'hint', hidden: !s.coachView }, 'For a feeder with a queue of players, or a group rally. Everyone on the court is read, up to two on each side at a time, and people are counted. Players swap places, so results are per position on the court, not per person. Names can be left empty.');
  const renderPlayers = () => {
    const n = s.format === 'singles' ? 1 : 2;
    const row = (team: 'us' | 'them', i: number) => {
      const names = team === 'us' ? s.usNames : s.themNames;
      return h('div', { class: 'player-row' },
        h('input', {
          type: 'text', maxLength: 16, value: names[i] ?? '',
          placeholder: team === 'us' ? `Player ${i + 1}` : `Opponent ${i + 1}`,
          'aria-label': team === 'us' ? `Your player ${i + 1} name` : `Opponent ${i + 1} name`,
          oninput: (e: Event) => (names[i] = (e.target as HTMLInputElement).value.trim()),
        }),
        segmented<Handedness>(
          [{ value: 'auto', label: 'Auto' }, { value: 'R', label: 'Right' }, { value: 'L', label: 'Left' }],
          hands(team)[i] ?? 'auto',
          (v) => (hands(team)[i] = v),
        ),
      );
    };
    players.replaceChildren(
      h('h3', {}, 'Your side', h('span', { class: 'hint' }, ' nearest the camera, gets the feedback')),
      ...Array.from({ length: n }, (_, i) => row('us', i)),
      h('h3', {}, 'Opponents', h('span', { class: 'hint' }, ' far side')),
      ...Array.from({ length: n }, (_, i) => row('them', i)),
    );
  };
  renderPlayers();
  if (!app.forPlayer) useProfileHand(user?.hand);

  const start = async (file?: File) => {
    error.textContent = '';
    saveSetup(s);
    app.releaseMedia();
    try {
      if (file) {
        app.source = 'file';
        app.video.srcObject = null;
        app.video.src = URL.createObjectURL(file);
        app.video.loop = false;
      } else {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot open the camera. Open the app over HTTPS in Safari or Chrome.');
        app.source = 'camera';
        // The camera takes over the whole screen from here on, like a phone's own camera (the tap allows it).
        void document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
        app.stream = await openCamera();
        app.video.removeAttribute('src');
        app.video.srcObject = app.stream;
        await app.video.play();
      }
      // Speech must be unlocked by a tap on iOS before it can be used later.
      if (s.voice && 'speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
      app.go('calibrate');
    } catch (e) {
      const err = e as Error;
      error.textContent = err.name === 'NotAllowedError'
        ? 'Camera permission was denied. Allow camera access for this site and try again.'
        : err.message || 'Could not open the camera.';
    }
  };

  // A coach or admin can record on their own phone for one of their players.
  const forWho = h('label', { class: 'field', hidden: true });
  if (user?.isCoach || user?.isAdmin) {
    void listPlayers().then((r) => {
      if (!r.ok || !r.data.length) return;
      const mine = r.data.filter((p) => !p.pending);
      if (!mine.length) return;
      // Start from whoever the last session on this phone was recorded for.
      const last = localStorage.getItem('xdab.for');
      if (!app.forPlayer && last) { const p = mine.find((x) => x.id === last); if (p) { app.forPlayer = { id: p.id, name: p.name }; useProfileHand(p.hand); } }
      const select = h('select', {
        'aria-label': 'Who this session is for',
        onchange: () => {
          const p = mine.find((x) => x.id === select.value);
          app.forPlayer = p ? { id: p.id, name: p.name } : null;
          localStorage.setItem('xdab.for', p ? p.id : '');
          useProfileHand(p ? p.hand : user.hand);
        },
      },
        h('option', { value: '' }, `Me (${user.name})`),
        mine.map((p) => h('option', { value: p.id, selected: app.forPlayer?.id === p.id }, p.name)),
      );
      forWho.replaceChildren(h('span', {}, 'This session is for'), select);
      forWho.hidden = false;
    });
  } else app.forPlayer = null;

  const modeText = () => (s.footwork ? 'Footwork or band work with no shuttle: steps and recovery are timed, no strokes are counted.'
    : s.mode === 'match' ? 'A match: rallies, strokes and the score are kept.' : 'Practice with a shuttle: strokes and movement are checked.');
  const modeHint = h('p', { class: 'hint' }, modeText());
  const fileInput = h('input', {
    type: 'file', accept: 'video/*', hidden: true,
    onchange: (e: Event) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (f) void start(f);
    },
  });

  const history = h('section', { class: 'card', hidden: true });
  const renderHistory = (items: SessionListItem[], fromServer: boolean) => {
    if (!items.length) return;
    const local = loadSessions();
    const open = async (id: string) => {
      const found = local.find((x) => x.id === id);
      if (found) return app.go('summary', found);
      const r = await getRemote(id);
      if (r.ok) app.go('summary', r.data);
      else error.textContent = r.error;
    };
    history.hidden = false;
    history.replaceChildren(
      h('h2', {}, 'Past sessions', h('span', { class: 'hint' }, fromServer ? ' in your account' : cachedUser() ? ' on this phone' : ' on this phone only: sign in to keep them')),
      h('ul', { class: 'history' },
        items.map((x) =>
          h('li', {},
            h('button', { type: 'button', class: 'link', onclick: () => void open(x.id) },
              h('span', {}, new Date(x.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })),
              h('span', { class: 'hint' }, `${x.mode} · ${x.format} · ${fmtTime(x.duration)} · ${x.strokes} strokes`),
            ),
          ),
        ),
      ),
    );
  };
  const localItems = loadSessions().map(toListItem);
  renderHistory(localItems, false);
  if (cachedUser()) void listRemote().then((r) => {
    if (!r.ok || !history.isConnected) return;
    const remote = r.data;
    const seen = new Set(remote.map((x) => x.id));
    const merged = [...remote, ...localItems.filter((x) => !seen.has(x.id))].sort((p, q) => q.date.localeCompare(p.date));
    renderHistory(merged, true);
  });

  app.root.replaceChildren(
    h('main', { class: 'page' },
      h('header', { class: 'brand row' },
        h('div', { class: 'grow' }, h('h1', {}, 'X1 Badminton'), h('p', {}, user?.name ? h('span', {}, user.name, ' ', h('span', { class: 'chip' }, roleName(user))) : 'Badminton stroke and movement coach')),
        h('button', { type: 'button', onclick: () => app.go('account') }, user ? 'Settings' : 'Sign in'),
      ),
      (user?.isCoach || user?.isAdmin || user?.isManager || !!localItems.length) && h('nav', { class: 'tabs' },
        (user?.isCoach || user?.isAdmin || user?.isManager) && h('button', { type: 'button', onclick: () => app.go('coach') }, user.isAdmin ? 'All players' : user.isManager ? 'Academy' : 'My players'),
        !!user && h('button', { type: 'button', onclick: () => app.go('coach', { id: user.id, name: 'My progress', sessions: 0, lastSession: null }) }, 'My progress'),
      ),
      h('section', { class: 'card' },
        h('h2', {}, 'New session', h('span', { class: 'hint' }, ' starts as you left it last time')),
        segmented<'practice' | 'footwork' | 'match'>([{ value: 'practice', label: 'Practice' }, { value: 'footwork', label: 'Footwork' }, { value: 'match', label: 'Match' }], s.footwork ? 'footwork' : s.mode,
          (v) => { s.footwork = v === 'footwork'; s.mode = v === 'match' ? 'match' : 'practice'; modeHint.textContent = modeText(); saveSetup(s); }),
        modeHint,
        segmented<'singles' | 'doubles' | 'group'>([{ value: 'singles', label: 'Singles' }, { value: 'doubles', label: 'Doubles' }, { value: 'group', label: 'Group' }], s.coachView ? 'group' : s.format,
          (v) => { s.coachView = v === 'group'; s.format = v === 'singles' ? 'singles' : 'doubles'; groupHint.hidden = !s.coachView; renderPlayers(); saveSetup(s); }),
        groupHint,
        forWho,
        h('details', {}, h('summary', {}, 'Player names and racket hands'), players),
        error,
        h('div', { class: 'actions' },
          h('button', { type: 'button', class: 'primary', onclick: () => void start() }, 'Open camera'),
          h('button', { type: 'button', onclick: () => fileInput.click() }, 'Analyse a video'),
          fileInput,
        ),
        driveLine, sendBtn,
      ),
      history,
      h('details', { class: 'card tip' },
        h('summary', {}, 'Where to put the camera'),
        h('p', {}, 'Put the phone on a tripod or ledge behind your baseline, centred, at head height or higher. Hold it upright or on its side, whichever shows the whole court; the picture follows the phone, and "Turn picture" fixes it if rotation is locked. Your side should be closest to the camera.'),
      ),
    ),
  );
}
