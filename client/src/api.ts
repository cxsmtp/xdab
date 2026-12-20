import type { SavedSession, SessionListItem } from '@xdab/shared';
import { loadSessions, markSynced } from './storage';

/**
 * Talks to the XDab server, which is served from the same origin as the app.
 * Every call is best-effort: courts often have poor signal, and the app may
 * also be hosted as plain static files with no server at all. Sessions are
 * always saved on the phone first and uploaded when the server is reachable.
 */
const url = (path: string) => new URL(`api/${path}`, document.baseURI).href;

async function request<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(url(path), { ...init, signal: AbortSignal.timeout(8000) });
    if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export const listRemote = () => request<SessionListItem[]>('sessions');
export const getRemote = (id: string) => request<SavedSession>(`sessions/${id}`);

/** Upload every session the server doesn't have yet. */
export async function syncSessions(): Promise<void> {
  for (const s of loadSessions()) {
    if (s.synced) continue;
    const { synced: _synced, ...body } = s;
    const ok = await request<{ id: string }>(`sessions/${s.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!ok) return; // server unreachable: try again next time
    markSynced(s.id);
  }
}
