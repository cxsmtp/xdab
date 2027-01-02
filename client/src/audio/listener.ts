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
  /** Why the microphone is not in use, when it is not. */
  readonly error?: string;
  /** What the microphone actually gave, for working out a silent phone afterwards. */
  detail?(): Record<string, unknown>;
  stop(): void;
}

const NONE: HitListener = { active: false, stop() {} };

type Ctx = AudioContext;
const makeContext = (): Ctx | null => {
  const C = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  try { return C ? new C() : null; } catch { return null; }
};

/** Wires a source through the detector. `clock()` gives the time of "now" for that source, in seconds. */
function attach(ctx: Ctx, source: AudioNode, clock: () => number, onHit: (h: Hit) => void, audible: boolean, heard?: { peak: number; blocks: number }): () => void {
  const detector = new HitDetector(ctx.sampleRate);
  // ScriptProcessor is old but works in every phone browser without a separate worklet file.
  const node = ctx.createScriptProcessor(2048, 1, 1);
  node.onaudioprocess = (e) => {
    const block = e.inputBuffer.getChannelData(0);
    if (heard) { heard.blocks++; for (let i = 0; i < block.length; i += 8) { const v = Math.abs(block[i]); if (v > heard.peak) heard.peak = v; } }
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
  // Some phones refuse, or hang on, a microphone with the voice clean-up switched off. So: ask for the raw
  // sound first, then with only the echo canceller off, then for whatever the phone gives. Each try is given
  // a few seconds; a slow answer that arrives after that is closed again.
  const tries: MediaTrackConstraints[] = [
    { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    { echoCancellation: false },
    {},
  ];
  let stream: MediaStream | null = null;
  let why = '';
  let used = -1;
  for (const audio of tries) {
    used++;
    const asked = navigator.mediaDevices.getUserMedia({ audio: Object.keys(audio).length ? audio : true });
    const got = await Promise.race([
      asked.then((s) => s, (e: Error) => { why = e.name || 'error'; return null; }),
      new Promise<'slow'>((r) => setTimeout(() => r('slow'), 5000)),
    ]);
    if (got === 'slow') { why = 'no answer from the microphone'; void asked.then((s) => s.getTracks().forEach((t) => t.stop()), () => {}); continue; }
    if (got && got.getAudioTracks().length) { stream = got; break; }
    // Permission refused: asking again will not help.
    if (why === 'NotAllowedError' || why === 'SecurityError') break;
  }
  if (!stream) {
    void ctx.close();
    return { ...NONE, error: why === 'NotAllowedError' ? 'microphone permission is off for this site' : why || 'no microphone' };
  }
  await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
  // Some phones keep the sound engine asleep until the screen is touched again.
  const wake = () => { if (ctx.state !== 'running') void ctx.resume().catch(() => {}); };
  document.addEventListener('pointerdown', wake);
  const heard = { peak: 0, blocks: 0 };
  const detach = attach(ctx, ctx.createMediaStreamSource(stream), () => performance.now() / 1000, onHit, false, heard);
  return {
    active: true,
    stream,
    detail() {
      const t = stream.getAudioTracks()[0];
      return { tried: used + 1, label: t?.label ?? '', muted: t?.muted ?? null, engine: ctx.state, rate: ctx.sampleRate, blocks: heard.blocks, peak: +heard.peak.toFixed(4) };
    },
    stop() {
      document.removeEventListener('pointerdown', wake);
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
