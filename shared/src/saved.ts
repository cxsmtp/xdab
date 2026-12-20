import type { SessionSummary } from './analysis/session';
import type { SessionSetup } from './types';

/** One finished session as stored on the phone and on the server. */
export interface SavedSession {
  /** UUID generated on the phone, so saving the same session twice is harmless. */
  id: string;
  date: string;
  setup: SessionSetup;
  summary: SessionSummary;
  score?: { games: { us: number; them: number }[]; current: { us: number; them: number } };
}

/** The short form the server returns when listing sessions. */
export interface SessionListItem {
  id: string;
  date: string;
  mode: SessionSetup['mode'];
  format: SessionSetup['format'];
  duration: number;
  strokes: number;
}

export const toListItem = (s: SavedSession): SessionListItem => ({
  id: s.id,
  date: s.date,
  mode: s.setup.mode,
  format: s.setup.format,
  duration: s.summary.duration,
  strokes: s.summary.strokeTotal.us,
});
