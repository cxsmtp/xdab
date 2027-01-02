import './style.css';
import type { PlayerListItem, SessionSetup } from '@xdab/shared';
import { checkSignIn, needsAccount, refreshUser, syncAll } from './api';
import { loadTurn } from './frame';
import { showVersion } from './version';
import { loadCorners, loadSetup } from './storage';
import { DEFAULT_CORNERS, type App, type Screen } from './ui/app';
import { calibrateScreen } from './ui/calibrate';
import { liveScreen } from './ui/live';
import { setupScreen } from './ui/setup';
import { accountScreen } from './ui/account';
import { coachScreen } from './ui/coach';
import { summaryScreen, type SummaryInput } from './ui/summary';

const defaults: SessionSetup = {
  mode: 'practice', format: 'singles', usNames: [], themNames: [], usHands: ['auto', 'auto'], voice: true, model: 'lite',
};

showVersion();

const video = document.createElement('video');
video.playsInline = true;
video.muted = true;
video.setAttribute('playsinline', '');

const app: App = {
  root: document.getElementById('app')!,
  video,
  setup: { ...defaults, ...loadSetup() },
  source: 'camera',
  stream: null,
  corners: loadCorners() ?? DEFAULT_CORNERS.map((c) => ({ ...c })),
  forPlayer: null,
  turn: loadTurn(),
  go(screen: Screen, data?: unknown) {
    // Everyone needs a profile (email and name) before using the app.
    if (needsAccount()) return accountScreen(app);
    if (screen === 'setup') setupScreen(app);
    else if (screen === 'calibrate') calibrateScreen(app);
    else if (screen === 'summary') summaryScreen(app, data as SummaryInput);
    else if (screen === 'account') accountScreen(app);
    else if (screen === 'coach') void coachScreen(app, data as PlayerListItem | undefined);
    else
      liveScreen(app).catch((e: Error) => {
        app.releaseMedia();
        setupScreen(app);
        app.root.querySelector('.error')!.textContent = `Could not start the analysis: ${e.message}`;
      });
  },
  releaseMedia() {
    app.stream?.getTracks().forEach((t) => t.stop());
    app.stream = null;
    video.pause();
    video.srcObject = null;
    if (video.src.startsWith('blob:')) URL.revokeObjectURL(video.src);
    video.removeAttribute('src');
    video.load();
  },
};

app.go('setup');
// Upload anything recorded while offline, and pick up whether sign-in is required.
void Promise.all([checkSignIn(), refreshUser()]).then(() => {
  if (needsAccount() || app.root.querySelector('[data-gate]')) app.go('setup');
  void syncAll();
});
window.addEventListener('online', () => void syncAll());
