import { toListItem, type SessionListItem } from '@xdab/shared';
import { cachedUser, getRemote, listPlayers, listRemote } from '../api';
import { openCamera } from '../camera';
import { loadNewerVersion } from '../version';
import { driveBusy, driveProblem, driveWaiting, sendUnsent } from '../drive';
import { loadSessions, saveSetup } from '../storage';
import type { Handedness } from '@xdab/shared';
import type { App } from './app';
import { fmtTime, h, segmented } from './dom';

export function setupScreen(app: App) {
  void loadNewerVersion(driveBusy).then(() => sendUnsent());
  // Videos still on this phone: say so, and why, instead of leaving it to be discovered later.
  const driveLine = h('p', { class: 'hint', hidden: true });
  const sendBtn = h('button', { type: 'button', class: 'mini', hidden: true, onclick: () => { void sendUnsent().then(showDrive); window.setTimeout(showDrive, 500); } }, 'Send now');
  const showDrive = () => void driveWaiting().then((n) => {
    if (!driveLine.isConnected) return;
    const p = driveProblem();
    driveLine.hidden = sendBtn.hidden = n === 0;
    driveLine.textContent = n === 0 ? '' : `${n} session video${n === 1 ? ' is' : 's are'} still on this phone, waiting to go to Google Drive${driveBusy() ? ' (sending now: keep the app open)' : ''}.${p && !driveBusy() ? ` Last try failed: ${p.msg}.` : ''}`;
    sendBtn.hidden = n === 0 || driveBusy();
    window.setTimeout(showDrive, 5000);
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
      const select = h('select', {
        'aria-label': 'Who this session is for',
        onchange: () => {
          const p = r.data.find((x) => x.id === select.value);
          app.forPlayer = p ? { id: p.id, name: p.name } : null;
          useProfileHand(p ? p.hand : user.hand);
        },
      },
        h('option', { value: '' }, `Me (${user.name})`),
        r.data.map((p) => h('option', { value: p.id, selected: app.forPlayer?.id === p.id }, p.name)),
      );
      forWho.replaceChildren(h('span', {}, 'This session is for'), select);
      forWho.hidden = false;
    });
  } else app.forPlayer = null;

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
        h('div', { class: 'grow' }, h('h1', {}, 'X1 Badminton'), h('p', {}, 'Badminton stroke and movement coach')),
        (user?.isCoach || user?.isAdmin || user?.isManager) && h('button', { type: 'button', onclick: () => app.go('coach') }, user.isAdmin ? 'All players' : user.isManager ? 'Academy' : 'My players'),
        h('button', { type: 'button', onclick: () => app.go('account') }, user ? user.name || 'Profile' : 'Sign in'),
      ),
      h('section', { class: 'card' },
        h('h2', {}, 'Session'),
        segmented<'practice' | 'footwork' | 'match'>([{ value: 'practice', label: 'Practice' }, { value: 'footwork', label: 'Footwork (no shuttle)' }, { value: 'match', label: 'Match' }], s.footwork ? 'footwork' : s.mode,
          (v) => { s.footwork = v === 'footwork'; s.mode = v === 'match' ? 'match' : 'practice'; }),
        segmented<'singles' | 'doubles' | 'group'>([{ value: 'singles', label: 'Singles' }, { value: 'doubles', label: 'Doubles' }, { value: 'group', label: 'Group (coach view)' }], s.coachView ? 'group' : s.format,
          (v) => { s.coachView = v === 'group'; s.format = v === 'singles' ? 'singles' : 'doubles'; groupHint.hidden = !s.coachView; renderPlayers(); }),
        groupHint,
        forWho,
        driveLine, sendBtn,
        players,
      ),
      h('section', { class: 'card' },
        h('h2', {}, 'Options'),
        h('label', { class: 'toggle' },
          h('input', { type: 'checkbox', checked: s.voice, onchange: (e: Event) => (s.voice = (e.target as HTMLInputElement).checked) }),
          h('span', {}, 'Speak the main coaching cue after each rally'),
        ),
        h('div', { class: 'field' },
          h('span', {}, 'Tracking'),
          segmented([{ value: 'lite', label: 'Faster' }, { value: 'full', label: 'More accurate' }], s.model, (v) => (s.model = v)),
        ),
      ),
      h('section', { class: 'card tip' },
        h('h2', {}, 'Camera placement'),
        h('p', {}, 'Put the phone on a tripod or ledge behind your baseline, centred, at head height or higher. Hold it upright or on its side, whichever shows the whole court; the picture follows the phone, and "Turn picture" fixes it if rotation is locked. Your side should be closest to the camera.'),
      ),
      error,
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', onclick: () => void start() }, 'Open camera'),
        h('button', { type: 'button', onclick: () => fileInput.click() }, 'Analyse a video'),
        fileInput,
      ),
      history,
    ),
  );
}
