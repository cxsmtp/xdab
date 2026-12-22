import { Session, topCue, type FeedbackRecord, type PlayerKey } from '@xdab/shared';
import { courtHomography } from '@xdab/shared';
import { describeStroke } from '@xdab/shared';
import { listenToMic, listenToVideo, type HitListener } from '../audio/listener';
import { AUTO_ACCEPT, findCourt } from '../courtFinder';
import { currentFrame, turnedSize } from '../frame';
import { prepareDrive } from '../drive';
import { PoseEngine } from '../pose/engine';
import { startRecording, type Recording } from '../videoRecorder';
import { watchShuttle } from '../shuttle/watcher';
import { PlayerFinder } from '../pose/finder';
import { SKELETON } from '@xdab/shared';
import { Tracker } from '@xdab/shared';
import { Scoreboard } from '@xdab/shared';
import { syncAll } from '../api';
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
  let tracker: Tracker, finder: PlayerFinder, lines: ReturnType<typeof projectLines>;
  const useCourt = () => {
    const H = courtHomography(app.corners)!;
    const size = turnedSize(video, app.turn);
    tracker = new Tracker(H.toCourt, setup.format);
    finder = new PlayerFinder(H.toImage, H.toCourt, size.width / size.height, setup.format === 'singles' ? 1 : 2);
    lines = projectLines(H.toImage);
  };
  useCourt();
  const board = setup.mode === 'match' ? new Scoreboard(setup.format) : null;
  // Fixed from the start so voice notes recorded during play attach to this session.
  const sessionId = crypto.randomUUID();

  const stage = createStage(video, () => app.turn);
  const canvas = h('canvas', { class: 'overlay' });
  stage.frame.append(canvas);
  const ctx = canvas.getContext('2d')!;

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
        h('span', { class: 'games' }, `${mine} strokes analysed`),
      );
    }
  };

  const chip = (f: Feedback) => h('span', { class: `chip ${f.ok ? 'ok' : 'bad'}` }, f.ok ? '✓ ' : '✗ ', f.msg);

  session.onStroke = (s: StrokeEvent) => {
    const label = describeStroke(s);
    flashes.set(s.slot, { text: label, until: performance.now() + 1400 });
    if (s.team === 'us') {
      const who = setup.format === 'doubles' ? `${session.nameOf(session.keyOf(s.slot))}: ` : '';
      feedTitle.textContent = `${who}${label} · ${s.zone} court`;
      feedChips.replaceChildren(...s.feedback.map(chip));
    } else {
      feedOpp.textContent = `Opponent: ${label.toLowerCase()}`;
    }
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
  const undoBtn = h('button', { type: 'button', onclick: () => { if (board?.undo()) renderScore(); } }, 'Undo');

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
    setAwaiting(false);
    if (res.matchWon) {
      renderScore();
      finish();
      return;
    }
    if (res.gameWon) {
      session.swapEnds();
      notice.textContent = `Game to ${teamLabel(res.gameWon)}. Ends changed: your side is now ${session.usSide === 'near' ? 'nearest' : 'furthest from'} the camera.`;
    }
    renderScore();
  }

  const pauseBtn = app.source === 'file'
    ? h('button', { type: 'button', onclick: () => { if (video.paused) void video.play(); else video.pause(); pauseBtn!.textContent = video.paused ? 'Resume' : 'Pause'; } }, 'Pause')
    : null;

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
      tracked = relocating ? [] : tracker.update(engine.detect(currentFrame(video, app.turn), finder), t);
    } catch (e) {
      notice.textContent = `Tracking error: ${(e as Error).message}`;
      return;
    }
    session.onFrame(t, tracked);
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
  let shape = `${video.videoWidth}x${video.videoHeight}`;
  const onResize = () => {
    const now = `${video.videoWidth}x${video.videoHeight}`;
    if (now === shape || stopped) return;
    shape = now;
    stage.fit();
    eyes.setTurn(app.turn);
    if (relocating) return;
    relocating = true;
    notice.textContent = 'Phone turned: finding the court again…';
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
      recording = startRecording(sessionId, app.stream, l.stream ?? null);
    });
  }

  // The shuttle is followed frame by frame, in the background where the browser allows it.
  const eyes = watchShuttle(app.source === 'camera' ? app.stream : null, app.turn, (f, w, hgt) => session.onFlight(f, w, hgt));

  // A phone that is propped up or hand-held drifts. Every few seconds the court is looked for
  // again, and the outline follows it when two looks in a row agree on a new place.
  let lastLook: ReturnType<typeof findCourt> = null;
  const recheck = setInterval(() => {
    if (stopped || relocating || video.paused) return;
    const d = findCourt(video, app.turn);
    const sure = !!d && d.confidence > AUTO_ACCEPT;
    const far = (a: { x: number; y: number }[], b: { x: number; y: number }[]) => Math.max(...a.map((c, i) => Math.hypot(c.x - b[i].x, c.y - b[i].y)));
    if (sure && lastLook && far(d!.corners, lastLook.corners) < 0.02 && far(d!.corners, app.corners) > 0.012) {
      app.corners = d!.corners;
      useCourt();
    }
    lastLook = sure ? d : null;
  }, 3000);

  function finish() {
    prepareDrive();
    if (stopped) return;
    stopped = true;
    clearInterval(recheck);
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
        fps: Math.round((allFrames * 10000) / Math.max(1, performance.now() - began)) / 10,
        video: `${video.videoWidth}x${video.videoHeight}`,
        shuttle: eyes.mode, flights: session.flightsSeen, hits: hitsHeard, eye: eyes.stats(),
      },
      flightLog: session.flightLog,
      ...(app.forPlayer ? { playerId: app.forPlayer.id, playerName: app.forPlayer.name } : {}),
      score: board ? { games: board.state.finishedGames, current: board.state.points } : undefined,
    };
    saveSession(saved);
    void syncAll();
    app.releaseMedia();
    app.go('summary', saved);
  }
  video.addEventListener('ended', finish);

  app.root.replaceChildren(
    h('div', { class: 'screen live' },
      stage.el,
      h('div', { class: 'hud top' }, scoreEl, micEl, fpsEl),
      notice,
      h('div', { class: 'hud bottom' },
        board && usBtn,
        feed,
        board && themBtn,
      ),
      h('div', { class: 'hud tools' },
        board && undoBtn,
        h('button', { type: 'button', onclick: () => { session.swapEnds(); notice.textContent = `Ends swapped: your side is now ${session.usSide === 'near' ? 'nearest' : 'furthest from'} the camera.`; } }, 'Swap ends'),
        pauseBtn,
        noteBtn,
        h('button', { type: 'button', class: 'danger', onclick: finish }, 'End'),
      ),
    ),
  );
  stage.fit();
  renderScore();
  if (app.source === 'file') { video.currentTime = 0; await video.play().catch(() => {}); }
  schedule();
}
