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
  /** Following the shuttle through the picture (shared/src/vision/shuttle.ts). Sizes are pixels in a frame about `width` wide. */
  shuttle: {
    width: 848,
    /** Seconds between the frame being judged and the frames it is compared with. */
    spacing: 0.03,
    /** A longer wait than this between frames starts afresh. */
    maxFrameGap: 0.25,
    /** A candidate pixel is this much brighter than the same pixel a moment before and after. */
    brighter: 10,
    /** A pixel that changed by this much counts as moving. */
    moving: 14,
    /** Moving pixels in an 8x8 cell (of 64) that mark it as part of a person. */
    busyCell: 40,
    /** How many cells around a sighting are checked for that (0: only its own). Wider hides the shuttle as it leaves the racket. */
    busyReach: 0,
    /** A flight belongs to the rally when it starts within this many torso heights (plus a little) of the player who hit it. */
    startReach: 2,
    startSlack: 0.03,
    /** How far back in time (s) a flight is traced towards the hitter: it is usually picked up just after the hit. */
    startBack: 0.12,
    /** A flight must get this many torso heights away from the middle of the hitter's torso (arm plus racket is about 2.5). */
    leaveReach: 2.8,
    /** A flight counts as a stroke by itself only if followed this long (s) and this far (hitter torso heights). */
    aloneMinDur: 0.2,
    aloneMinTravel: 1.5,
    /** Straight or cross: sideways travel (m) below / above which a shot is called straight / cross, and the least time followed (s). */
    straightWithin: 1.0,
    crossBeyond: 1.6,
    dirMinDur: 0.25,
    /** A flight that never rises above this many torso heights below the middle of the near player's torso is on the floor. */
    floorBelow: 0.8,
    minArea: 2,
    maxArea: 70,
    maxSize: 16,
    /** Speed limits for the first step of a path, pixels per second. */
    minSpeed: 150,
    maxSpeed: 2700,
    maxSpeedSlow: 900,
    /** How far a point may be from where the path predicts: pixels, plus a share of the distance moved. */
    tolerance: 3,
    bend: 0.3,
    /** A path is dropped after this long without a point. */
    maxGap: 0.055,
    /** At a low frame rate a path may wait up to this long for its next point (s). */
    maxReach: 0.2,
    /** Speed along a path is measured over at least this long (s), and a path starts from two sightings at least minStep apart. */
    speedSpan: 0.045,
    minStep: 0.012,
    /** Allowance for frame times being off by this share of the frame interval. */
    jitter: 0.25,
    /** A spot that has held this many sightings lately is something lying still. A sighting counts after heatDelay and fades over heatLife (s). */
    heatLimit: 6,
    heatDelay: 0.35,
    heatLife: 2,
    /** Points and pixels travelled before a path counts as a flight. */
    minPoints: 6,
    minTravel: 25,
    /** Steps of a real flight stay within this factor of its typical speed. */
    steady: 3,
    /** Share of the distance covered that must be straight-line travel. */
    straight: 0.6,
    /** More candidates than this in one frame: too busy to begin a new path from. */
    maxCandidates: 30,
    /** More than this many means the camera itself moved: nothing in such a frame can be trusted. */
    shakeCandidates: 120,
    /** A flight is taken to have been hit at most this long before it was first seen. */
    maxBackdate: 0.35,
    /** A stroke within this time of a flight's start is the same hit. */
    sameAsStroke: 0.45,
    /** Stroke type from the flight. Lengths are in torso heights of the hitter as seen in the picture. */
    highRise: 2.2,
    fastSpeed: 9,
    slowSpeed: 3.5,
  },
  audio: {
    /**
     * 0: strokes are decided by what is seen alone. In a hall with several courts most of the hits heard
     * belong to other courts (61 in a 32-second rally of about 20 strokes), and letting them confirm or
     * veto swings lost real strokes. The hits are still recorded with the session.
     */
    decide: 0,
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
    weakSwing: 3.0,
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
    /**
     * A sound with nobody swinging at least this fast (m/s) is not a stroke, unless the shuttle is seen leaving.
     * A hall is full of other courts' hits, so the picture has to agree with the sound.
     */
    minSwing: 2.0,
    /**
     * The sides take turns. The same side is credited twice in a row only if there was time for
     * an unheard hit in between (seconds) and its swing was this many times faster than anyone's
     * on the other side.
     */
    missedHitGap: 0.6,
    missedHitRatio: 2,
    /** An unexplained clear hit this long (s) after our stroke, and no later than `replyWithin`, is the opponent's reply. Off (0): on a real drill video every such hit came from another court. */
    replyAfter: 0.4,
    replyWithin: 0,
    /** The same side hitting again after this long (s) fits shuttles being fed to it. */
    feedGap: 0.9,
    /** Hits this many dB above / below the player's usual level count as hard / soft. */
    hardAbove: 4,
    softBelow: -5,
    /** Without any hit heard for this long, fall back to detecting strokes from the swing alone. */
    silentAfter: 20,
  },
  classify: {
    /** Wrist height above the shoulder line, in torso lengths. */
    overheadHeight: 0.5,
    /**
     * Seen from behind, the hand's speed peaks late in the follow-through, when the hand is already low,
     * so the height is also looked for over this time (s) before that peak.
     */
    raiseLookBack: 0.7,
    /** The racket hand (once it is known which) this far above the shoulders in that time means an overhead stroke. */
    raisedHeight: 0.15,
    /** A hand that goes up past raiseOn and comes back below raiseOff within raiseMax seconds is an overhead stroke even when no fast swing was seen. */
    raiseOn: 0.4,
    raiseOff: 0.1,
    raiseMax: 1.2,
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
  /** How large (torso, as a share of the picture's height) and how often (readings a second) a player must be seen for technique to be judged. */
  detail: {
    fineTorso: 0.07,
    fineRate: 8,
    coarseTorso: 0.04,
    coarseRate: 4,
  },
  /** Telling shuttle play from practice without a shuttle (see Session.playVerdict). */
  play: {
    /** A hit this close (s) to a swing's peak goes with it. */
    together: 0.15,
    /** Fewer swings than this say nothing either way. */
    minSwings: 8,
    /** Swings-with-a-hit this many standard deviations above chance: a shuttle is being hit. At or below `noneZ`: it is not. */
    playZ: 1.5,
    noneZ: 0.5,
  },
  rally: {
    /** Seconds without any stroke before the rally is considered over. */
    gap: 4.0,
    /**
     * A rally starts from players in position, as a service does: the first stroke only counts if its
     * player stood still (within `setRadius` m) and upright (torso at least this share of its full
     * height) for `setFor` seconds at some point in the `setLookBack` seconds before. Until then nothing
     * is counted or coached: people fetching shuttles or chatting between rallies swing their arms too.
     */
    startSet: 1,
    setFor: 0.7,
    setRadius: 0.5,
    setUpright: 0.7,
    setLookBack: 3.2,
    /** A swing from each side this close together (s) is an exchange under way, whoever was standing how. */
    exchange: 2.5,
  },
  movement: {
    maxSpeed: 9,
    reactSpeed: 1.0,
    reactWindow: 1.0,
    splitWindow: 0.3,
    splitAmplitude: 0.09,
    recoverWindow: 1.6,
    recoverRadius: 1.3,
    recoverGain: 0.4,
    /**
     * Off: where to stand after a shot depends on the shot, the opponent and the player's own reading of
     * the rally, and on a real clip this check called 5 of 6 positions wrong. Until it can be checked
     * against a coach's eye it is not given as a fault; the footwork table shows the times instead.
     */
    coverCheck: 0,
    /** The covering spot leans this share of the way (at most `coverShiftMax` m) towards the side the shuttle was played to. */
    coverShift: 0.3,
    coverShiftMax: 0.7,
  },
  track: {
    minVisibility: 0.35,
    courtMargin: 1.5,
    staleAfter: 2.0,
  },
};
