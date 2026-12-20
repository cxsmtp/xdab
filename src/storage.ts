import type { SessionSummary } from './analysis/session';
import type { Pt, SessionSetup } from './types';

export interface SavedSession {
  id: number;
  date: string;
  setup: SessionSetup;
  summary: SessionSummary;
  score?: { games: { us: number; them: number }[]; current: { us: number; them: number } };
}

const KEY = 'xdab.sessions';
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

export const loadSessions = () => read<SavedSession[]>(KEY, []);
export const saveSession = (s: SavedSession) => write(KEY, [s, ...loadSessions()].slice(0, 30));
export const loadSetup = () => read<SessionSetup | null>('xdab.setup', null);
export const saveSetup = (s: SessionSetup) => write('xdab.setup', s);
export const loadCorners = () => read<Pt[] | null>('xdab.corners', null);
export const saveCorners = (c: Pt[]) => write('xdab.corners', c);
