import { Session, topCue, type FeedbackRecord, type PlayerKey } from '@xdab/shared';
import { courtHomography } from '@xdab/shared';
import { describeStroke } from '@xdab/shared';
import { listenToMic, listenToVideo, type HitListener } from '../audio/listener';
import { AUTO_ACCEPT, findCourt } from '../courtFinder';
import { currentFrame, layScreen, saveTurn, turnedSize } from '../frame';
import { LyingCheck } from '../upright';
import { PoseEngine } from '../pose/engine';
import { saveMap, startRecording, type Recording } from '../videoRecorder';
import { watchShuttle } from '../shuttle/watcher';
import { PlayerFinder } from '../pose/finder';
import { SKELETON } from '@xdab/shared';
import { Tracker } from '@xdab/shared';
import { Scoreboard } from '@xdab/shared';
import { cachedUser, syncAll } from '../api';
import { VERSION } from '../version';
import { setZoom, zoomRange } from '../camera';
import { saveSession } from '../storage';
import type { Feedback, SavedSession, SessionSetup, SlotId, StrokeEvent, Team, TrackedPose } from '@xdab/shared';
import { createStage, type App } from './app';
import { projectLines } from './court';
import { h } from './dom';
import { addNote, recordButton } from './notes';

const COLOR: Record<Team, string> = { us: '#3ddc84', them: '#ffb454' };

let cached: { key: string; engine: Promise<PoseEngine> } | null = null;

/**
 * Start loading the pose model (reused if the settings haven't changed).
 * Adding ?cpu to the address runs it on the processor instead of the graphics chip, for troubleshooting.
 */
export function warmEngine(setup: SessionSetup): Promise<PoseEngine> {
  const key = setup.model;
  if (cached?.key !== key) {
    cached?.engine.then((e) => e.close(), () => {});
    const engine = PoseEngine.create(setup.model, new URLSearchParams(location.search).has('cpu') ? 'CPU' : undefined);
    cached = { key, engine };
    engine.catch(() => { if (cached?.engine === engine) cached = null; });
  }
  return cached.engine;
}

