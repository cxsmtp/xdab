export interface LM {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

export interface Pt {
  x: number;
  y: number;
}

/** One person as returned by the pose model for a single frame. */
export interface RawPose {
  /** Normalised image coordinates (0..1 in both axes). */
  image: LM[];
  /** Metric 3D coordinates, origin at the hip centre, y pointing down. */
  world: LM[];
}

/** Physical court half as seen by the camera: near = closest to the phone. */
export type Side = 'near' | 'far';
export type SlotId = 'near1' | 'near2' | 'far1' | 'far2';
export type Format = 'singles' | 'doubles';
export type Mode = 'practice' | 'match';
export type Team = 'us' | 'them';
export type Handedness = 'R' | 'L' | 'auto';

export interface TrackedPose extends RawPose {
  slot: SlotId;
  /** Feet position on the court in metres (see geometry.ts for the axes). */
  court: Pt;
}

export type StrokeType =
  | 'serve-low'
  | 'serve-high'
  | 'clear'
  | 'half-smash'
  | 'smash'
  | 'drop'
  | 'drive'
  | 'block'
  | 'net-kill'
  | 'net-shot'
  | 'lift';

export type StrokeCategory = 'overhead' | 'side' | 'under';
export type Zone = 'front' | 'mid' | 'rear';

export interface Feedback {
  rule: string;
  /** Short name of what was checked, e.g. "Arm extension". */
  label: string;
  ok: boolean;
  /** Coaching cue, phrased for the result (praise if ok, correction if not). */
  msg: string;
}

export interface StrokeEvent {
  id: number;
  slot: SlotId;
  team: Team;
  t: number;
  type: StrokeType;
  category: StrokeCategory;
  side: 'forehand' | 'backhand';
  hand: 'R' | 'L';
  /** Peak racket-hand speed relative to the body, m/s (approximate). */
  peakSpeed: number;
  zone: Zone;
  court: Pt;
  jump: boolean;
  /** How much of the technique could honestly be judged from the picture (see rules.detailLevel). */
  detail?: 'fine' | 'coarse' | 'none';
  /** How the stroke was noticed: the hit was heard (and a swing matched it), only the swing was seen, or the shuttle was seen leaving. */
  source?: 'heard' | 'seen' | 'shuttle';
  /** The shuttle's flight after this stroke, when it was followed: speed and rise in hitter torso heights, and seconds in view. */
  /** The shuttle was seen leaving in the right direction for this stroke. */
  shuttle?: boolean;
  flight?: { speed: number; rise: number; dur: number };
  /** Where the shot went across the court, when the shuttle was followed far enough to tell. */
  dir?: 'straight' | 'cross';
  /** Roughly where across the court (m from the left line, as the camera sees it) the shot was heading. */
  toX?: number;
  /** Where the receiver took or went for the shot (court metres), when their reaction showed it. */
  to?: Pt;
  /** What `dir` and the landing place rest on: the shuttle's flight, or the receiver's reaction. */
  by?: 'flight' | 'reaction';
  /** Set when the stroke was triggered by a heard hit: its loudness in dB against that side's usual hit. */
  loud?: number;
  feedback: Feedback[];
}

export interface RallySummary {
  index: number;
  start: number;
  end: number;
  shots: number;
  usShots: number;
  themShots: number;
  winner?: Team;
}

export interface SessionSetup {
  mode: Mode;
  /** Footwork or shadow practice with no shuttle being hit: movement is followed, strokes are not counted. */
  footwork?: boolean;
  format: Format;
  usNames: string[];
  themNames: string[];
  usHands: Handedness[];
  /** Opponents' racket hands; missing means work it out from play. */
  themHands?: Handedness[];
  voice: boolean;
  model: 'lite' | 'full';
  /**
   * Coach view: several players share the court (a feeder and a queue, or a group rally). Everyone on the
   * court is read equally, up to two on each side at a time, and the number of people is counted.
   * Players swap places, so the figures are for each position on the court, not for a named person.
   */
  coachView?: boolean;
}
