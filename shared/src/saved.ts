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
  /** Every stroke of the session, one compact row each (no video is kept). */
  log?: StrokeLogEntry[];
  /** Filled in by the server when someone else's session is read (a coach viewing a player). */
  owner?: { id: string; name: string };
  /** Set when a coach or admin recorded this session for one of their players. */
  playerId?: string;
  playerName?: string;
}

/** One stroke, reduced to the few numbers needed to review a session later. */
export interface StrokeLogEntry {
  /** Seconds from the start of the session. */
  t: number;
  /** Who hit it: us1, us2, them1, them2. */
  p: string;
  /** Rally number. */
  r: number;
  type: string;
  side: 'f' | 'b';
  zone: string;
  /** Racket-hand speed, m/s. */
  v: number;
  /** Court position in metres. */
  x: number;
  y: number;
  /** Racket hand used. */
  hand?: 'R' | 'L';
  /** h = the hit was heard, s = only the swing was seen. */
  src?: 'h' | 's';
  /** Loudness of the hit in dB against that side's usual hit, when the hit was heard. */
  db?: number;
  /** Ids of the coaching rules that failed / passed on this stroke. */
  bad?: string[];
  ok?: string[];
}

export interface User {
  id: string;
  email: string;
  name: string;
  isCoach: boolean;
  isAdmin?: boolean;
  /** The racket hand saved on the profile. */
  hand?: 'R' | 'L' | 'auto';
  coach: { id: string; name: string } | null;
}

export interface CoachListItem {
  id: string;
  name: string;
}

/** A player as their coach sees them. */
export interface PlayerListItem {
  id: string;
  name: string;
  sessions: number;
  lastSession: string | null;
  hand?: 'R' | 'L' | 'auto';
}

export interface Note {
  id: string;
  sessionId: string;
  kind: 'audio' | 'text';
  /** Whose words these are: the coach's, or the player's own. */
  role: 'coach' | 'player';
  text: string;
  /** Length of the recording in seconds (audio notes). */
  duration: number;
  createdAt: string;
  author: { id: string; name: string };
  /** True once the recording itself has reached the server. */
  hasAudio: boolean;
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
