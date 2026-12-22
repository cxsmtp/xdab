import { HitDetector, type Hit } from '@xdab/shared';

/**
 * Listens for shuttle hits, either through the phone's microphone (live) or in
 * the soundtrack of a video being analysed. Hits are reported on the same
 * clock the live screen uses for video frames, so sound and picture line up.
 */
export interface HitListener {
  /** False when the microphone was refused or the browser has no audio support. */
  readonly active: boolean;
  /** The microphone stream, so the session's video can be recorded with sound. */
  readonly stream?: MediaStream;
  stop(): void;
}

const NONE: HitListener = { active: false, stop() {} };

type Ctx = AudioContext;
const makeContext = (): Ctx | null => {
  const C = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  try { return C ? new C() : null; } catch { return null; }
};

/** Wires a source through the detector. `clock()` gives the time of "now" for that source, in seconds. */
function attach(ctx: Ctx, source: AudioNode, clock: () => number, onHit: (h: Hit) => void, audible: boolean): () => void {
  const detector = new HitDetector(ctx.sampleRate);
  // ScriptProcessor is old but works in every phone browser without a separate worklet file.
  const node = ctx.createScriptProcessor(2048, 1, 1);
  node.onaudioprocess = (e) => {
    const block = e.inputBuffer.getChannelData(0);
    // The block just ended "now"; its first sample was one block length (plus input delay) ago.
    const start = clock() - block.length / ctx.sampleRate - (ctx.baseLatency || 0);
    for (const hit of detector.push(block, start)) onHit(hit);
  };
  const out = ctx.createGain();
  out.gain.value = audible ? 1 : 0;
  source.connect(node);
  node.connect(out);
  out.connect(ctx.destination);
  return () => { node.onaudioprocess = null; source.disconnect(); node.disconnect(); out.disconnect(); };
}

/** Live play: open the microphone with the phone's voice clean-up switched off, since it removes sharp clicks. */
export async function listenToMic(onHit: (h: Hit) => void): Promise<HitListener> {
  const ctx = makeContext();
  if (!ctx || !navigator.mediaDevices?.getUserMedia) return NONE;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
  } catch {
    void ctx.close();
    return NONE;
  }
  await ctx.resume().catch(() => {});
  const detach = attach(ctx, ctx.createMediaStreamSource(stream), () => performance.now() / 1000, onHit, false);
  return {
    active: true,
    stream,
    stop() {
      detach();
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
    },
  };
}

const elementSources = new WeakMap<HTMLMediaElement, { ctx: Ctx; node: MediaElementAudioSourceNode }>();

/** A recorded video: listen to its own soundtrack, timed by the video's clock. */
export function listenToVideo(video: HTMLVideoElement, onHit: (h: Hit) => void): HitListener {
  // A media element can be wired to an audio context only once, so the wiring is kept and reused.
  let wired = elementSources.get(video);
  if (!wired) {
    const ctx = makeContext();
    if (!ctx) return NONE;
    try {
      wired = { ctx, node: ctx.createMediaElementSource(video) };
    } catch {
      void ctx.close();
      return NONE;
    }
    elementSources.set(video, wired);
  }
  const { ctx, node } = wired;
  void ctx.resume().catch(() => {});
  const wasMuted = video.muted;
  video.muted = false; // a muted element sends silence to the detector; the gain below keeps it quiet instead
  const detach = attach(ctx, node, () => video.currentTime, onHit, false);
  return {
    active: true,
    stop() {
      detach();
      video.muted = wasMuted;
    },
  };
}
