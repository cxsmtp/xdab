/**
 * Every threshold the rule engine uses lives here so it can be tuned against
 * real footage without touching the logic. Speeds are racket-hand speeds
 * relative to the body in m/s, as estimated from the pose model; they
 * under-read true hand speed, more so at low frame rates.
 */
export const CFG = {
  stroke: {
    speedOn: 3.0,
    speedOff: 1.8,
    minPeak: 3.6,
    maxSwing: 0.6,
    followThrough: 0.3,
    refractory: 0.45,
    /** Tracking gap after which a half-detected swing is discarded. */
    maxGap: 0.3,
    /** Below this the pose model is guessing where the wrist is. */
    minWristVisibility: 0.5,
    /** The shuttle cannot be hit twice within this time by anyone (flight time across the net). */
    minBetweenHits: 0.2,
    /** One pair cannot hit twice within this time: the shuttle has to go over and come back. */
    minBetweenTeamHits: 0.45,
  },
  classify: {
    /** Wrist height above the shoulder line, in torso lengths. */
    overheadHeight: 0.5,
    underHeight: -0.35,
    powerSpeed: 8.0,
    softSpeed: 5.0,
    /** Wrist drop after contact (torso lengths) that marks a smash. */
    smashDrop: 0.9,
    /** Distance from the net (m) that bounds the front and mid court. */
    frontDepth: 2.3,
    midDepth: 4.5,
    jumpRise: 0.2,
  },
  rally: {
    /** Seconds without any stroke before the rally is considered over. */
    gap: 4.0,
  },
  movement: {
    maxSpeed: 9,
    reactSpeed: 1.0,
    reactWindow: 1.0,
    splitWindow: 0.3,
    splitAmplitude: 0.09,
    recoverWindow: 1.6,
    recoverRadius: 1.3,
    recoverGain: 0.5,
  },
  track: {
    minVisibility: 0.35,
    courtMargin: 1.5,
    staleAfter: 2.0,
  },
};