function speak(msg: string) {
  if (!('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  speechSynthesis.speak(new SpeechSynthesisUtterance(msg));
}

export async function liveScreen(app: App) {
  const { video, setup } = app;
  const engine = await warmEngine(setup);
  const session = new Session(setup);
  // The court outline can be found again mid-session (the phone was turned), so these are replaceable.
  let tracker!: Tracker, finder!: PlayerFinder, lines: ReturnType<typeof projectLines>;
  const useCourt = () => {
    const H = courtHomography(app.corners)!;
    const size = turnedSize(video, app.turn);
    // When the outline only shifts (a hand-held phone), the players being followed are kept.
    if (tracker && finder) { tracker.setCourt(H.toCourt); finder.setCourt(H.toImage, H.toCourt); }
    else {
      tracker = new Tracker(H.toCourt, setup.format);
      finder = new PlayerFinder(H.toImage, H.toCourt, size.width / size.height, setup.format === 'singles' ? 1 : 2);
    }
    lines = projectLines(H.toImage);
    session.toImage = H.toImage;
    finder.coachFar = session.usSide === 'far';
    finder.everyone = !!setup.coachView;
  };
  useCourt();
  session.countStrokes = !setup.footwork;
  const board = setup.mode === 'match' ? new Scoreboard(setup.format) : null;
  // Fixed from the start so voice notes recorded during play attach to this session.
  const sessionId = crypto.randomUUID();
  let videoBegan = 0;

  const stage = createStage(video, () => app.turn);
  const root = h('div', { class: 'screen live' });
  const canvas = h('canvas', { class: 'overlay' });
  stage.frame.append(canvas);
  const ctx = canvas.getContext('2d')!;
  // The shuttle is drawn on its own layer, as often as it is seen (the players' outlines update more slowly).
  const shuttleLayer = h('canvas', { class: 'overlay' });
  stage.frame.append(shuttleLayer);
  const sctx = shuttleLayer.getContext('2d')!;
  let trail: { x: number; y: number; at: number }[] = [];
  const drawShuttle = (dots: { id: number; x: number; y: number }[]) => {
    const now = performance.now();
    const aspect = stage.frame.clientWidth / Math.max(1, stage.frame.clientHeight);
    for (const d of dots) if (session.dotCounts(d.id, d.x, d.y, aspect)) trail.push({ x: d.x, y: d.y, at: now });
    trail = trail.filter((p) => now - p.at < 700);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(stage.frame.clientWidth * dpr), hgt = Math.round(stage.frame.clientHeight * dpr);
    if (shuttleLayer.width !== w || shuttleLayer.height !== hgt) { shuttleLayer.width = w; shuttleLayer.height = hgt; }
    sctx.clearRect(0, 0, w, hgt);
    trail.forEach((p, i) => {
      const last = i === trail.length - 1;
      sctx.globalAlpha = last ? 1 : 0.15 + 0.6 * (1 - (now - p.at) / 700);
      sctx.fillStyle = '#ff2d2d';
      sctx.beginPath();
      sctx.arc(p.x * w, p.y * hgt, (last ? 7 : 3.5) * dpr, 0, Math.PI * 2);
      sctx.fill();
      if (last) { sctx.strokeStyle = '#fff'; sctx.lineWidth = 2 * dpr; sctx.stroke(); }
    });
    sctx.globalAlpha = 1;
  };
  const fade = setInterval(() => { if (trail.length) drawShuttle([]); }, 120);

  const flashes = new Map<SlotId, { text: string; until: number }>();
  let stopped = false;
  let frames = 0, fps = 0, fpsMark = performance.now();
  let allFrames = 0, hitsHeard = 0;
  const began = performance.now();
  let lastSeenUs = performance.now();
  let awaitingWinner = false;

  // ---- HUD -----------------------------------------------------------------
  const scoreEl = h('div', { class: 'score' });
  const fpsEl = h('span', { class: 'fps' });
  const micEl = h('span', { class: 'mic', title: 'Whether shuttle hits are being heard' });
  const notice = h('div', { class: 'notice', role: 'status' });
  const feedTitle = h('div', { class: 'feed-title' }, 'Waiting for the first stroke…');
  const feedChips = h('div', { class: 'chips' });
  const feedOpp = h('div', { class: 'feed-opp' });
  const feed = h('div', { class: 'feed', 'aria-live': 'polite' }, feedTitle, feedChips, feedOpp);

  const teamLabel = (team: Team) => {
    const n = setup.format === 'singles' ? 1 : 2;
    const keys = Array.from({ length: n }, (_, i) => `${team}${i + 1}` as PlayerKey);
    return keys.map((k) => session.nameOf(k)).join(' / ');
  };

  const renderScore = () => {
    if (board) {
      const s = board.state;
      const dot = (t: Team) => (s.server === t && !s.matchWinner ? h('span', { class: 'serve-dot', title: 'Serving' }) : null);
      scoreEl.replaceChildren(
        h('span', { class: 'team us' }, dot('us'), teamLabel('us')),
        h('span', { class: 'pts' }, `${s.points.us} : ${s.points.them}`),
        h('span', { class: 'team them' }, teamLabel('them'), dot('them')),
        h('span', { class: 'games' }, `Games ${s.games.us}-${s.games.them} · serve from ${board.serviceCourt}`),
      );
    } else {
      const mine = session.strokes.filter((x) => x.team === 'us').length;
      scoreEl.replaceChildren(
        h('span', { class: 'pts small' }, `Rally ${session.rallies.length + (session.rallyLive ? 1 : 0)}`),
        h('span', { class: 'games' }, session.rallyLive || !mine ? `${mine} strokes analysed` : `${mine} strokes · waiting for players in position`),
      );
    }
  };

  const chip = (f: Feedback) => h('span', { class: `chip ${f.ok ? 'ok' : 'bad'}` }, f.ok ? '✓ ' : '✗ ', f.msg);

  session.onStroke = (s: StrokeEvent) => {
    if (finder && s.team === 'us') finder.attendUntil = performance.now() + 1800;
    const label = describeStroke(s);
    flashes.set(s.slot, { text: label, until: performance.now() + 1400 });
    if (s.team === 'us') {
      const who = setup.format === 'doubles' ? `${session.nameOf(session.keyOf(s.slot))}: ` : '';
      feedTitle.textContent = `${who}${label} · ${s.zone} court`;
      feedChips.replaceChildren(...s.feedback.map(chip));
    } else {
      feedOpp.textContent = `Opponent: ${label.toLowerCase()}`;
    }
    // A new rally has begun and nobody said who won the last one: by the rules its winner is whoever serves now.
    if (board && awaitingWinner && session.serveBy) awardAuto(session.serveBy);
    setAwaiting(false);
    renderScore();
  };
  session.onMovement = (f: FeedbackRecord) => {
    if (!f.ok) feedChips.append(chip(f));
  };
  session.onRallyEnd = (r, cues) => {
    const cue = topCue(cues);
    feedOpp.textContent = `Rally ${r.index} over: ${r.shots} shot${r.shots === 1 ? '' : 's'}`;
    if (cue) {
      feedChips.replaceChildren(chip(cue));
      feedTitle.textContent = 'Focus for the next rally';
      if (setup.voice) speak(cue.msg);
    }
    if (board && !r.winner) setAwaiting(true);
    renderScore();
  };

  const usBtn = h('button', { type: 'button', class: 'point us', onclick: () => award('us') }, '+ Us');
  const themBtn = h('button', { type: 'button', class: 'point them', onclick: () => award('them') }, '+ Them');
  const undoBtn = h('button', { type: 'button', onclick: () => { if (board?.undo()) { scoreLog.push({ t: Math.round(session.elapsed), undo: true }); renderScore(); } } }, 'Undo');
  /** Every point as it was given, by the app or by hand, and every undo: the record the scoring is checked against later. */
  const scoreLog: NonNullable<NonNullable<SavedSession['score']>['log']> = [];
  /** The app's own call for the rally that just ended. A tap on Undo and then the right side corrects it. */
  function awardAuto(team: Team) {
    if (!board || board.state.matchWinner) return;
    const last = session.rallies[session.rallies.length - 1];
    if (last && !last.winner) last.winner = team;
    board.rallyWon(team);
    scoreLog.push({ t: Math.round(session.elapsed), rally: last?.index, team, by: 'auto' });
    notice.textContent = `Point given to ${team === 'us' ? 'us' : 'them'} by the app (they serve now). Wrong? Tap Undo, then the right side.`;
    window.setTimeout(() => { if (notice.textContent?.startsWith('Point given')) notice.textContent = ''; }, 5000);
  }

  function setAwaiting(on: boolean) {
    awaitingWinner = on;
    usBtn.classList.toggle('pulse', on);
    themBtn.classList.toggle('pulse', on);
    if (on) notice.textContent = 'Rally over: who won the point?';
    else if (notice.textContent?.startsWith('Rally over')) notice.textContent = '';
  }

  function award(team: Team) {
    if (!board) return;
    session.finishRally(team);
    const res = board.rallyWon(team);
    scoreLog.push({ t: Math.round(session.elapsed), rally: session.rallies.length, team, by: 'hand' });
    setAwaiting(false);
    if (res.matchWon) {
      renderScore();
      finish();
      return;
    }
    if (res.gameWon) {
      session.swapEnds();
      if (finder) finder.coachFar = session.usSide === 'far';
      sideBtn.textContent = session.usSide === 'near' ? 'Coaching: near' : 'Coaching: far';
      notice.textContent = `Game to ${teamLabel(res.gameWon)}. Ends changed: your side is now ${session.usSide === 'near' ? 'nearest' : 'furthest from'} the camera.`;
    }
    renderScore();
  }

  const pauseBtn = app.source === 'file'
    ? h('button', { type: 'button', onclick: () => { if (video.paused) void video.play(); else video.pause(); pauseBtn!.textContent = video.paused ? 'Resume' : 'Pause'; } }, 'Pause')
    : null;

  // Admin only: say what is happening right now, so the recording can be checked against it later.
  const marks: NonNullable<SavedSession['marks']> = [];
  const tagPanel = h('div', { class: 'tags', hidden: true });
  const tagNow = h('span', { class: 'fps' });
  const peopleEl = h('span', { class: 'fps' });
  const current: Record<string, string> = {};
  const TAGS: { kind: 'activity' | 'people' | 'stroke' | 'direction'; title: string; values: string[]; many?: boolean }[] = [
    { kind: 'activity', title: 'What is going on', values: ['Match', 'Rally', 'Hand feeding', 'Racket feeding', 'Single stroke', 'Footwork only', 'Break'] },
    { kind: 'people', title: 'People on this court', values: ['1', '2', '3', '4', '5+'] },
    // The names used on court. Several can be on at once: a practice rally is usually toss and drop, or smash and defence.
    { kind: 'stroke', title: 'Strokes being practised (pick all that apply)', many: true, values: ['Toss', 'Drop', 'Smash', 'Half smash', 'Flat', 'Net', 'Lift', 'Defence', 'Serve'] },
    { kind: 'direction', title: 'Direction', values: ['Straight', 'Cross', 'Both'] },
  ];
  for (const g of TAGS) {
    const row = h('div', { class: 'seg' });
    const on = new Set<string>();
    for (const v of g.values) {
      const b = h('button', { type: 'button', onclick: () => {
        if (!g.many) on.clear();
        if (g.many && on.has(v)) on.delete(v); else on.add(v);
        const value = g.values.filter((x) => on.has(x)).join(' + ') || 'Any';
        current[g.kind] = value;
        marks.push({ t: session.elapsed, kind: g.kind, value });
        if (g.kind === 'activity') session.countStrokes = value !== 'Footwork only' && value !== 'Break';
        if (g.kind === 'activity' && value !== 'Any') session.playTagged = session.countStrokes;
        if (g.kind === 'activity') session.footworkTagged = value === 'Footwork only' && session.strokes.length === 0;
        [...row.querySelectorAll('button')].forEach((x) => x.classList.toggle('on', on.has(x.textContent ?? '')));
        tagNow.textContent = ['activity', 'people', 'stroke', 'direction'].map((k) => current[k]).filter(Boolean).join(' · ');
      } }, v);
      row.append(b);
    }
    tagPanel.append(h('div', { class: 'tag-title' }, g.title), row);
  }
  tagPanel.append(h('button', { type: 'button', class: 'primary', onclick: () => (tagPanel.hidden = true) }, 'Done'));
  const tagBtn = cachedUser()?.isAdmin ? h('button', { type: 'button', onclick: () => (tagPanel.hidden = !tagPanel.hidden) }, 'Tag') : null;

  // Zoom can be changed while recording; the court is found again by itself a moment later.
  const zr = app.source === 'camera' ? zoomRange(app.stream) : null;
  const zoomSteps = zr ? [...new Set([zr.min, 1, 1.5, 2, 3, 5, zr.max].filter((z) => z >= zr.min && z <= zr.max))].sort((a, b) => a - b) : [];
  const zoomBtn = zoomSteps.length > 1 ? h('button', { type: 'button', onclick: () => {
    const now = zoomRange(app.stream)?.now ?? zoomSteps[0];
    const next = zoomSteps.find((z) => z > now + 0.01) ?? zoomSteps[0];
    void setZoom(app.stream, next).then(() => {
      zoomBtn!.textContent = `Zoom ${next}x`;
      marks.push({ t: session.elapsed, kind: 'activity', value: `Zoom ${next}x` });
      notice.textContent = 'Zoom changed: finding the court again…';
      setTimeout(() => { if (notice.textContent?.startsWith('Zoom changed')) notice.textContent = ''; }, 4000);
    });
  } }, `Zoom ${zr!.now}x`) : null;

  // Who is being coached: normally the player nearest the camera, but in a feeding drill the feeder may stand nearest.
  const sideBtn = h('button', { type: 'button', onclick: () => {
    session.swapEnds();
    if (finder) finder.coachFar = session.usSide === 'far';
    sideBtn.textContent = session.usSide === 'near' ? 'Coaching: near' : 'Coaching: far';
    marks.push({ t: session.elapsed, kind: 'activity', value: `Coaching the ${session.usSide} side` });
    notice.textContent = `Now coaching the player ${session.usSide === 'near' ? 'nearest' : 'furthest from'} the camera.`;
  } }, 'Coaching: near');

  const noteBtn = recordButton(
    '● Coach note',
    (recording) => {
      void addNote({ sessionId, own: true }, 'coach', { recording });
      notice.textContent = 'Coach note saved with this session.';
    },
    (msg) => (notice.textContent = msg),
  );

  // ---- frame loop ----------------------------------------------------------
  const draw = (tracked: TrackedPose[]) => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(stage.frame.clientWidth * dpr), hgt = Math.round(stage.frame.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }
    ctx.clearRect(0, 0, w, hgt);
    ctx.lineWidth = 1 * dpr;
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.beginPath();
    for (const [a, b] of lines) { ctx.moveTo(a.x * w, a.y * hgt); ctx.lineTo(b.x * w, b.y * hgt); }
    ctx.stroke();

    const now = performance.now();
    ctx.font = `600 ${13 * dpr}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    for (const p of tracked) {
      const team = session.teamOf(p.slot);
      ctx.strokeStyle = COLOR[team];
      ctx.lineWidth = (team === 'us' ? 3 : 2) * dpr;
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (const [a, b] of SKELETON) {
        ctx.moveTo(p.image[a].x * w, p.image[a].y * hgt);
        ctx.lineTo(p.image[b].x * w, p.image[b].y * hgt);
      }
      ctx.stroke();
      const flash = flashes.get(p.slot);
      const text = flash && flash.until > now ? flash.text : setup.format === 'doubles' ? session.nameOf(session.keyOf(p.slot)) : '';
      if (text) {
        const x = p.image[0].x * w, y = p.image[0].y * hgt - 16 * dpr;
        const tw = ctx.measureText(text).width + 12 * dpr;
        ctx.fillStyle = 'rgba(0,0,0,0.65)';
        ctx.fillRect(x - tw / 2, y - 15 * dpr, tw, 20 * dpr);
        ctx.fillStyle = COLOR[team];
        ctx.fillText(text, x, y);
      }
    }
  };

  const useVfc = typeof video.requestVideoFrameCallback === 'function';
  const schedule = () => {
    if (stopped) return;
    if (useVfc) video.requestVideoFrameCallback((_now, meta) => tick(meta.mediaTime));
    else requestAnimationFrame(() => tick(video.currentTime));
  };
  let lastMedia = -1;
  const tick = (mediaTime: number) => {
    if (stopped) return;
    schedule();
    if (video.readyState < 2 || video.paused || video.ended) return;
    if (!useVfc && mediaTime === lastMedia) return;
    lastMedia = mediaTime;
    const now = performance.now();
    const t = app.source === 'file' ? mediaTime : now / 1000;
    let tracked: TrackedPose[] = [];
    try {
      eyes.frame(video, t);
      const raw = relocating ? [] : engine.detect(currentFrame(video, app.turn), finder);
      tracked = relocating ? [] : tracker.update(raw, t);
      // People lying along the picture mean it is sideways (a phone on its side with rotation locked): stand it up.
      if (!relocating && uprightFixes < 2) for (const p of raw) {
        const im = p.image;
        if (!im || im.length < 25 || [11, 12, 23, 24].some((i) => (im[i].visibility ?? 1) < 0.5)) continue;
        const extra = lying.add({ x: (im[11].x + im[12].x) / 2, y: (im[11].y + im[12].y) / 2 }, { x: (im[23].x + im[24].x) / 2, y: (im[23].y + im[24].y) / 2 }, turnedSize(video, app.turn).width / turnedSize(video, app.turn).height);
        if (extra) {
          uprightFixes++;
          app.turn = ((app.turn + extra) % 360) as typeof app.turn;
          saveTurn(app.turn);
          refind('The picture was sideways: turned it upright and finding the court again…');
          break;
        }
      }
    } catch (e) {
      notice.textContent = `Tracking error: ${(e as Error).message}`;
      return;
    }
    session.onFrame(t, tracked);
    if (setup.coachView && finder && session.elapsed - peopleT >= 2 && people.length < 9000) {
      peopleT = session.elapsed;
      const c = finder.count();
      people.push(Math.round(peopleT), c.near, c.far);
      peopleEl.textContent = `${c.near + c.far} on court`;
    }
    // Once the session has settled, keep a small picture of each coached player so they can be named later.
    if (allFrames % 20 === 10) for (const p of tracked) if (session.teamOf(p.slot) === 'us') snap(p);
    // How big the coached player is in the picture: too small and neither the body nor the shuttle can be read well.
    for (const p of tracked) if (session.teamOf(p.slot) === 'us') {
      const ys = p.image.map((q) => q.y), tall = Math.max(...ys) - Math.min(...ys);
      sizeSum += tall; sizeN++;
      if (sizeN % 150 === 0 && sizeSum / sizeN < 0.15 && !notice.textContent) {
        notice.textContent = 'Your player is small in the picture. Move the phone closer or tap Zoom.';
        setTimeout(() => { if (notice.textContent?.startsWith('Your player is small')) notice.textContent = ''; }, 6000);
      }
    }
    allFrames++;
    draw(tracked);

    if (tracked.some((p) => session.teamOf(p.slot) === 'us')) {
      if (notice.textContent?.startsWith("Can't see")) notice.textContent = '';
      lastSeenUs = now;
    } else if (now - lastSeenUs > 3000 && !awaitingWinner && !notice.textContent) {
      notice.textContent = "Can't see your player on your half. Check the camera view and court corners.";
    }
    frames++;
    if (now - fpsMark > 1000) {
      fps = Math.round((frames * 1000) / (now - fpsMark));
      frames = 0; fpsMark = now;
      fpsEl.textContent = `${fps} fps`;
      fpsEl.classList.toggle('slow', fps < 15);
      micEl.textContent = `${!ears?.active ? 'mic off' : session.hearing ? 'hearing hits' : 'listening'} · shuttle ${session.flightsSeen}${recording?.active ? ' · rec' : ''}`;
      micEl.classList.toggle('on', session.hearing);
    }
  };

  // ---- lifecycle -----------------------------------------------------------
  let wakeLock: WakeLockSentinel | null = null;
  const keepAwake = async () => {
    try { wakeLock = (await navigator.wakeLock?.request('screen')) ?? null; } catch { /* not supported or denied */ }
  };
  const onVisible = () => { if (document.visibilityState === 'visible') void keepAwake(); };
  document.addEventListener('visibilitychange', onVisible);
  void keepAwake();

  // The phone was turned mid-session: the picture has a new shape, so find the court again by itself.
  let relocating = false;
  const lying = new LyingCheck();
  let uprightFixes = 0;
  let shape = `${video.videoWidth}x${video.videoHeight}`;
  const onResize = () => {
    const now = `${video.videoWidth}x${video.videoHeight}`;
    if (now === shape || stopped) return;
    shape = now;
    refind('Phone turned: finding the court again…');
  };
  /** The picture has a new shape or a new way up: everything that depends on it starts over from a fresh court. */
  const refind = (why: string) => {
    if (app.source === 'camera') layScreen(root, app.turn);
    stage.fit();
    eyes.setTurn(app.turn);
    lying.reset();
    if (relocating) return;
    relocating = true;
    notice.textContent = why;
    let tries = 0;
    let last: ReturnType<typeof findCourt> = null;
    const look = () => {
      if (stopped) return;
      const d = findCourt(video, app.turn);
      const sure = !!d && d.confidence > AUTO_ACCEPT;
      const agrees = sure && !!last && d!.corners.every((c, i) => Math.hypot(c.x - last!.corners[i].x, c.y - last!.corners[i].y) < 0.05);
      last = sure ? d : null;
      if (agrees) {
        app.corners = d!.corners;
        useCourt();
        relocating = false;
        notice.textContent = '';
      } else if (++tries > 40) {
        notice.textContent = "Can't find the court from here. End the session and set the camera up again.";
      } else setTimeout(look, 500);
    };
    setTimeout(look, 600);
  };
  video.addEventListener('resize', onResize);

  // Strokes are timed by the sound of the hit when it can be heard; the swing alone is the fallback.
  let ears: HitListener | null = null;
  const onHit = (hit: Parameters<Session['onHit']>[0]) => { hitsHeard++; session.onHit(hit); };
  // The session's video is kept on the phone (with the hall sound) so it can be downloaded with the data.
  let recording: Recording | null = null;
  if (app.source === 'file') ears = listenToVideo(video, onHit);
  else {
    void listenToMic(onHit).then((l) => {
      if (stopped) return l.stop();
      ears = l;
      if (!l.active) notice.textContent = `The microphone is off (${l.error ?? 'not available'}), so hits cannot be heard and the video has no sound. Check that no other app is using the microphone, then end and start again.`;
      recording = startRecording(sessionId, app.stream, l.stream ?? null);
      if (recording.active) videoBegan = Date.now();
    });
  }

  // The shuttle is followed frame by frame, in the background where the browser allows it.
  const eyes = watchShuttle(app.source === 'camera' ? app.stream : null, app.turn, (f, w, hgt) => { session.onFlight(f, w, hgt); }, drawShuttle);

  // A phone that is propped up or hand-held drifts. Every few seconds the court is looked for
  // again, and the outline follows it when two looks in a row agree on a new place.
  let lastLook: ReturnType<typeof findCourt> = null;
  // In the hand the court is looked for again straight away (twice a second) for as long as it keeps shifting.
  let recheck = 0;
  let unsettled = 0;
  const lookAgain = () => {
    if (stopped) return;
    recheck = window.setTimeout(lookAgain, unsettled > 0 ? 500 : 3000);
    // A court the user placed by hand is theirs: it is not moved for them.
    if (relocating || video.paused || app.diag?.byHand) return;
    const d = findCourt(video, app.turn);
    const sure = !!d && d.confidence > AUTO_ACCEPT;
    const far = (a: { x: number; y: number }[], b: { x: number; y: number }[]) => Math.max(...a.map((c, i) => Math.hypot(c.x - b[i].x, c.y - b[i].y)));
    const moved = sure && far(d!.corners, app.corners) > 0.012;
    unsettled = moved ? 4 : Math.max(0, unsettled - 1);
    // Two looks that agree, or one the finder is very sure of, move the outline.
    if (moved && (d!.confidence >= 0.85 || (lastLook && far(d!.corners, lastLook.corners) < 0.03))) {
      // A real shift of the camera (not a tremble): the shuttle search compares pictures, so it is blind while the phone moves.
      if (far(d!.corners, app.corners) > 0.05) {
        courtMoves++;
        const nowT = performance.now();
        moveTimes.push(nowT);
        while (moveTimes.length && nowT - moveTimes[0] > 20000) moveTimes.shift();
        if (moveTimes.length >= 3) {
          notice.textContent = 'The phone keeps moving, so the shuttle cannot be followed. Put it on a stand.';
          setTimeout(() => { if (notice.textContent?.startsWith('The phone keeps moving')) notice.textContent = ''; }, 6000);
        }
      }
      app.corners = d!.corners;
      useCourt();
    }
    lastLook = sure ? d : null;
  };
  recheck = window.setTimeout(lookAgain, 3000);

  /** A still of the court with every shuttle flight that counted drawn on it. */
  function shuttlePicture(): Promise<Blob> {
    const f = currentFrame(video, app.turn);
    const scale = Math.min(1, 1280 / Math.max(f.width, f.height));
    const pic = document.createElement('canvas');
    pic.width = Math.round(f.width * scale); pic.height = Math.round(f.height * scale);
    const c = pic.getContext('2d')!;
    c.drawImage(f.src, 0, 0, pic.width, pic.height);
    c.fillStyle = 'rgba(0,0,0,0.35)';
    c.fillRect(0, 0, pic.width, pic.height);
    c.lineWidth = 2; c.lineJoin = 'round';
    for (const path of session.flightPaths) {
      c.strokeStyle = '#ff2d2d';
      c.beginPath();
      for (let i = 0; i < path.length; i += 2) c[i ? 'lineTo' : 'moveTo'](path[i] * pic.width, path[i + 1] * pic.height);
      c.stroke();
      // hollow ring where it was first seen, solid dot where it was last seen
      c.beginPath(); c.arc(path[0] * pic.width, path[1] * pic.height, 5, 0, Math.PI * 2); c.strokeStyle = '#fff'; c.stroke();
      c.beginPath(); c.arc(path[path.length - 2] * pic.width, path[path.length - 1] * pic.height, 4, 0, Math.PI * 2); c.fillStyle = '#ffd400'; c.fill();
    }
    c.fillStyle = '#fff'; c.font = '600 18px system-ui, sans-serif';
    c.fillText(`${VERSION}  ·  ${new Date().toLocaleString()}`, 14, pic.height - 12);
    c.fillText(`Shuttle flights followed: ${session.flightPaths.length}  ·  ignored: ${session.flightsElsewhere} not from a player, ${session.flightsWithin} arm or racket`, 14, 26);
    return new Promise((resolve) => pic.toBlob((b) => resolve(b ?? new Blob()), 'image/jpeg', 0.85));
  }

  let sizeSum = 0, sizeN = 0, courtMoves = 0;
  const people: number[] = [];
  let peopleT = -10;
  const moveTimes: number[] = [];
  const photos: Record<string, string> = {};
  const photoSize: Record<string, number> = {};
  function snap(p: TrackedPose) {
    const xs = p.image.map((q) => q.x), ys = p.image.map((q) => q.y);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const key = session.keyOf(p.slot);
    // Keep the largest (closest, clearest) view seen so far.
    if (!(y1 - y0 > (photoSize[key] ?? 0) * 1.15) || y1 - y0 < 0.08) return;
    const f = currentFrame(video, app.turn);
    const pad = 0.15 * (y1 - y0);
    const sx = Math.max(0, (x0 - pad)) * f.width, sy = Math.max(0, (y0 - pad)) * f.height;
    const sw = Math.min(f.width - sx, (x1 - x0 + 2 * pad) * f.width), sh = Math.min(f.height - sy, (y1 - y0 + 2 * pad) * f.height);
    if (sw < 8 || sh < 8) return;
    const k = Math.min(1, 200 / sh);
    const cv = document.createElement('canvas');
    cv.width = Math.round(sw * k); cv.height = Math.round(sh * k);
    cv.getContext('2d')!.drawImage(f.src, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
    photos[key] = cv.toDataURL('image/jpeg', 0.7);
    photoSize[key] = y1 - y0;
  }

  function finish() {
    if (stopped) return;
    stopped = true;
    clearTimeout(recheck);
    clearInterval(fade);
    void shuttlePicture().then((b) => saveMap(sessionId, b));
    eyes.stop();
    // The recording must be closed before the camera is released, and stored before the microphone goes.
    const saving = recording?.stop();
    void (saving ?? Promise.resolve()).then(() => ears?.stop());
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    session.finishRally();
    document.removeEventListener('visibilitychange', onVisible);
    video.removeEventListener('ended', finish);
    video.removeEventListener('resize', onResize);
    void wakeLock?.release();
    stage.dispose();
    const saved: SavedSession = {
      id: sessionId,
      date: new Date().toISOString(),
      setup: structuredClone(setup),
      summary: session.summary(),
      log: session.strokeLog(),
      info: {
        version: VERSION,
        diag: { ...(app.diag ?? {}), uprightFixes, corners: app.corners.map((c) => [+c.x.toFixed(4), +c.y.toFixed(4)]), turn: app.turn, playerSize: sizeN ? +(sizeSum / sizeN).toFixed(3) : null, courtMoves, ...(ears?.detail ? { sound: ears.detail() } : {}) },
        fps: Math.round((allFrames * 10000) / Math.max(1, performance.now() - began)) / 10,
        video: `${video.videoWidth}x${video.videoHeight}`,
        mic: ears?.active ? 'on' : `off: ${ears?.error ?? 'not started'}`,
        shuttle: eyes.mode, flights: session.flightsSeen, hits: hitsHeard, eye: eyes.stats(),
      },
      flightLog: session.flightLog,
      flightPaths: session.flightPaths,
      moves: session.moveLog,
      ...(people.length ? { people } : {}),
      ...(Object.keys(photos).length ? { photos } : {}),
      ...(marks.length ? { marks } : {}),
      // Frame times run on the page's own clock; this turns the first one into real time.
      ...(app.source === 'camera' && session.firstT !== null
        ? { clock: { start: Math.round(Date.now() - (performance.now() - session.firstT * 1000)), ...(videoBegan ? { video: videoBegan } : {}), zone: -new Date().getTimezoneOffset() } }
        : {}),
      ...(app.forPlayer ? { playerId: app.forPlayer.id, playerName: app.forPlayer.name } : {}),
      score: board ? { games: board.state.finishedGames, current: board.state.points, ...(scoreLog.length ? { log: scoreLog } : {}) } : undefined,
    };
    saveSession(saved);
    void syncAll();
    app.releaseMedia();
    app.go('summary', saved);
  }
  video.addEventListener('ended', finish);

  root.append(
      stage.el,
      h('div', { class: 'hud top' }, scoreEl, micEl, fpsEl, peopleEl, tagNow),
      tagPanel,
      notice,
      h('div', { class: 'hud bottom' },
        board && usBtn,
        feed,
        board && themBtn,
      ),
      h('div', { class: 'hud tools' },
        board && undoBtn,
        sideBtn,
        pauseBtn,
        zoomBtn,
        tagBtn,
        noteBtn,
        h('button', { type: 'button', class: 'danger', onclick: finish }, 'End'),
      ),
  );
  app.root.replaceChildren(root);
  if (app.source === 'camera') layScreen(root, app.turn);
  stage.fit();
  renderScore();
  if (app.source === 'file') { video.currentTime = 0; await video.play().catch(() => {}); }
  schedule();
}
