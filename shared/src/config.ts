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
    /**
     * While hits are being heard, a swing with no sound still counts as a stroke if the
     * racket hand reached this speed (m/s): the mic can miss a hit in a noisy hall.
     */
    seenOnlyPeak: 5.0,
    /** A swing this close (s) to a heard hit is that hit, not a second stroke. */
    sameAsHit: 0.3,
    /** Below this the pose model is guessing where the wrist is. */
    minWristVisibility: 0.5,
    /** The shuttle cannot be hit twice within this time by anyone (flight time across the net). */
    minBetweenHits: 0.2,
    /** One pair cannot hit twice within this time: the shuttle has to go over and come back. */
    minBetweenTeamHits: 0.45,
  },
  audio: {
    /** The band (Hz) where a shuttle hit is loud and voices and footsteps are not. */
    bandLow: 2000,
    bandHigh: 9000,
    /** Loudness is measured in steps of this many seconds. */
    step: 0.005,
    /** How many steps of history set the background level (about 0.3 s). */
    backgroundSteps: 64,
    /** A hit must be this many times louder than the background just before it. */
    minContrast: 3.0,
    /** Fainter clicks than that are still reported, but only count when a swing is seen at the same moment. */
    weakContrast: 1.8,
    /** Racket-hand speed (m/s) that must go with a faint click. */
    weakSwing: 2.0,
    /** ...and at least this loud in absolute terms (dB, 0 = full scale). */
    minLevel: -52,
    floor: 1e-4,
    /** After the threshold is crossed, look this long for the loudest point. */
    peakWindow: 0.03,
    /** Two hits cannot be closer than this. */
    minGap: 0.18,
    /** A disagreement this large (s) between the sample count and the caller's clock is a real jump. */
    clockJump: 0.75,
    /** The striker's swing peaks within this window around the sound. */
    swingBefore: 0.2,
    swingAfter: 0.1,
    /** Sound and picture are never perfectly in step: contact is looked for this long around the sound. */
    contactBefore: 0.08,
    contactAfter: 0.12,
    /** A sound with nobody swinging at least this fast (m/s) is not a stroke. */
    minSwing: 1.2,
    /**
     * The sides take turns. The same side is credited twice in a row only if there was time for
     * an unheard hit in between (seconds) and its swing was this many times faster than anyone's
     * on the other side.
     */
    missedHitGap: 0.6,
    missedHitRatio: 2,
    /** Hits this many dB above / below the player's usual level count as hard / soft. */
    hardAbove: 4,
    softBelow: -5,
    /** Without any hit heard for this long, fall back to detecting strokes from the swing alone. */
    silentAfter: 20,
  },
  classify: {
    /** Wrist height above the shoulder line, in torso lengths. */
    overheadHeight: 0.5,
    /** Hand height in the wind-up (torso lengths above the shoulders) that means the arm was raised overhead. */
    windUpHeight: 0.85,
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
