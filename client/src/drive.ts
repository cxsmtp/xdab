import { VERSION } from './version';
/**
 * Sends each session's zip (video + data) to the admin's Google Drive, folder "XDab".
 * The admin connects the Drive once; after that every signed-in phone asks the server
 * where to send its file and uploads straight to Google. The video never passes through
 * the XDab server and no phone ever holds the Drive's keys.
 */
import type { SavedSession } from '@xdab/shared';
import { api, getToken, syncAll } from './api';
import { loadSessions } from './storage';
import { loadMap, loadRecording } from './videoRecorder';
import { zip } from './zip';

const K = { on: 'xdab.drive.on', done: 'xdab.drive.done', err: 'xdab.drive.err', gone: 'xdab.drive.gone' };

/** Remembered from the server: whether the admin has connected a Drive. */
export const setDriveOn = (on: boolean | undefined) => localStorage.setItem(K.on, on ? '1' : '0');
export const driveOn = () => localStorage.getItem(K.on) === '1';
export const driveSent = (id: string) => (localStorage.getItem(K.done) ?? '').split(',').includes(id);

/** Uploads now running, by session, so that no session is sent twice and the app is not reloaded under one. */
const running = new Map<string, Promise<void>>();
export const driveBusy = () => running.size > 0;

export function sendToDrive(sessionId: string, build: () => Promise<Blob>): Promise<void> {
  const going = running.get(sessionId);
  if (going) return going;
  const tell = (what: string, msg = '') => void api('POST', `sessions/${sessionId}/drive-report`, { what, msg: `${VERSION} ${msg}` }).catch(() => {});
  const t0 = Date.now();
  let size = 0;
  const job = (async () => {
    const file = await build();
    size = file.size;
    tell('start', `${Math.round(size / 1e6)} MB`);
    const r = await api<{ url: string }>('POST', `sessions/${sessionId}/drive-upload`, { size: file.size, version: VERSION });
    if (!r.ok) throw new Error(r.error);
    const put = await fetch(r.data.url, { method: 'PUT', headers: { 'content-type': 'application/zip' }, body: file }).catch(() => null);
    if (!put) throw new Error('The upload to Google Drive was interrupted');
    if (!put.ok) throw new Error(`Google Drive answered ${put.status}`);
    const done = (localStorage.getItem(K.done) ?? '').split(',').filter(Boolean);
    localStorage.setItem(K.done, [...done, sessionId].slice(-300).join(','));
  })().then(() => { localStorage.removeItem(K.err); tell('sent', `${Math.round(size / 1e6)} MB in ${Math.round((Date.now() - t0) / 1000)} s`); }, (e) => {
    tell('failed', `${String((e as Error).message ?? e).slice(0, 200)} after ${Math.round((Date.now() - t0) / 1000)} s, ${Math.round(size / 1e6)} MB, ${navigator.onLine ? 'online' : 'offline'}`);
    // Kept so the home screen can say what went wrong, and so the next session's data carries it for diagnosis.
    localStorage.setItem(K.err, JSON.stringify({ id: sessionId.slice(0, 8), msg: String((e as Error).message ?? e).slice(0, 160), at: new Date().toISOString() }));
    throw e;
  }).finally(() => running.delete(sessionId));
  running.set(sessionId, job);
  return job;
}

/** The zip of one session: its data, its video and the shuttle picture. */
export const sessionZip = (saved: SavedSession, video: Blob, map: Blob | null) => zip([
  { name: `xdab-session-${saved.id}.json`, data: new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' }) },
  { name: `xdab-video-${saved.id}.${video.type.includes('mp4') ? 'mp4' : 'webm'}`, data: video },
  ...(map ? [{ name: `xdab-shuttle-${saved.id}.jpg`, data: map }] : []),
]);

/**
 * Sessions whose video never reached the Drive (the app was closed, or the next recording began):
 * send them now, one after another, oldest first. Called whenever the home screen opens.
 */
let sweeping = false;
export async function sendUnsent(): Promise<void> {
  if (sweeping || !driveOn() || !getToken() || !navigator.onLine) return;
  sweeping = true;
  try {
    await syncAll();
    for (const s of loadSessions().filter((x) => x.synced && !driveSent(x.id)).reverse()) {
      const video = await loadRecording(s.id);
      if (!video) {
        // Said once per session, so it is known which videos were lost on the phone and never sent.
        const gone = (localStorage.getItem(K.gone) ?? '').split(',').filter(Boolean);
        if (!gone.includes(s.id)) {
          localStorage.setItem(K.gone, [...gone, s.id].slice(-300).join(','));
          void api('POST', `sessions/${s.id}/drive-report`, { what: 'missing', msg: `${VERSION} video not on the phone` }).catch(() => {});
        }
        continue;
      }
      const map = await loadMap(s.id);
      // One that fails must not hold up the others; with no connection at all the rest are left for next time.
      try { await sendToDrive(s.id, () => sessionZip(s, video, map)); } catch { if (!navigator.onLine) break; }
    }
  } finally { sweeping = false; }
}

/** What the last failed upload said, if the latest attempt failed. */
export const driveProblem = (): { id: string; msg: string; at: string } | null => { try { return JSON.parse(localStorage.getItem(K.err) ?? 'null'); } catch { return null; } };

/** How many sessions on this phone still have a video that has not reached the Drive. */
export async function driveWaiting(): Promise<number> {
  if (!driveOn()) return 0;
  let n = 0;
  for (const s of loadSessions().filter((x) => !driveSent(x.id)).slice(0, 40)) if (await loadRecording(s.id).catch(() => null)) n++;
  return n;
}

// ---- admin: connecting the Drive ------------------------------------------------
export interface DriveStatus { connected: boolean; clientId: string; hasSecret: boolean; since: string | null; folder: string; waiting: boolean }
export const driveStatus = () => api<DriveStatus>('GET', 'admin/drive');
export const driveConnect = (clientId: string, clientSecret: string) => api<{ userCode: string; url: string; interval: number; expiresIn: number }>('POST', 'admin/drive/connect', { clientId, clientSecret });
export const drivePoll = () => api<{ state: 'connected' | 'pending' | 'expired' | 'denied'; status: DriveStatus }>('POST', 'admin/drive/poll', {});
export const driveRestore = (text: string) => api<DriveStatus>('POST', 'admin/drive/restore', { text });
export const driveTest = () => api<{ ok: true }>('POST', 'admin/drive/test', {});
export const driveDisconnect = () => api<DriveStatus>('DELETE', 'admin/drive');
