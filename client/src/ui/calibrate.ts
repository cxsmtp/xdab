import { courtHomography, type CourtDetection, type Pt } from '@xdab/shared';
import { currentCameraId, listCameras, openCamera, quality, rememberCamera, setQuality, setZoom, zoomRange, type CameraInfo } from '../camera';
import { AUTO_ACCEPT, findCourt, viewScore } from '../courtFinder';
import { watchUpright } from '../upright';
import { driveProblem } from '../drive';
import { layScreen, nextTurn, saveTurn, touchShare } from '../frame';
import { saveCorners } from '../storage';
import { createStage, DEFAULT_CORNERS, type App } from './app';
import { projectLines } from './court';
import { h } from './dom';
import { warmEngine } from './live';

const NAMES = ['Far left corner', 'Far right corner', 'Near right corner', 'Near left corner'];
const SVG = 'http://www.w3.org/2000/svg';

/**
 * Court set-up. The app looks for the nearest court's lines by itself and, on
 * phones with several rear lenses, tries each to find the view that shows most
 * of the court. Dragging a corner switches to manual placement.
 */
export function calibrateScreen(app: App) {
  const stage = createStage(app.video, () => app.turn);
  const root = h('div', { class: 'screen calib' });
  /** A live camera that needs turning means the phone itself lies turned: lay the controls the same way. */
  const laid = () => (app.source === 'camera' ? app.turn : 0);
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 1 1');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.classList.add('overlay');
  const title = h('strong', {}, 'Looking for the court…');
  const hint = h('span', { class: 'hint' }, 'Point the camera so the court nearest to you is in view.');
  const startBtn = h('button', { type: 'button', class: 'primary', disabled: true }, 'Start');
  const camBtn = h('button', { type: 'button', hidden: true }, 'Camera');
  // Every camera the phone reports, the zoom of the one in use, and how sharp or fast the picture is.
  const picker = h('div', { class: 'tags', hidden: true });
  const fillPicker = () => {
    const now = currentCameraId(app.stream);
    const pick = async (work: () => Promise<void>) => {
      chosen = true;
      try { await work(); } catch { hint.textContent = 'That camera could not be opened.'; }
      rememberCamera(currentCameraId(app.stream));
      reframe();
      fillPicker();
    };
    const camRow = h('div', { class: 'seg' }, cameras.map((c) =>
      h('button', { type: 'button', class: c.deviceId === now ? 'on' : '', onclick: () => void pick(() => switchTo(c.deviceId)) }, c.label)));
    const z = zoomRange(app.stream);
    const steps = z ? [...new Set([z.min, 1, 2, 3, 5, 10, z.max].filter((v) => v >= z.min && v <= z.max))].sort((a, b) => a - b) : [];
    const zoomRow = h('div', { class: 'seg' }, steps.map((v) =>
      h('button', { type: 'button', class: Math.abs(v - z!.now) < 0.05 ? 'on' : '', onclick: () => void pick(() => setZoom(app.stream, v)) }, v === z!.min && v < 1 ? `Wide ${v}x` : `${v}x`)));
    const q = quality();
    const qRow = h('div', { class: 'seg' }, (['fast', 'sharp'] as const).map((v) =>
      h('button', { type: 'button', class: v === q ? 'on' : '', onclick: () => void pick(async () => { setQuality(v); await switchTo(currentCameraId(app.stream)); }) },
        v === 'fast' ? 'Fast (more frames, best for the shuttle)' : 'Sharp (full HD, fewer frames)')));
    const size = app.stream?.getVideoTracks()[0]?.getSettings();
    picker.replaceChildren(
      h('div', { class: 'tag-title' }, `Cameras this phone lets a web page use: ${cameras.length}. Android decides this list; lenses not listed are reached through zoom.`), camRow,
      h('div', { class: 'tag-title' }, steps.length > 1 ? 'Zoom of this camera (the phone switches to its tele lens by itself as you zoom in)' : 'This camera has no zoom the app can set'), zoomRow,
      h('div', { class: 'tag-title' }, `Picture${size?.width ? ` (now ${size.width}x${size.height}${size.frameRate ? `, ${Math.round(size.frameRate)} frames a second` : ''})` : ''}`), qRow,
      h('button', { type: 'button', class: 'primary', onclick: () => (picker.hidden = true) }, 'Done'),
    );
  };
  const autoBtn = h('button', { type: 'button' }, 'Place by hand');
  // For a phone lying on its side with rotation locked: the picture turns a quarter at a time.
  const turnBtn = h('button', { type: 'button', title: 'Turn the picture if players appear sideways' }, 'Turn picture');

  let left = false;
  let engineReady = false;
  let manual = false;
  let found: CourtDetection | null = null;

  const drawLines = () => {
    const H = courtHomography(app.corners);
    svg.replaceChildren();
    if (!H) return;
    projectLines(H.toImage).forEach(([a, b], i) => {
      const line = document.createElementNS(SVG, 'line');
      line.setAttribute('x1', String(a.x)); line.setAttribute('y1', String(a.y));
      line.setAttribute('x2', String(b.x)); line.setAttribute('y2', String(b.y));
      line.setAttribute('class', i === 0 ? 'net' : i <= 4 ? 'outer' : 'inner');
      svg.append(line);
    });
  };

  const placeAll: (() => void)[] = [];
  const handles = app.corners.map((_, i) => {
    const el = h('div', { class: 'handle', role: 'slider', tabIndex: 0, 'aria-label': NAMES[i] });
    const place = () => {
      el.style.left = `${app.corners[i].x * 100}%`;
      el.style.top = `${app.corners[i].y * 100}%`;
    };
    placeAll.push(place);
    const moveTo = (x: number, y: number) => {
      // A court can run past the edge of the picture, so corners may sit outside it.
      app.corners[i] = { x: Math.min(1.5, Math.max(-0.5, x)), y: Math.min(1.5, Math.max(-0.5, y)) };
      setManual();
      place();
      drawLines();
    };
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    el.addEventListener('pointermove', (e) => {
      if (!el.hasPointerCapture(e.pointerId)) return;
      const at = touchShare(stage.frame, e.clientX, e.clientY, laid());
      moveTo(at.x, at.y);
    });
    el.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d) return;
      e.preventDefault();
      moveTo(app.corners[i].x + d[0] * 0.005, app.corners[i].y + d[1] * 0.005);
    });
    return el;
  });
  const setCorners = (c: Pt[]) => {
    app.corners = c.map((p) => ({ ...p }));
    placeAll.forEach((f) => f());
    drawLines();
  };
  stage.frame.append(svg, ...handles);
  // Until a court is found, nothing is drawn: a wrong guess would only mislead.
  const showOverlay = (on: boolean) => {
    svg.style.visibility = on ? '' : 'hidden';
    handles.forEach((el) => (el.style.visibility = on ? '' : 'hidden'));
  };

  const refreshStart = () => {
    startBtn.disabled = !(engineReady && (manual || found) && courtHomography(app.corners));
  };
  function setManual() {
    if (manual) return;
    manual = true;
    showOverlay(true);
    title.textContent = 'Placing the court by hand';
    hint.textContent = 'Drag the four dots onto the outer corners of your court. The red line should run along the bottom of the net.';
    autoBtn.textContent = 'Find court again';
    refreshStart();
  }
  const setAuto = () => {
    manual = false;
    found = null;
    misses = 0;
    showOverlay(false);
    title.textContent = 'Looking for the court…';
    hint.textContent = 'Point the camera so the court nearest to you is in view.';
    autoBtn.textContent = 'Place by hand';
    refreshStart();
  };

  // ---- automatic detection ---------------------------------------------------
  let misses = 0;
  let last: CourtDetection | null = null;
  let cameras: CameraInfo[] = [];
  /** Best view seen on each camera while scanning lenses. */
  const scores = new Map<string, number>();
  let rawLabels: string[] = [];
  let scanning = false;
  const opened = performance.now();
  let courtMs: number | null = null;
  /** The user picked a camera or zoom by hand: no more automatic lens changes. */
  let chosen = false;
  let autoTurned = false;
  /** Zooming in by itself so the court fills the picture: tried once; undone if the court is then lost. */
  let autoZoom: { from: number; to: number; until: number; kept: boolean } | null = null;
  const fitZoom = (corners: { x: number; y: number }[]) => {
    const z = zoomRange(app.stream);
    if (autoZoom || chosen || !z || app.source !== 'camera') return;
    // Zoom is about the middle of the picture: every corner must stay inside, with a good third of the
    // picture's height left above the far line for the shuttle in the air.
    const top = Math.min(...corners.map((c) => c.y)) - 0.35;
    let k = Infinity;
    for (const c of corners) k = Math.min(k, 0.46 / Math.max(0.01, Math.abs(c.x - 0.5)), c.y > 0.5 ? 0.47 / (c.y - 0.5) : Infinity);
    k = Math.min(k, top < 0.5 ? 0.5 / (0.5 - top) : Infinity, z.max / z.now);
    if (!(k >= 1.2)) return;
    autoZoom = { from: z.now, to: Math.round(z.now * k * 10) / 10, until: performance.now() + 3500, kept: false };
    found = null; last = null; misses = 0;
    title.textContent = 'Zooming in on your court…';
    hint.textContent = 'One moment.';
    showOverlay(false);
    refreshStart();
    void setZoom(app.stream, autoZoom.to, false);
  };

  const switchTo = async (deviceId: string) => {
    app.stream?.getTracks().forEach((t) => t.stop());
    app.stream = await openCamera(deviceId);
    app.video.srcObject = app.stream;
    await app.video.play();
    found = null;
    misses = 0;
  };

  /** No court on this lens: try the others once each, then settle on the best. */
  const scanCameras = async () => {
    if (scanning || chosen || cameras.filter((c) => c.rear).length < 2) return;
    scanning = true;
    const startId = currentCameraId(app.stream);
    try {
      for (const cam of cameras.filter((c) => c.rear)) {
        if (left || manual || chosen || scores.has(cam.deviceId)) continue;
        title.textContent = 'Trying another camera lens…';
        await switchTo(cam.deviceId);
        let best = 0;
        for (let i = 0; i < 4 && !left && !manual; i++) {
          await new Promise((r) => setTimeout(r, 450));
          best = Math.max(best, viewScore(findCourt(app.video, app.turn)));
        }
        scores.set(cam.deviceId, best);
      }
      if (left || manual) return;
      const [bestId, bestScore] = [...scores].sort((a, b) => b[1] - a[1])[0] ?? [startId, 0];
      if (currentCameraId(app.stream) !== (bestScore > 0 ? bestId : startId)) await switchTo(bestScore > 0 ? bestId : startId);
    } catch {
      /* a lens that refuses to open is simply skipped */
    } finally {
      scanning = false;
    }
  };

  const tick = () => {
    if (left) return;
    if (!manual && !scanning) {
      const d = findCourt(app.video, app.turn);
      const id = currentCameraId(app.stream);
      if (d) scores.set(id, Math.max(scores.get(id) ?? 0, viewScore(d)));
      // A single frame can be confidently wrong; two frames in a row must agree.
      const agrees = !!d && !!last && d.corners.every((c, i) => Math.hypot(c.x - last!.corners[i].x, c.y - last!.corners[i].y) < 0.05);
      const confident = !!d && d.confidence > AUTO_ACCEPT;
      last = confident ? d : null;
      if (d && confident && agrees) {
        // Keep the steadier of successive detections rather than flickering between them.
        if (!found || d.confidence >= found.confidence - 0.05) {
          found = d;
          setCorners(d.corners);
        }
        misses = 0;
        showOverlay(true);
        // Part of the court is cut off: see whether another lens (the wide one) shows more of it.
        if (d.visible < 0.9 && app.source === 'camera' && cameras.some((c) => !scores.has(c.deviceId))) void scanCameras();
        title.textContent = 'Court found';
        courtMs ??= Math.round(performance.now() - opened);
        if (autoZoom) autoZoom.kept = true;
        else if (d.visible >= 0.9) fitZoom(d.corners);
        hint.textContent = d.visible < 0.6
          ? 'Only part of the court is in view. That works, but stepping back or using a wider lens will track more.'
          : autoZoom && autoZoom.to > autoZoom.from ? 'Zoomed in so your court fills the picture. Check the outline sits on your court, then start.'
          : 'Check the outline sits on your court, then start. Drag a dot if it needs adjusting.';
      } else if (autoZoom && !autoZoom.kept) {
        // Just zoomed in: give the court a moment to be found again; if it is not, go back to the picture that worked.
        if (chosen) autoZoom.kept = true; // the user picked a lens or zoom meanwhile: theirs stands
        else if (performance.now() > autoZoom.until) { void setZoom(app.stream, autoZoom.from, false); autoZoom.to = autoZoom.from; autoZoom.kept = true; misses = 0; }
      } else if (++misses >= 6) {
        if (!scores.has(id)) scores.set(id, 0);
        if (app.source === 'camera' && cameras.some((c) => !scores.has(c.deviceId))) void scanCameras();
        else if (misses >= 12 && !found) {
          title.textContent = "Can't see court lines yet";
          hint.textContent = 'Move the camera so the nearest court lines are clearly visible, or place the court by hand.';
        }
      }
      refreshStart();
    }
    setTimeout(tick, 280);
  };

  autoBtn.addEventListener('click', () => {
    if (manual) {
      setAuto();
    } else {
      if (!found) setCorners(DEFAULT_CORNERS);
      setManual();
    }
  });

  if (app.source === 'camera') {
    void listCameras().then((list) => {
      cameras = list;
      void navigator.mediaDevices.enumerateDevices().then((all) => { rawLabels = all.filter((d) => d.kind === 'videoinput').map((d) => d.label); });
      camBtn.hidden = false;
    });
    camBtn.addEventListener('click', () => { if (!scanning) { fillPicker(); picker.hidden = !picker.hidden; } });
  } else {
    // Show a still from the start of the clip to find the court in.
    app.video.pause();
    const still = () => { app.video.currentTime = 0.05; };
    if (app.video.readyState >= 1) still();
    else app.video.addEventListener('loadedmetadata', still, { once: true });
  }

  /** The picture changed shape (phone turned, or turned by hand): the old outline no longer applies. */
  const reframe = () => {
    layScreen(root, laid());
    stage.fit();
    scores.clear();
    if (manual) setCorners(DEFAULT_CORNERS.map((c) => ({ ...c })));
    else setAuto();
  };
  let turnedByHand = false;
  turnBtn.addEventListener('click', () => {
    turnedByHand = true;
    app.turn = nextTurn(app.turn);
    saveTurn(app.turn);
    reframe();
  });
  // A phone on its side with rotation locked delivers a sideways picture: stand it up by itself.
  const stopUpright = app.source === 'camera' ? watchUpright((turn) => {
    if (left || turnedByHand || turn === app.turn) return;
    app.turn = turn;
    saveTurn(turn);
    autoTurned = true;
    reframe();
  }) : () => {};
  let shape = `${app.video.videoWidth}x${app.video.videoHeight}`;
  const onResize = () => {
    const now = `${app.video.videoWidth}x${app.video.videoHeight}`;
    if (now !== shape && !scanning) { shape = now; reframe(); }
  };
  app.video.addEventListener('resize', onResize);

  const leave = () => { left = true; stopUpright(); app.video.removeEventListener('resize', onResize); stage.dispose(); };

  warmEngine(app.setup).then(
    () => { engineReady = true; if (!left) refreshStart(); },
    (e: Error) => { if (!left) hint.textContent = `Tracking failed to load: ${e.message}`; },
  );

  startBtn.addEventListener('click', () => {
    if (!courtHomography(app.corners)) return;
    saveCorners(app.corners);
    // Fill the whole screen while playing (the tap on Start is what lets the browser allow it).
    if (app.source === 'camera' && !document.fullscreenElement) void document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
    rememberCamera(currentCameraId(app.stream));
    // For working out problems on a particular phone afterwards.
    const z = zoomRange(app.stream), st = app.stream?.getVideoTracks()[0]?.getSettings();
    app.diag = {
      courtMs, byHand: manual, autoTurned, autoZoom: autoZoom ? [autoZoom.from, autoZoom.to] : null, cameras: rawLabels, camera: app.stream?.getVideoTracks()[0]?.label ?? '',
      zoom: z ? [z.min, z.max, z.now] : null, quality: quality(), frameRate: st?.frameRate ?? null,
      driveProblem: driveProblem(),
      fullscreen: !!document.fullscreenElement, screen: `${screen.width}x${screen.height}`, agent: navigator.userAgent.slice(0, 160),
    };
    leave();
    app.go('live');
  });

  root.append(
      h('div', { class: 'bar' },
        h('button', { type: 'button', onclick: () => { leave(); app.releaseMedia(); if (document.fullscreenElement) void document.exitFullscreen().catch(() => {}); app.go('setup'); } }, 'Back'),
        h('div', { class: 'bar-text', 'aria-live': 'polite' }, title, hint),
        camBtn,
        turnBtn,
        autoBtn,
        startBtn,
      ),
      stage.el,
      picker,
  );
  app.root.replaceChildren(root);
  layScreen(root, laid());
  stage.fit();
  setCorners(app.corners);
  showOverlay(false);
  setTimeout(tick, 120);
}
