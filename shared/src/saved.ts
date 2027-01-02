import type { SessionSummary } from './analysis/session';
import type { SessionSetup } from './types';

/** One finished session as stored on the phone and on the server. */
export interface SavedSession {
  /** UUID generated on the phone, so saving the same session twice is harmless. */
  id: string;
  date: string;
  setup: SessionSetup;
  summary: SessionSummary;
  score?: {
    games: { us: number; them: number }[]; current: { us: number; them: number };
    /** Each point as given (by the app's own call or by hand) and each undo, in order, with session seconds. */
    log?: { t: number; rally?: number; team?: 'us' | 'them'; by?: 'auto' | 'hand'; undo?: boolean }[];
  };
  /** How the phone coped: pose readings per second, camera picture size, and how the shuttle was watched. */
  info?: { version?: string; diag?: Record<string, unknown>; fps: number; video: string; mic?: string; shuttle: string; flights: number; hits: number; eye?: { frames: number; fps: number; cands: number; path?: string; ms?: number } };
  /**
   * Real clock times, so that sessions recorded on different phones (one behind each player) can be lined up.
   * `start` is the moment every `t` in this file counts from; `video` is when the video recording began.
   * Both are milliseconds since 1970 (UTC) by the phone's clock; `zone` is the phone's offset from UTC in minutes.
   */
  clock?: { start: number; video?: number; zone: number };
  /** What the admin said was happening, as it happened: seconds from start, what kind of tag, and its value. */
  marks?: { t: number; kind: 'activity' | 'people' | 'stroke' | 'direction'; value: string }[];
  /** Each player's place on the court over time, by slot: t (s from start), x, y (m), repeated about four times a second. */
  moves?: Record<string, number[]>;
  /** Shuttle flights seen, one row each: start time (s), points, then start and end as shares of the picture (x0, y0, x1, y1). */
  flightLog?: number[][];
  /** Paths of the shuttle flights that counted: x, y, x, y… as shares of the picture. */
  flightPaths?: number[][];
  /** Every stroke of the session, one compact row each. */
  log?: StrokeLogEntry[];
  /** Coach view: people standing on the court over time: t (s), near side, far side, repeated every two seconds. */
  people?: number[];
  /** A small picture of each player on the coached side, by slot, so they can be named afterwards. */
  photos?: Record<string, string>;
  /** Filled in by the server when someone else's session is read (a coach viewing a player). */
  owner?: { id: string; name: string };
  /** Set when a coach or admin recorded this session for one of their players. */
  playerId?: string;
  /** Set by the server: who recorded this session, when it was not the player. */
  recordedBy?: string;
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
  /** h = the hit was heard, s = only the swing was seen, f = the shuttle's flight was seen. */
  src?: 'h' | 's' | 'f';
  /** Where the receiver took or went for the shot, court metres [x, y], judged from their reaction. */
  to?: [number, number];
  /** The shuttle's flight after the stroke: [speed, rise] in hitter torso heights (per second for speed), and seconds followed. */
  fl?: [number, number, number];
  /** s = straight, c = cross-court, when the shuttle was followed far enough to tell. */
  dir?: 's' | 'c';
  /** Roughly where across the court (m from the left line) the shot was heading, when `dir` is known. */
  tx?: number;
  /** 1 when the shuttle was seen leaving in the right direction for this stroke. */
  sh?: 1;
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
  /** The head coach of the academy this person coaches in or manages; missing for a head coach or a coach on their own. */
  head?: { id: string; name: string } | null;
  /** Sees everything the head coach sees, without being able to change the academy. */
  isManager?: boolean;
  /** A head coach has asked this person to join their academy; nothing is shared until they accept. */
  invite?: { head: string; email?: string; role: 'coach' | 'manager' | 'player' } | null;
}

/** Someone in a head coach's academy: a coach under them, or a manager. */
export interface AcademyMember {
  id: string;
  name: string;
  role: 'coach' | 'manager';
  players: number;
  /** Invited, not yet accepted: they see nothing and share nothing so far. */
  pending?: boolean;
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
  /** Whose player this is, when the list covers more than one coach. */
  coach?: { id: string; name: string } | null;
  /** Invited by this coach and not yet accepted: nothing of theirs is visible. */
  pending?: boolean;
}

/** One person's sessions added up, for the player and whoever coaches them. */
export interface PlayerOverview {
  sessions: number;
  minutes: number;
  strokes: number;
  /** Our strokes by type over the sessions counted, most frequent first. */
  types: { type: string; n: number }[];
  /** Each technique and movement check: all sessions, and the latest five against the ones before. */
  checks: { rule: string; label: string; fix: string; pass: number; total: number; recent: [number, number]; earlier: [number, number] }[];
  footwork: { trips: number; recovered: number | null };
  /** Sessions per week, oldest first, for the last eight weeks. */
  weeks: number[];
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
