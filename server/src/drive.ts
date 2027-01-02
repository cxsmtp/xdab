/**
 * The admin's Google Drive, where each session's video and data are kept.
 *
 * Connected once from the admin screen with Google's "enter this code" sign-in (an OAuth
 * client of the type "TVs and Limited Input devices"): no web address has to be registered
 * with Google, so a client made for another site works here too. The app asks only for
 * the drive.file permission: it sees nothing in the Drive but the files it puts there.
 *
 * The connection (client id and secret, refresh token, folder) is kept in DATA_DIR/drive.json,
 * readable by the server's own user only, and never sent to a browser.
 */
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEVICE_URL = 'https://oauth2.googleapis.com/device/code';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER = 'XDab';
const CLIENT_ID = /^[\w-]{10,200}\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET = /^[\x21-\x7e]{10,200}$/;

interface Saved { clientId?: string; clientSecret?: string; refreshToken?: string; folderId?: string; since?: string }
interface Pending { clientId: string; clientSecret: string; deviceCode: string; interval: number; until: number; nextPoll: number }
export class DriveError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

let file = '';
let cfg: Saved = {};
let pending: Pending | null = null;
let access: { token: string; until: number } | null = null;

export async function loadDrive(dataDir: string) {
  file = join(dataDir, 'drive.json');
  cfg = await readFile(file, 'utf8').then((t) => JSON.parse(t) as Saved, () => ({}));
}
async function save() {
  await writeFile(file, JSON.stringify(cfg), { mode: 0o600 });
  await chmod(file, 0o600);
}

export const driveConnected = () => !!(cfg.clientId && cfg.clientSecret && cfg.refreshToken);
export const driveStatus = () => ({
  connected: driveConnected(),
  clientId: cfg.clientId ?? '',
  hasSecret: !!cfg.clientSecret,
  since: cfg.since ?? null,
  folder: FOLDER,
  waiting: !!pending && pending.until > Date.now(),
});

async function form(url: string, fields: Record<string, string>): Promise<{ status: number; data: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields), signal: AbortSignal.timeout(20000) });
  } catch {
    throw new DriveError(502, 'Could not reach Google.');
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

/**
 * The lines "Copy restore details" gives in the other portal (client id, secret, refresh
 * token): pasting them connects at once, with nothing to approve at Google.
 */
export async function useRestoreDetails(text: string) {
  const pick = (name: string) => new RegExp(`^\\s*\\w*${name}\\s*=\\s*(\\S+)\\s*$`, 'm').exec(text)?.[1] ?? '';
  const clientId = pick('CLIENT_ID'), clientSecret = pick('CLIENT_SECRET'), refreshToken = pick('REFRESH_TOKEN');
  if (!CLIENT_ID.test(clientId) || !CLIENT_SECRET.test(clientSecret) || refreshToken.length < 20) throw new DriveError(400, 'Those do not look like restore details: the client ID, client secret and refresh token lines are needed.');
  const r = await form(TOKEN_URL, { grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken });
  if (r.status !== 200 || typeof r.data.access_token !== 'string') throw new DriveError(400, `Google did not accept those details (${String(r.data.error ?? r.status)}).`);
  // The folder is this site's own: the other site's folder stays as it is.
  cfg = { clientId, clientSecret, refreshToken, since: new Date().toISOString() };
  access = null;
  pending = null;
  await save();
}

/** Start connecting: Google gives a short code for the admin to enter at google.com/device. */
export async function startConnect(input: { clientId?: unknown; clientSecret?: unknown }) {
  const clientId = String(input.clientId ?? '').trim() || cfg.clientId || '';
  const typed = String(input.clientSecret ?? '').trim();
  const clientSecret = typed || (clientId === cfg.clientId ? cfg.clientSecret ?? '' : '');
  if (!CLIENT_ID.test(clientId)) throw new DriveError(400, 'Client ID: it ends with .apps.googleusercontent.com.');
  if (!CLIENT_SECRET.test(clientSecret)) throw new DriveError(400, 'Client secret: copy it from the same OAuth client.');
  const r = await form(DEVICE_URL, { client_id: clientId, scope: SCOPE });
  const d = r.data;
  if (r.status !== 200 || typeof d.device_code !== 'string' || typeof d.user_code !== 'string') {
    const why = String(d.error ?? r.status);
    throw new DriveError(400, why === 'invalid_client' || why === 'unauthorized_client'
      ? 'Google did not accept this client for code sign-in: it must be of the type "TVs and Limited Input devices".'
      : `Google refused to start (${why}).`);
  }
  const interval = Math.max(5, Number(d.interval) || 5);
  pending = { clientId, clientSecret, deviceCode: d.device_code, interval, until: Date.now() + (Number(d.expires_in) || 900) * 1000, nextPoll: Date.now() + interval * 1000 };
  return { userCode: d.user_code, url: 'https://www.google.com/device', interval, expiresIn: Number(d.expires_in) || 900 };
}

/** Ask Google whether the code has been approved yet. */
export async function pollConnect(): Promise<'connected' | 'pending' | 'expired' | 'denied'> {
  const p = pending;
  if (!p) return driveConnected() ? 'connected' : 'expired';
  if (Date.now() > p.until) { pending = null; return 'expired'; }
  if (Date.now() < p.nextPoll) return 'pending';
  p.nextPoll = Date.now() + p.interval * 1000;
  const r = await form(TOKEN_URL, { client_id: p.clientId, client_secret: p.clientSecret, device_code: p.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }).catch(() => null);
  if (!r || pending !== p) return 'pending';
  const err = String(r.data.error ?? '');
  if (err === 'authorization_pending') return 'pending';
  if (err === 'slow_down') { p.interval += 5; return 'pending'; }
  pending = null;
  if (err === 'access_denied') return 'denied';
  if (typeof r.data.refresh_token !== 'string') return 'expired';
  cfg = { clientId: p.clientId, clientSecret: p.clientSecret, refreshToken: r.data.refresh_token, since: new Date().toISOString() };
  access = typeof r.data.access_token === 'string' ? { token: r.data.access_token, until: Date.now() + 50 * 60_000 } : null;
  await save();
  return 'connected';
}

export async function disconnectDrive() {
  cfg = {};
  access = null;
  pending = null;
  await rm(file, { force: true });
}

async function token(): Promise<string> {
  if (!driveConnected()) throw new DriveError(409, 'Google Drive is not connected.');
  if (access && access.until > Date.now()) return access.token;
  const r = await form(TOKEN_URL, { grant_type: 'refresh_token', client_id: cfg.clientId!, client_secret: cfg.clientSecret!, refresh_token: cfg.refreshToken! });
  if (r.status !== 200 || typeof r.data.access_token !== 'string') {
    throw new DriveError(502, r.data.error === 'invalid_grant' ? 'Google Drive needs connecting again (the admin can do this on the profile screen).' : 'Google did not give access.');
  }
  access = { token: r.data.access_token, until: Date.now() + Math.max(60, (Number(r.data.expires_in) || 3600) - 120) * 1000 };
  return access.token;
}

async function api(url: string, init: RequestInit = {}): Promise<Response> {
  const tk = await token();
  try {
    return await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${tk}` }, signal: AbortSignal.timeout(30000) });
  } catch {
    throw new DriveError(502, 'Could not reach Google Drive.');
  }
}

async function folder(): Promise<string> {
  if (cfg.folderId) {
    const res = await api(`https://www.googleapis.com/drive/v3/files/${cfg.folderId}?fields=id,trashed`);
    if (res.ok && !((await res.json()) as { trashed?: boolean }).trashed) return cfg.folderId;
  }
  const res = await api('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
  });
  if (!res.ok) throw new DriveError(502, `Google Drive could not make the folder (${res.status}).`);
  cfg.folderId = ((await res.json()) as { id: string }).id;
  await save();
  return cfg.folderId;
}

