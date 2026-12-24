import type { Pt, SavedSession, SessionSetup } from '@xdab/shared';

/** A session kept on the phone; `synced` is set once the server has it. */
export interface LocalSession extends SavedSession {
  synced?: boolean;
}

const KEY = 'xdab.sessions.v2';
const read = <T>(k: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const write = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage full or unavailable: the session still shows, it just isn't kept */
  }
};

export const loadSessions = () => read<LocalSession[]>(KEY, []);
export const saveSession = (s: LocalSession) => write(KEY, [s, ...loadSessions().filter((x) => x.id !== s.id)].slice(0, 50));
export const removeSession = (id: string) => write(KEY, loadSessions().filter((x) => x.id !== id));
export const markSynced = (id: string) => write(KEY, loadSessions().map((x) => (x.id === id ? { ...x, synced: true } : x)));
export const loadSetup = () => read<SessionSetup | null>('xdab.setup', null);
export const saveSetup = (s: SessionSetup) => write('xdab.setup', s);
export const loadCorners = () => read<Pt[] | null>('xdab.corners', null);
export const saveCorners = (c: Pt[]) => write('xdab.corners', c);
