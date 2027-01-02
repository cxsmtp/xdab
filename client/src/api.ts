import { setDriveOn } from './drive';
import type { CoachListItem, Note, PlayerListItem, SavedSession, SessionListItem, User, AcademyMember, PlayerOverview } from '@xdab/shared';
import { allPendingNotes, removePendingNote, savePendingNote } from './notesStore';
import { loadSessions, markSynced } from './storage';

/**
 * Client for the XDab server, which is served from the same origin as the app.
 * Everything recorded is saved on the phone first; uploads happen when the
 * player is signed in and the server is reachable (courts often have no signal).
 */
const TOKEN_KEY = 'xdab.token';
const USER_KEY = 'xdab.user';
const url = (path: string) => new URL(`api/${path}`, document.baseURI).href;

export type Result<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export function cachedUser(): User | null {
  try {
    return getToken() ? (JSON.parse(localStorage.getItem(USER_KEY) ?? 'null') as User | null) : null;
  } catch {
    return null;
  }
}
function remember(token: string | null, user: User | null) {
  if (token === null) localStorage.removeItem(TOKEN_KEY);
  else localStorage.setItem(TOKEN_KEY, token);
  if (user === null) localStorage.removeItem(USER_KEY);
  else localStorage.setItem(USER_KEY, JSON.stringify(user));
}

/** For modules that add their own calls. */
export const api = <T>(method: string, path: string, body?: unknown) => request<T>(method, path, body);
async function request<T>(method: string, path: string, body?: unknown, raw?: { blob: Blob; type: string }): Promise<Result<T>> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (raw) headers['content-type'] = raw.type;
  else if (body !== undefined) headers['content-type'] = 'application/json';
  try {
    const res = await fetch(url(path), {
      method, headers, body: raw ? raw.blob : body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(raw ? 60000 : 12000),
    });
    const isJson = res.headers.get('content-type')?.includes('application/json');
    if (!isJson) return { ok: false, status: res.status, error: 'The server is not available.' };
    const data = await res.json();
    if (!res.ok) {
      // A token the server no longer knows means we are signed out.
      if (res.status === 401 && token) remember(null, null);
      return { ok: false, status: res.status, error: (data as { error?: string }).error ?? 'Request failed.' };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, error: 'No connection to the server.' };
  }
}

// ---- account ---------------------------------------------------------------
export const requestCode = (email: string) => request<{ ok: true; devCode?: string }>('POST', 'auth/request', { email });
export async function verifyCode(email: string, code: string) {
  const r = await request<{ token: string; user: User; isNew: boolean }>('POST', 'auth/verify', { email, code });
  if (r.ok) remember(r.data.token, r.data.user);
  return r;
}
export async function refreshUser(): Promise<User | null> {
  if (!getToken()) return null;
  const r = await request<User>('GET', 'me');
  if (r.ok) remember(getToken(), r.data);
  return r.ok ? r.data : cachedUser();
}
export async function updateProfile(patch: { name?: string; isCoach?: boolean; coachId?: string | null; headId?: string | null; invite?: 'accept' | 'decline'; hand?: 'R' | 'L' | 'auto' }) {
  const r = await request<User>('PATCH', 'me', patch);
  if (r.ok) remember(getToken(), r.data);
  return r;
}
export async function signOut(everywhere = false) {
  await request('POST', everywhere ? 'auth/logout?all=1' : 'auth/logout');
  remember(null, null);
}
export interface Academy { head: { id: string; name: string } | null; canEdit: boolean; members: AcademyMember[] }
export const getAcademy = () => request<Academy>('GET', 'academy');
export const addMember = (email: string, name: string, role: 'coach' | 'manager') => request<{ ok: true }>('POST', 'academy/members', { email, name, role });
export const removeMember = (id: string) => request<{ ok: true }>('DELETE', `academy/members/${id}`);
export const movePlayer = (id: string, coachId: string) => request<{ ok: true }>('PATCH', `academy/players/${id}`, { coachId });
export const searchCoaches = (q: string) => request<CoachListItem[]>('GET', `coaches?q=${encodeURIComponent(q)}`);
export const createProfile = (email: string, name: string, isCoach: boolean, hand: 'R' | 'L' | 'auto' = 'auto') =>
  request<{ id: string; name: string }>('POST', 'admin/users', { email, name, isCoach, hand });

/**
 * Whether this server can email sign-in codes. Until it can, nobody is able to
 * sign in, so the app stays usable without an account; once it can, an account
 * is required. The last known answer is remembered for offline starts.
 */
export const signInAvailable = () => localStorage.getItem('xdab.signin') !== 'off';
export async function checkSignIn(): Promise<boolean> {
  const r = await request<{ ok: boolean; mail: boolean; devCodes?: boolean; videoDrive?: boolean; videoStore?: boolean }>('GET', 'health');
  if (r.ok) localStorage.setItem('xdab.videostore', r.data.videoStore ? 'on' : 'off');
  if (r.ok) setDriveOn(r.data.videoDrive);
  if (r.ok) localStorage.setItem('xdab.signin', r.data.mail || r.data.devCodes ? 'on' : 'off');
  return signInAvailable();
}
/** True when the app must show the sign-in or profile screen before anything else. */
export const needsAccount = () => signInAvailable() && !cachedUser()?.name;
export const listPlayers = () => request<PlayerListItem[]>('GET', 'players');
export const invitePlayer = (email: string, name: string) => request<{ ok: true }>('POST', 'players', { email, name });
export const removePlayer = (id: string) => request<{ ok: true }>('DELETE', `players/${id}`);
export const playerOverview = (id: string) => request<PlayerOverview>('GET', `players/${id}/overview`);
/** What this person is in the app, in one or two words. */
export const roleName = (u: User | null) => (!u ? '' : u.isAdmin ? 'Admin' : u.isManager ? 'Manager' : u.isCoach ? (u.head ? 'Coach' : 'Head coach') : 'Player');