/**
 * A session's zip as it sits in the Drive folder, for the analysis feed: nothing is kept on this server,
 * the bytes are passed straight through. Null when no file for that session is there.
 */
/** The session's zip in the Drive folder, if one is there. */
export async function findStored(sessionId: string): Promise<{ id: string; name: string; size: string | null } | null> {
  const parent = await folder();
  const q = encodeURIComponent(`'${parent}' in parents and name contains '${sessionId.slice(0, 8)}' and trashed = false`);
  const list = await api(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,size)&orderBy=createdTime desc&pageSize=5`);
  if (!list.ok) throw new DriveError(502, `Google Drive could not list the folder (${list.status}).`);
  const file = ((await list.json()) as { files?: { id: string; name: string; size?: string }[] }).files?.find((f) => f.name.includes(sessionId.slice(0, 8)));
  return file ? { id: file.id, name: file.name, size: file.size ?? null } : null;
}

export async function openStored(sessionId: string): Promise<{ body: ReadableStream<Uint8Array>; size: string | null; name: string } | null> {
  const file = await findStored(sessionId);
  if (!file) return null;
  const tk = await token();
  // No time limit here: a long video takes a while to pass through.
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`, { headers: { authorization: `Bearer ${tk}` } }).catch(() => null);
  if (!res?.ok || !res.body) throw new DriveError(502, 'Google Drive did not hand the file over.');
  return { body: res.body, size: file.size, name: file.name };
}

/** Makes the folder and a test file, then removes the file: proof that uploads will work. */
export async function testDrive() {
  const parent = await folder();
  const res = await api('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'xdab-connection-test.txt', parents: [parent] }),
  });
  if (!res.ok) throw new DriveError(502, `Google Drive refused a test file (${res.status}).`);
  await api(`https://www.googleapis.com/drive/v3/files/${((await res.json()) as { id: string }).id}`, { method: 'DELETE' });
}

/**
 * Opens an upload at Google for one file and returns its address. The phone sends the file
 * straight to that address: it can do nothing else with it, and the video never passes
 * through this server. `origin` is the site's own address, which Google then accepts the upload from.
 */
export async function openUpload(name: string, size: number, type: string, origin: string): Promise<string> {
  const parent = await folder();
  const res = await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-upload-content-type': type, 'x-upload-content-length': String(size), origin },
    body: JSON.stringify({ name, parents: [parent] }),
  });
  const to = res.headers.get('location');
  if (!res.ok || !to) throw new DriveError(502, `Google Drive would not start the upload (${res.status}).`);
  return to;
}
