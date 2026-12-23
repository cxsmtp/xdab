import { VERSION } from './version';
/**
 * Sends each session's zip (video + data) to the admin's Google Drive, folder "XDab".
 * The admin connects the Drive once; after that every signed-in phone asks the server
 * where to send its file and uploads straight to Google. The video never passes through
 * the XDab server and no phone ever holds the Drive's keys.
 */
import { api } from './api';

const K = { on: 'xdab.drive.on', done: 'xdab.drive.done' };

/** Remembered from the server: whether the admin has connected a Drive. */
export const setDriveOn = (on: boolean | undefined) => localStorage.setItem(K.on, on ? '1' : '0');
export const driveOn = () => localStorage.getItem(K.on) === '1';
export const driveSent = (id: string) => (localStorage.getItem(K.done) ?? '').split(',').includes(id);

export async function sendToDrive(sessionId: string, file: Blob): Promise<void> {
  const r = await api<{ url: string }>('POST', `sessions/${sessionId}/drive-upload`, { size: file.size, version: VERSION });
  if (!r.ok) throw new Error(r.error);
  const put = await fetch(r.data.url, { method: 'PUT', headers: { 'content-type': 'application/zip' }, body: file }).catch(() => null);
  if (!put) throw new Error('The upload to Google Drive was interrupted');
  if (!put.ok) throw new Error(`Google Drive answered ${put.status}`);
  const done = (localStorage.getItem(K.done) ?? '').split(',').filter(Boolean);
  localStorage.setItem(K.done, [...done, sessionId].slice(-300).join(','));
}

// ---- admin: connecting the Drive ------------------------------------------------
export interface DriveStatus { connected: boolean; clientId: string; hasSecret: boolean; since: string | null; folder: string; waiting: boolean }
export const driveStatus = () => api<DriveStatus>('GET', 'admin/drive');
export const driveConnect = (clientId: string, clientSecret: string) => api<{ userCode: string; url: string; interval: number; expiresIn: number }>('POST', 'admin/drive/connect', { clientId, clientSecret });
export const drivePoll = () => api<{ state: 'connected' | 'pending' | 'expired' | 'denied'; status: DriveStatus }>('POST', 'admin/drive/poll', {});
export const driveRestore = (text: string) => api<DriveStatus>('POST', 'admin/drive/restore', { text });
export const driveTest = () => api<{ ok: true }>('POST', 'admin/drive/test', {});
export const driveDisconnect = () => api<DriveStatus>('DELETE', 'admin/drive');