// ---- sessions --------------------------------------------------------------
export const listRemote = (player?: string) => request<SessionListItem[]>('GET', player ? `sessions?player=${player}` : 'sessions');
export const overlapping = (id: string) => request<(SessionListItem & { owner: string })[]>('GET', `sessions/${id}/overlapping`);
export const getRemote = (id: string) => request<SavedSession>('GET', `sessions/${id}`);
export const deleteRemote = (id: string) => request<{ ok: true }>('DELETE', `sessions/${id}`);

// ---- notes -----------------------------------------------------------------
export const listNotes = (sessionId: string) => request<Note[]>('GET', `sessions/${sessionId}/notes`);
export const deleteNote = (id: string) => request<{ ok: true }>('DELETE', `notes/${id}`);
export async function fetchNoteAudio(id: string): Promise<Blob | null> {
  try {
    const res = await fetch(url(`notes/${id}/audio`), { headers: { authorization: `Bearer ${getToken()}` } });
    return res.ok ? await res.blob() : null;
  } catch {
    return null;
  }
}

let syncing: Promise<void> | null = null;

/** Upload every session and note the server doesn't have yet. Safe to call often. */
export function syncAll(): Promise<void> {
  syncing ??= doSync().finally(() => (syncing = null));
  return syncing;
}

async function doSync() {
  if (!getToken()) return;
  for (const s of loadSessions()) {
    if (s.synced) continue;
    const { synced: _synced, ...body } = s;
    const r = await request<{ id: string }>('PUT', `sessions/${s.id}`, body);
    if (r.ok) markSynced(s.id);
    else if (r.status === 0 || r.status === 401) return; // offline or signed out: try again later
  }
  const mine = new Set(loadSessions().filter((s) => s.synced).map((s) => s.id));
  for (const n of await allPendingNotes()) {
    // A note on one of our own sessions waits until that session has been uploaded.
    if (n.own && !mine.has(n.sessionId)) continue;
    if (!n.metaSynced) {
      const r = await request<Note>('PUT', `sessions/${n.sessionId}/notes/${n.id}`, {
        kind: n.kind, role: n.role, text: n.text, duration: n.duration, createdAt: n.createdAt,
      });
      if (!r.ok) {
        if (r.status === 0 || r.status === 401) return;
        continue;
      }
      n.metaSynced = true;
      await savePendingNote(n);
    }
    if (n.blob) {
      const r = await request('PUT', `notes/${n.id}/audio`, undefined, { blob: n.blob, type: n.mime ?? n.blob.type });
      if (!r.ok) {
        if (r.status === 0 || r.status === 401) return;
        continue;
      }
    }
    await removePendingNote(n.id);
  }
}

// ---- session video -----------------------------------------------------------
const PIECE = 4 * 1024 * 1024;
const VIDEO_DONE = 'xdab.video.done';
/** Whether the server keeps session videos at all (off unless its owner has given it space). */
export const serverKeepsVideo = () => localStorage.getItem('xdab.videostore') === 'on';
export const videoStored = (id: string) => (localStorage.getItem(VIDEO_DONE) ?? '').split(',').includes(id);
/** Whether this session's zip is in Google Drive, for anyone allowed to see the session. */
export const driveCopy = (id: string) => request<{ have: boolean; size: number }>('GET', `sessions/${id}/drive`);
/** A one-use address the browser can download that zip from. */
export const driveTicket = (id: string) => request<{ ticket: string }>('POST', `sessions/${id}/zip-ticket`, {});
export const remoteVideo = (id: string) => request<{ size: number; done: boolean }>('GET', `sessions/${id}/video/have`);

/**
 * Sends a session's video to the XDab server in pieces, carrying on from wherever an
 * earlier try stopped. `progress` is told the share sent so far (0 to 1).
 */
export async function uploadVideo(id: string, video: Blob, progress: (share: number) => void): Promise<Result<{ done: boolean }>> {
  const type = video.type.includes('mp4') ? 'video/mp4' : 'video/webm';
  const have = await remoteVideo(id);
  if (!have.ok) return have;
  let at = have.data.done ? video.size : Math.min(have.data.size, video.size);
  let failures = 0;
  while (at < video.size) {
    const piece = video.slice(at, at + PIECE);
    const r = await request<{ size: number; done: boolean }>('PUT', `sessions/${id}/video?at=${at}&total=${video.size}`, undefined, { blob: piece, type });
    if (r.ok) { at = r.data.done ? video.size : r.data.size; failures = 0; progress(at / video.size); continue; }
    if (r.status === 409) { const again = await remoteVideo(id); if (!again.ok) return again; at = again.data.size; }
    else if (r.status === 0 && failures < 3) await new Promise((ok) => setTimeout(ok, 2000 * 2 ** failures));
    else return r;
    if (++failures > 4) return { ok: false, status: r.status, error: r.error };
  }
  const done = (localStorage.getItem(VIDEO_DONE) ?? '').split(',').filter(Boolean);
  localStorage.setItem(VIDEO_DONE, [...done, id].slice(-300).join(','));
  return { ok: true, data: { done: true } };
}
export async function fetchVideo(id: string): Promise<Blob | null> {
  try {
    const res = await fetch(url(`sessions/${id}/video`), { headers: { authorization: `Bearer ${getToken()}` } });
    return res.ok ? await res.blob() : null;
  } catch {
    return null;
  }
}
