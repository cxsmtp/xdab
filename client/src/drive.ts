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
import { PiecesError, sendInPieces, type PieceAnswer } from './pieces';

const K = { on: 'xdab.drive.on', done: 'xdab.drive.done', err: 'xdab.drive.err', gone: 'xdab.drive.gone', open: 'xdab.drive.open' };

/** Remembered from the server: whether the admin has connected a Drive. */
export const setDriveOn = (on: boolean | undefined) => localStorage.setItem(K.on, on ? '1' : '0');
export const driveOn = () => localStorage.getItem(K.on) === '1';
export const driveSent = (id: string) => (localStorage.getItem(K.done) ?? '').split(',').includes(id);

const progress = new Map<string, number>();
/** How far the upload now running has got (0 to 1), or null when none is. */
export const driveProgress = () => (progress.size ? Math.min(...progress.values()) : null);
interface OpenUpload { url: string; size: number; mark: string }
const openUploads = (): Record<string, OpenUpload> => { try { return JSON.parse(localStorage.getItem(K.open) ?? '{}'); } catch { return {}; } };
function keepUpload(id: string, v: OpenUpload | null) {
  const all = openUploads();
  if (v) all[id] = v; else delete all[id];
  const ids = Object.keys(all);
  for (const old of ids.slice(0, Math.max(0, ids.length - 20))) delete all[old];
  localStorage.setItem(K.open, JSON.stringify(all));
}
/** A fingerprint of the zip's start (the session data) and end (its index): the video in between never changes. */
async function markOf(file: Blob): Promise<string> {
  try {
    const part = new Blob([file.slice(0, 8e6), file.slice(Math.max(8e6, file.size - 2e6))]);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await part.arrayBuffer()));
    return [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return `none-${Math.random()}`; }
}
/**
 * Sends one piece to an open Google upload (or, with no piece, asks how much Google has). Google answers
 * 308 with the range it holds while the file is incomplete, and 200 or 201 once it is whole.
 */
function sendPiece(url: string, piece: Blob | null, at: number, total: number): Promise<PieceAnswer> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', url);
    x.setRequestHeader('Content-Range', piece ? `bytes ${at}-${at + piece.size - 1}/${total}` : `bytes */${total}`);
    x.timeout = 120_000;
    x.onload = () => {
      let range: string | null = null;
      try { range = x.status === 308 ? x.getResponseHeader('Range') : null; } catch { /* not readable */ }
      const m = range ? /(\d+)\s*$/.exec(range) : null;
      // With no range given: nothing is held (when asking), or unknown (after a piece).
      resolve({ status: x.status, done: x.status === 200 || x.status === 201, next: m ? Number(m[1]) + 1 : piece ? -1 : 0 });
    };
    x.onerror = x.ontimeout = x.onabort = () => reject(new Error('connection lost'));
    x.send(piece);
  });
}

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
    const newUpload = async () => {
      const r = await api<{ url: string }>('POST', `sessions/${sessionId}/drive-upload`, { size: file.size, version: VERSION });
      if (!r.ok) throw new Error(r.error);
      return r.data.url;
    };
    // An upload that was cut off (the app closed, the signal dropped) carries on from where Google has it,
    // as long as the file is the very same one.
    const mark = await markOf(file);
    const kept = openUploads()[sessionId];
    let url = kept && kept.size === file.size && kept.mark === mark ? kept.url : '';
    let at = 0;
    if (url) {
      const st = await sendPiece(url, null, 0, file.size).catch(() => null);
      if (st?.done) at = file.size;
      else if (st?.status === 308) { at = Math.max(0, st.next); tell('resume', `from ${Math.round(at / 1e6)} of ${Math.round(size / 1e6)} MB`); }
      else url = '';
    }
    if (!url) { url = await newUpload(); keepUpload(sessionId, { url, size: file.size, mark }); }
    const target = url;
    try {
      if (at < file.size) await sendInPieces(file, at, (piece, from, total) => sendPiece(target, piece, from, total), { progress: (p) => progress.set(sessionId, p) });
    } catch (e) {
      const pe = e instanceof PiecesError ? e : null;
      if (pe?.dead) keepUpload(sessionId, null);
      // Pieces never got going at all on this phone: send it in one go, as before.
      if (pe && pe.at === 0 && at === 0 && navigator.onLine) {
        tell('whole', String(pe.message).slice(0, 80));
        keepUpload(sessionId, null);
        const put = await fetch(await newUpload(), { method: 'PUT', headers: { 'content-type': 'application/zip' }, body: file }).catch(() => null);
        if (!put) throw new Error('The upload to Google Drive was interrupted');
        if (!put.ok) throw new Error(`Google Drive answered ${put.status}`);
      } else if (pe && !pe.dead) throw new Error(`${pe.message} at ${Math.round(pe.at / 1e6)} of ${Math.round(size / 1e6)} MB; it carries on from there next time`);
      else throw e;
    }
    keepUpload(sessionId, null);
    const done = (localStorage.getItem(K.done) ?? '').split(',').filter(Boolean);
    localStorage.setItem(K.done, [...done, sessionId].slice(-300).join(','));
  })().then(() => { localStorage.removeItem(K.err); tell('sent', `${Math.round(size / 1e6)} MB in ${Math.round((Date.now() - t0) / 1000)} s`); }, (e) => {
    tell('failed', `${String((e as Error).message ?? e).slice(0, 200)} after ${Math.round((Date.now() - t0) / 1000)} s, ${Math.round(size / 1e6)} MB, ${navigator.onLine ? 'online' : 'offline'}`);
    // Kept so the home screen can say what went wrong, and so the next session's data carries it for diagnosis.
    localStorage.setItem(K.err, JSON.stringify({ id: sessionId.slice(0, 8), msg: String((e as Error).message ?? e).slice(0, 160), at: new Date().toISOString() }));
    throw e;
  }).finally(() => { running.delete(sessionId); progress.delete(sessionId); });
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
