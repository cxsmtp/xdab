/**
 * Sends each session's zip (video + data) to a folder called "XDab" in the user's own
 * Google Drive. The app asks Google only for permission to manage files it creates
 * itself, so it cannot see anything else in the Drive. Nothing passes through the XDab
 * server: the phone uploads straight to Google.
 */
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const K = { client: 'xdab.drive.client', on: 'xdab.drive.on', folder: 'xdab.drive.folder', done: 'xdab.drive.done' };

interface TokenClient { requestAccessToken(o?: { prompt?: string }): void }
interface TokenReply { access_token?: string; expires_in?: number; error?: string }
type Gsi = { accounts: { oauth2: { initTokenClient(o: { client_id: string; scope: string; callback(r: TokenReply): void; error_callback?(e: { type: string }): void }): TokenClient } } };

let token: { value: string; until: number } | null = null;
let asking: Promise<string> | null = null;

/** Remembered from the server's answer; empty until the site has been given a Google client ID. */
export const setDriveClient = (id: string | null | undefined) => (id ? localStorage.setItem(K.client, id) : localStorage.removeItem(K.client));
export const driveAvailable = () => !!localStorage.getItem(K.client);
export const driveOn = () => driveAvailable() && localStorage.getItem(K.on) === '1';
export const driveSent = (id: string) => (localStorage.getItem(K.done) ?? '').split(',').includes(id);

function loadGsi(): Promise<Gsi> {
  const have = (window as unknown as { google?: Gsi }).google;
  if (have?.accounts?.oauth2) return Promise.resolve(have);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.onload = () => resolve((window as unknown as { google: Gsi }).google);
    s.onerror = () => reject(new Error('Could not reach Google'));
    document.head.append(s);
  });
}

/**
 * Gets permission from Google. Must be called from a tap (Google opens a small window).
 * `ask` shows the account chooser; without it a returning user is passed straight through.
 */
function getToken(ask: boolean): Promise<string> {
  if (token && token.until > Date.now() + 60_000) return Promise.resolve(token.value);
  asking ??= loadGsi().then((g) => new Promise<string>((resolve, reject) => {
    const client = g.accounts.oauth2.initTokenClient({
      client_id: localStorage.getItem(K.client)!,
      scope: SCOPE,
      callback: (r) => {
        if (!r.access_token) return reject(new Error(r.error ?? 'Google did not give permission'));
        token = { value: r.access_token, until: Date.now() + (r.expires_in ?? 3000) * 1000 };
        resolve(r.access_token);
      },
      error_callback: (e) => reject(new Error(e.type === 'popup_closed' ? 'The Google window was closed' : 'The Google window could not open')),
    });
    client.requestAccessToken({ prompt: ask ? 'consent' : '' });
  })).finally(() => { asking = null; });
  return asking;
}

/** Turn automatic upload on (from a tap). Resolves once Google has given permission. */
export async function connectDrive(): Promise<void> {
  await getToken(true);
  localStorage.setItem(K.on, '1');
}
export function disconnectDrive() {
  localStorage.removeItem(K.on);
  localStorage.removeItem(K.folder);
  token = null;
}
/** Call from the tap that ends a session, so permission is fresh when the upload starts. */
export function prepareDrive() {
  if (driveOn()) void getToken(false).catch(() => {});
}

async function api<T>(url: string, init: RequestInit, tk: string): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${tk}` } });
  if (!res.ok) throw Object.assign(new Error(`Google Drive answered ${res.status}`), { status: res.status });
  return (await res.json()) as T;
}

async function folderId(tk: string): Promise<string> {
  const known = localStorage.getItem(K.folder);
  if (known) return known;
  const q = encodeURIComponent("name = 'XDab' and mimeType = 'application/vnd.google-apps.folder' and trashed = false");
  const found = await api<{ files: { id: string }[] }>(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`, {}, tk);
  const id = found.files[0]?.id ?? (await api<{ id: string }>('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'XDab', mimeType: 'application/vnd.google-apps.folder' }),
  }, tk)).id;
  localStorage.setItem(K.folder, id);
  return id;
}

/** Upload one session's zip. `fromTap` allows the Google window to open if permission has run out. */
export async function sendToDrive(sessionId: string, name: string, file: Blob, fromTap = false): Promise<void> {
  if (!token && !asking && !fromTap) throw new Error('Tap "Send to Google Drive" to continue');
  const tk = await getToken(false);
  let parent: string;
  try {
    parent = await folderId(tk);
  } catch (e) {
    // The folder was deleted in Drive: forget it and make a new one.
    if ((e as { status?: number }).status !== 404) throw e;
    localStorage.removeItem(K.folder);
    parent = await folderId(tk);
  }
  const start = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
    method: 'POST',
    headers: { authorization: `Bearer ${tk}`, 'content-type': 'application/json', 'x-upload-content-type': 'application/zip', 'x-upload-content-length': String(file.size) },
    body: JSON.stringify({ name, parents: [parent] }),
  });
  if (start.status === 404) localStorage.removeItem(K.folder);
  const to = start.headers.get('location');
  if (!start.ok || !to) throw new Error(`Google Drive answered ${start.status}`);
  const put = await fetch(to, { method: 'PUT', headers: { 'content-type': 'application/zip' }, body: file });
  if (!put.ok) throw new Error(`Google Drive answered ${put.status}`);
  const done = (localStorage.getItem(K.done) ?? '').split(',').filter(Boolean);
  localStorage.setItem(K.done, [...done, sessionId].slice(-200).join(','));
}
