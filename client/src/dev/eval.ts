/**
 * Offline evaluation harness (development only, not part of the built app).
 * Steps through a video file frame by frame and runs the same court finder,
 * pose model, tracker and rule engine as the live screen, so results do not
 * depend on how fast this machine is.
 */
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { PoseEngine } from '../pose/engine';
import { PlayerFinder } from '../pose/finder';
import { CFG, HitDetector, type Hit, Session, SKELETON, Tracker, courtHomography, detectCourt, type Pt, type SessionSetup, type StrokeEvent } from '@xdab/shared';

export interface EvalOpts {
  url: string;
  fps?: number;
  model?: 'lite' | 'full';
  format?: 'singles' | 'doubles';
  corners?: Pt[];
  from?: number;
  to?: number;
  numPoses?: number;
  cfg?: Record<string, Record<string, number>>;
  /** Set false to ignore the soundtrack and detect strokes from the swing alone. */
  audio?: boolean;
}

async function run(o: EvalOpts) {
  for (const [g, vals] of Object.entries(o.cfg ?? {})) Object.assign((CFG as never)[g], vals);
  const video = document.createElement('video');
  video.muted = true;
  const blob = await (await fetch(o.url)).blob();
  video.src = URL.createObjectURL(blob);
  // The whole soundtrack is decoded up front and run through the same hit detector the live screen uses.
  let hits: Hit[] = [];
  if (o.audio !== false) {
    try {
      const actx = new OfflineAudioContext(1, 1, 44100);
      const buf = await actx.decodeAudioData(await blob.arrayBuffer());
      const det = new HitDetector(buf.sampleRate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < ch.length; i += 2048) hits.push(...det.push(ch.subarray(i, i + 2048), i / buf.sampleRate));
    } catch (e) { console.log('[eval] no soundtrack', String(e)); hits = []; }
    console.log('[eval] hits heard', hits.length);
  }
  const allHits = [...hits];
  if (video.readyState < 2) await new Promise((r) => (video.onloadeddata = r));
  const W = video.videoWidth, Hh = video.videoHeight;
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  canvas.width = W; canvas.height = Hh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const seek = (t: number) => new Promise<void>((r) => { video.onseeked = () => r(); video.currentTime = t; });

  const from = o.from ?? 0, to = Math.min(o.to ?? 1e9, video.duration - 0.05);
  await seek(from + 0.001);
  ctx.drawImage(video, 0, 0);
  let court: { corners: Pt[]; confidence: number; visible: number } | null = null;
  if (o.corners) court = { corners: o.corners, confidence: -1, visible: -1 };
  else {
    const s = 480 / Math.max(W, Hh);
    const small = document.createElement('canvas');
    small.width = Math.round(W * s); small.height = Math.round(Hh * s);
    const sc = small.getContext('2d')!;
    sc.drawImage(video, 0, 0, small.width, small.height);
    court = detectCourt(sc.getImageData(0, 0, small.width, small.height));
  }
  if (!court) return { error: 'no court', W, Hh };
  console.log('[eval] court', court.confidence);
  console.log('[eval] court', court.confidence);
  const H = courtHomography(court.corners)!;

  const engine = await PoseEngine.create(o.model ?? 'full', 'CPU');
  const setup: SessionSetup = { mode: 'practice', format: o.format ?? 'doubles', usNames: ['A', 'B'], themNames: ['C', 'D'], usHands: ['R', 'R'], voice: false, model: o.model ?? 'full' };
  const session = new Session(setup);
  const tracker = new Tracker(H.toCourt, setup.format);
  const strokes: StrokeEvent[] = [];
  session.onStroke = (s) => strokes.push(s);

  const finder = new PlayerFinder(H.toImage, H.toCourt, W / Hh, setup.format === 'singles' ? 1 : 2);
  const fps = o.fps ?? 30;
  const frames: { t: number; raw: number; slots: Record<string, [number, number]> }[] = [];
  const shots: Record<string, string> = {};
  const poses: unknown[] = [];
  let i = 0;
  for (let t = from; t <= to; t += 1 / fps, i++) {
    await seek(t + 0.001);
    ctx.drawImage(video, 0, 0);
    if (i % 60 === 0) console.log('[eval] frame', i);
    if (i % 60 === 0) console.log('[eval] frame', i);
    const raw = engine.detect({ src: video, width: W, height: Hh }, finder);
    const tracked = tracker.update(raw, t);
    while (hits.length && hits[0].t <= t) { const hh = hits.shift()!; if (hh.t >= from) session.onHit(hh); }
    session.onFrame(t, tracked);
    const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
    const pack = (l: { x: number; y: number; z: number; visibility?: number }[]) => l.map((q) => [r4(q.x), r4(q.y), r4(q.z), r4(q.visibility ?? 1)]);
    poses.push({ t, tracked: tracked.map((p) => ({ slot: p.slot, court: p.court, image: pack(p.image), world: pack(p.world) })) });
    const slots: Record<string, [number, number]> = {};
    for (const p of tracked) slots[p.slot] = [+p.court.x.toFixed(2), +p.court.y.toFixed(2)];
    frames.push({ t: +t.toFixed(3), raw: raw.length, slots });
    // annotate
    ctx.lineWidth = 3;
    for (const r of raw) {
      const tp = tracked.find((x) => x.image === r.image);
      ctx.strokeStyle = !tp ? '#f0f' : tp.slot.startsWith('near') ? '#3ddc84' : '#ffb454';
      ctx.beginPath();
      for (const [a, b] of SKELETON) { ctx.moveTo(r.image[a].x * W, r.image[a].y * Hh); ctx.lineTo(r.image[b].x * W, r.image[b].y * Hh); }
      ctx.stroke();
      if (tp) { ctx.fillStyle = '#fff'; ctx.font = '24px sans-serif'; ctx.fillText(tp.slot, r.image[0].x * W - 30, r.image[0].y * Hh - 20); }
    }
    const dbg = finder.debug();
    ctx.lineWidth = 1; ctx.strokeStyle = '#08f';
    for (const b of dbg.tiles) ctx.strokeRect(b.x * W, b.y * Hh, b.w * W, b.h * Hh);
    ctx.lineWidth = 2; ctx.strokeStyle = '#ff0';
    for (const b of dbg.tracks) ctx.strokeRect(b.x * W, b.y * Hh, b.w * W, b.h * Hh);
    ctx.strokeStyle = '#f33'; ctx.lineWidth = 2; ctx.beginPath();
    court.corners.forEach((c, k) => (k ? ctx.lineTo(c.x * W, c.y * Hh) : ctx.moveTo(c.x * W, c.y * Hh)));
    ctx.closePath(); ctx.stroke();
    if ((window as never as { snapEvery?: number }).snapEvery && i % (window as never as { snapEvery: number }).snapEvery === 0) shots[t.toFixed(2)] = canvas.toDataURL('image/jpeg', 0.7);
  }
  session.finishRally();
  engine.close();
  return { poses, hits: allHits, unmatched: session.unmatchedHits, W, Hh, court, strokes, frames, shots, summary: session.summary() };
}
(window as never as { runEval: typeof run }).runEval = run;

async function probe(urls: string[], delegate: 'GPU' | 'CPU' = 'GPU') {
  const fileset = await FilesetResolver.forVisionTasks('/mediapipe/wasm');
  const out: Record<string, unknown> = {};
  for (const model of ['lite', 'full', 'heavy']) {
    let lm: PoseLandmarker;
    try {
      lm = await PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: `/models/pose_landmarker_${model}.task`, delegate }, runningMode: 'IMAGE', numPoses: 2,
        minPoseDetectionConfidence: 0.3, minPosePresenceConfidence: 0.3,
      });
    } catch { continue; }
    for (const u of urls) {
      const img = new Image(); img.src = u; await img.decode();
      const t0 = performance.now();
      const r = lm.detect(img);
      out[`${model} ${u}`] = { ms: Math.round(performance.now() - t0), n: r.landmarks.length, q: r.landmarks.map((l) => +(l.reduce((s, p) => s + (p.visibility ?? 0), 0) / l.length).toFixed(2)) };
    }
    lm.close();
  }
  return out;
}
(window as never as { probe: typeof probe }).probe = probe;
