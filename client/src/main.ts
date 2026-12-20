import './style.css';
import type { SavedSession, SessionSetup } from '@xdab/shared';
import { syncSessions } from './api';
import { loadCorners, loadSetup } from './storage';
import { DEFAULT_CORNERS, type App, type Screen } from './ui/app';
import { calibrateScreen } from './ui/calibrate';
import { liveScreen } from './ui/live';
import { setupScreen } from './ui/setup';
import { summaryScreen } from './ui/summary';

const defaults: SessionSetup = {
  mode: 'practice', format: 'singles', usNames: [], themNames: [], usHands: ['auto', 'auto'], voice: true, model: 'lite',
};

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
  go(screen: Screen, data?: unknown) {
    if (screen === 'setup') setupScreen(app);
    else if (screen === 'calibrate') calibrateScreen(app);
    else if (screen === 'summary') summaryScreen(app, data as SavedSession);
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
// Upload anything recorded while offline.
void syncSessions();
window.addEventListener('online', () => void syncSessions());
