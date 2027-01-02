import { driveOn, driveProgress, driveSent, sendToDrive, sessionZip } from '../drive';
import { loadMap, loadRecording } from '../videoRecorder';
import { ALL_RULE_LABELS, FOOTWORK, COURT_L, COURT_W, NET_Y, HEAT_COLS, HEAT_ROWS, reactionDepth, pairSessions, type ReplyRow, STROKE_LABEL, STROKE_ORDER, type SavedSession, type StrokeType, type TechniqueRow } from '@xdab/shared';
import { cachedUser, syncAll, overlapping, getRemote, deleteRemote, updateProfile, fetchVideo, driveCopy, driveTicket, serverKeepsVideo, getToken, remoteVideo, uploadVideo, videoStored } from '../api';
import { loadSessions, removeSession, saveSession } from '../storage';
import type { App } from './app';
import { fmtTime, h } from './dom';
import { notesPanel } from './notes';

/** Either a session, or a session plus where "Back" should lead. */
export type SummaryInput = SavedSession | { session: SavedSession; back: () => void };

function heatmap(heat: number[]): HTMLCanvasElement {
  const cell = 14;
  const c = h('canvas', { class: 'heat', width: HEAT_COLS * cell, height: HEAT_ROWS * cell, role: 'img', 'aria-label': 'Court coverage map of your half; the net is at the top' });
  const ctx = c.getContext('2d')!;
  const max = Math.max(1, ...heat);
  ctx.fillStyle = '#12201b';
  ctx.fillRect(0, 0, c.width, c.height);
  heat.forEach((v, i) => {
    if (!v) return;
    ctx.fillStyle = `rgba(61, 220, 132, ${0.12 + 0.88 * Math.sqrt(v / max)})`;
    ctx.fillRect((i % HEAT_COLS) * cell, Math.floor(i / HEAT_COLS) * cell, cell - 1, cell - 1);
  });
  ctx.strokeStyle = '#ff6b6b';
  ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(0, 1.5); ctx.lineTo(c.width, 1.5); ctx.stroke();
  return c;
}

const COLS = ['left', 'centre', 'right'], ROWS = ['front', 'mid', 'rear'];
/** Which third of the court a shot of this kind lands in, counted from the net. */
const DEPTH: Record<string, number> = { 'net-shot': 0, drop: 0, 'serve-low': 0, smash: 1, 'half-smash': 1, drive: 1, block: 1, clear: 2, lift: 2, 'serve-high': 2 };

/**
 * The whole court drawn to scale with its lines, seen from behind the player: their half at the bottom
 * (where the shuttle came to them) and the opponent's half at the top (where their shots went). Each half
 * is shaded in nine zones with the count in each.
 */
function courtMap(got: number[], sent: number[]): HTMLCanvasElement {
  const K = 34, M = 14; // pixels per metre, margin
  const W = Math.round(COURT_W * K), HALF = Math.round(NET_Y * K), H = HALF * 2;
  const c = h('canvas', { class: 'court', width: W + 2 * M, height: H + 2 * M, role: 'img',
    'aria-label': 'The court from behind the player: the lower half shows where the shuttle came to them, the upper half where their shots went' });
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#0f5a43';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.translate(M, M);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const half = (counts: number[], top: boolean, rgb: string) => {
    const max = Math.max(1, ...counts), total = counts.reduce((a, b) => a + b, 0);
    const cw = W / 3, ch = HALF / 3;
    for (let r = 0; r < 3; r++) for (let col = 0; col < 3; col++) {
      const v = counts[r * 3 + col];
      // row 0 is the row nearest the net on either half
      const y = top ? HALF - (r + 1) * ch : HALF + r * ch, x = col * cw;
      if (v) { ctx.fillStyle = `rgba(${rgb}, ${0.2 + 0.7 * (v / max)})`; ctx.fillRect(x, y, cw, ch); }
      ctx.fillStyle = v ? '#fff' : 'rgba(255,255,255,0.45)'; ctx.font = '700 18px system-ui, sans-serif';
      ctx.fillText(String(v), x + cw / 2, y + ch / 2 - 7);
      if (total && v) { ctx.font = '11px system-ui, sans-serif'; ctx.fillText(`${Math.round((100 * v) / total)}%`, x + cw / 2, y + ch / 2 + 12); }
    }
  };
  half(sent, true, '255, 196, 0');
  half(got, false, '255, 80, 60');
  // Court lines: outer lines, singles side lines, short service lines, centre lines, doubles long service lines.
  ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 2;
  const line = (x0: number, y0: number, x1: number, y1: number) => { ctx.beginPath(); ctx.moveTo(x0 * K, y0 * K); ctx.lineTo(x1 * K, y1 * K); ctx.stroke(); };
  ctx.strokeRect(0, 0, W, H);
  line(0.46, 0, 0.46, COURT_L); line(COURT_W - 0.46, 0, COURT_W - 0.46, COURT_L);
  for (const y of [NET_Y - 1.98, NET_Y + 1.98, 0.76, COURT_L - 0.76]) line(0, y, COURT_W, y);
  line(COURT_W / 2, 0, COURT_W / 2, NET_Y - 1.98); line(COURT_W / 2, NET_Y + 1.98, COURT_W / 2, COURT_L);
  ctx.strokeStyle = '#ff6b6b'; ctx.lineWidth = 4; ctx.setLineDash([6, 4]);
  line(-0.2, NET_Y, COURT_W + 0.2, NET_Y);
  return c;
}

/** Where the player hit from (where the shuttle came to them) and where their shots went, in nine zones each. */
function strokeMaps(log: NonNullable<SavedSession['log']>, slot: string) {
  const got = new Array(9).fill(0), sent = new Array(9).fill(0);
  const third = (v: number, size: number) => Math.min(2, Math.max(0, Math.floor((v / size) * 3)));
  for (const s of log) {
    if (s.p !== slot) continue;
    // Seen from behind the player: mirror the court when they are on the far side.
    const far = s.y < NET_Y;
    const x = far ? COURT_W - s.x : s.x, depth = far ? NET_Y - s.y : s.y - NET_Y;
    got[third(depth, NET_Y) * 3 + third(x, COURT_W)]++;
    // Where it went: best from where the receiver took it, else across from the shuttle's flight and deep by the kind of stroke.
    if (s.to) sent[reactionDepth(s.to[1]) * 3 + third(far ? COURT_W - s.to[0] : s.to[0], COURT_W)]++;
    else if (s.tx !== undefined && DEPTH[s.type] !== undefined) sent[DEPTH[s.type] * 3 + third(far ? COURT_W - s.tx : s.tx, COURT_W)]++;
  }
  const top = (xs: number[]) => { const m = Math.max(...xs), i = xs.indexOf(m), n = xs.reduce((a, b) => a + b, 0); return m ? `${ROWS[Math.floor(i / 3)]} ${COLS[i % 3]} (${m} of ${n})` : null; };
  return { got, sent, gotTop: top(got), sentTop: top(sent), sentTotal: sent.reduce((a, b) => a + b, 0) };
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function summaryScreen(app: App, input: SummaryInput) {
  const saved = 'session' in input ? input.session : input;
  const back = 'session' in input ? input.back : () => app.go('setup');
  const { summary: sm, setup } = saved;
  const me = cachedUser();
  // Someone else's session: we are looking at it as that player's coach.
  const asCoach = Boolean(saved.owner && me && saved.owner.id !== me.id);
  const isLocal = loadSessions().some((s) => s.id === saved.id);
  const n = setup.format === 'singles' ? 1 : 2;
  const usKeys = Array.from({ length: n }, (_, i) => `us${i + 1}`);
  const name = (key: string) => {
    const i = Number(key.slice(-1)) - 1;
    const given = key.startsWith('us') ? setup.usNames[i] : setup.themNames[i];
    if (setup.coachView) return given || (key.startsWith('us') ? `Position ${i + 1}` : `Other side ${i + 1}`);
    return given || (key.startsWith('us') ? `Player ${i + 1}` : `Opponent ${i + 1}`);
  };

  const allRows: (TechniqueRow & { who: string })[] = usKeys.flatMap((k) => (sm.technique[k] ?? []).map((r) => ({ ...r, who: name(k) })));
  // No shuttle was being hit (footwork or band work): what was counted as strokes is not shown as strokes.
  const noShuttle = sm.play?.verdict === 'none';
  const judged = noShuttle ? [] : allRows.filter((r) => r.total >= 3);
  const fixes = judged.filter((r) => r.pass / r.total < 0.7).sort((a, b) => (b.total - b.pass) - (a.total - a.pass)).slice(0, 3);
  const strengths = judged.filter((r) => r.pass / r.total >= 0.8).sort((a, b) => b.pass - a.pass).slice(0, 3);
  const tag = (r: { who: string }) => (n > 1 ? `${r.who}: ` : '');

  const scoreLine = saved.score
    ? [...saved.score.games, ...(saved.score.current.us + saved.score.current.them > 0 ? [saved.score.current] : [])]
        .map((g) => `${g.us}-${g.them}`).join(', ')
    : null;

  const CORNER: Record<string, string> = { 'front-left': 'Front left', 'front-right': 'Front right', 'mid-left': 'Left side', 'mid-right': 'Right side', 'rear-left': 'Rear left', 'rear-right': 'Rear right', front: 'Straight to the net', rear: 'Straight back' };
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  /** Trips away from base and back: how many to each corner, how quick out and back, how deep the knees went. */
  const footworkBlock = (key: string) => {
    const f = sm.footwork?.[key];
    if (!f || !f.reaches) return null;
    const rows = Object.entries(f.corners).sort((a, b) => b[1]!.n - a[1]!.n);
    return h('div', {},
      h('h3', {}, 'Footwork'),
      h('p', { class: 'hint' }, `${f.reaches} trips away from base. Back at base within ${FOOTWORK.backWithin} s after ${pct(f.recovered)} of them${f.lunged === null ? '' : `; a real lunge on ${pct(f.lunged)} of the trips to the net`}.`),
      h('table', { class: 'strokes' },
        h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'To'), h('th', { scope: 'col', class: 'num' }, 'Trips'), h('th', { scope: 'col', class: 'num' }, 'Out (s)'), h('th', { scope: 'col', class: 'num' }, 'Back (s)'), h('th', { scope: 'col', class: 'num' }, 'Knee bend'))),
        h('tbody', {}, rows.map(([c, v]) => h('tr', {}, h('th', { scope: 'row' }, CORNER[c] ?? c), h('td', { class: 'num' }, v!.n), h('td', { class: 'num' }, v!.out.toFixed(1)), h('td', { class: 'num' }, v!.back === null ? '–' : v!.back.toFixed(1)), h('td', { class: 'num' }, v!.knee ? `${v!.knee}°` : '–')))),
      ),
      h('p', { class: 'hint' }, 'Left and right are as seen from behind the player. Knee bend is the angle at the deepest point: 180° is a straight leg, 130° or less is a lunge.'),
    );
  };
  /** The one thing the footwork numbers say to work on. */
  const footCue = () => {
    const f = sm.footwork?.[usKeys[0]];
    if (!f || f.reaches < 4) return 'Not enough movement was seen to pick out patterns yet.';
    const slow = Object.entries(f.corners).filter(([, v]) => v!.n >= 2 && v!.back !== null).sort((a, b) => (b[1]!.back! / Math.max(0.1, b[1]!.out)) - (a[1]!.back! / Math.max(0.1, a[1]!.out)))[0];
    if (f.lunged !== null && f.lunged < 0.5) return `Get lower at the net: a real lunge on only ${pct(f.lunged)} of the trips forward.`;
    if (f.recovered < 0.6) return `Come back to base quicker: back within ${FOOTWORK.backWithin} s after only ${pct(f.recovered)} of the trips.`;
    if (slow) return `Slowest coming back from: ${(CORNER[slow[0]] ?? slow[0]).toLowerCase()} (${slow[1]!.back!.toFixed(1)} s back against ${slow[1]!.out.toFixed(1)} s out).`;
    return 'No repeated faults stood out in this session.';
  };
  const techniqueTable = (key: string) => {
    const rows = sm.technique[key] ?? [];
    if (!rows.length) return h('p', { class: 'hint' }, 'Not enough strokes were seen to judge technique.');
    return h('table', { class: 'tech' },
      h('tbody', {},
        rows.map((r) =>
          h('tr', {},
            h('th', { scope: 'row' }, r.label),
            h('td', { class: 'bar-cell' }, h('div', { class: 'meter' }, h('div', { class: 'fill', style: `width:${(100 * r.pass) / r.total}%` }))),
            h('td', { class: 'num' }, `${r.pass}/${r.total}`),
          ),
        ),
      ),
    );
  };

  const types = noShuttle ? [] : STROKE_ORDER.filter((t) => sm.strokes.us[t] || sm.strokes.them[t]);
  const shots = sm.rallies.map((r) => r.shots);
  const log = saved.log ?? [];
  const error = h('p', { class: 'error', role: 'alert' });

  const exportJson = () => {
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' })), download: `xdab-session-${saved.id}.json` });
    a.click();
    URL.revokeObjectURL(a.href);
  };

  // The video stays on the phone that recorded it; here it is bundled with the data into one file.
  const zipName = `xdab-${saved.date.slice(0, 16).replace(/[:T]/g, '-')}${saved.info?.version ? `-${saved.info.version.replace(/:/g, '')}` : ''}.zip`;
  const zipBtn = h('button', { type: 'button', hidden: true }, 'Save video + data (zip) to phone');
  const driveBtn = h('button', { type: 'button', hidden: true }, 'Send to Google Drive');
  const driveNote = h('p', { class: 'hint', role: 'status' });
  // The picture of where the shuttle went, made when the session ended.
  const mapCard = h('section', { class: 'card', hidden: true }, h('h2', {}, 'Shuttle flights'));
  let mapBlob: Blob | null = null;
  // It is written just as this screen opens, so look more than once.
  const lookForMap = (triesLeft: number): void => void loadMap(saved.id).then((b) => {
    if (!b || !b.size) { if (triesLeft > 0) setTimeout(() => lookForMap(triesLeft - 1), 1000); return; }
    mapBlob = b;
    const img = h('img', { src: URL.createObjectURL(b), alt: 'The court with each shuttle flight drawn in red', style: 'width:100%;border-radius:10px' });
    mapCard.append(img, h('p', { class: 'hint' }, 'Red lines are the flights the app followed: white ring where each was first seen, yellow dot where it was last seen.'));
    mapCard.hidden = false;
  });
  lookForMap(5);

  // Coach view: how many people were on the court.
  const groupLine = (() => {
    const p = saved.people;
    if (!setup.coachView || !p || p.length < 3) return null;
    const totals: number[] = [];
    for (let i = 0; i + 2 < p.length; i += 3) totals.push(p[i + 1] + p[i + 2]);
    const count = new Map<number, number>();
    for (const n of totals) count.set(n, (count.get(n) ?? 0) + 1);
    const usual = [...count].sort((a, b) => b[1] - a[1])[0][0], most = Math.max(...totals);
    const many = (n: number) => (n >= 6 ? '6 or more' : String(n));
    return h('p', {}, `Coach view. People on court: usually ${many(usual)}, at most ${many(most)}. Figures are for each position on the court, since players swap places.`);
  })();

  // The same play recorded from the other end: join the two into one exchange.
  const pairCard = h('section', { class: 'card', hidden: true });
  const label = (t: string) => STROKE_LABEL[t as StrokeType] ?? t;
  const showPair = (other: SavedSession, otherName: string) => {
    const r = pairSessions(saved, other);
    const me = setup.usNames[0] || 'This player';
    const out = h('div', {});
    if (!r || !r.strokes.length) out.append(h('p', {}, 'The two recordings do not share any strokes.'));
    else {
      const table = (who: string, rows: ReplyRow[]) => rows.length ? h('div', {},
        h('h3', {}, `How ${who} answered`),
        h('table', { class: 'strokes' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Came at them'), h('th', {}, 'Times'), h('th', {}, 'Hit back'), h('th', {}, 'After'))),
          h('tbody', {}, ...rows.slice(0, 8).map((x) => h('tr', {},
            h('td', {}, label(x.incoming)), h('td', {}, String(x.count)),
            h('td', {}, x.replies.slice(0, 3).map((y) => `${label(y.type)} ${y.count}`).join(', ')),
            h('td', {}, `${x.time.toFixed(1)} s`)))))) : null;
      out.append(
        h('p', {}, `${r.rallies.count} rallies seen from both ends in ${fmtTime(r.overlap)}. Longest ${r.rallies.longest} strokes, average ${r.rallies.average}.`),
        table(me, r.replies.a) ?? '', table(otherName, r.replies.b) ?? '',
        h('p', { class: 'hint' }, `Each phone supplies its own near player's strokes. This relies on the two phones' clocks agreeing to within about half a second, as phones on a network normally do; if they do not, replies are matched to the wrong stroke.`),
      );
    }
    pairCard.querySelector('.pair-out')?.remove();
    out.className = 'pair-out';
    pairCard.append(out);
  };
  // Straight after a session its data is still on its way to the server, so the question is asked again a little later.
  const askPair = (triesLeft: number) => void overlapping(saved.id).then((r) => {
    if (!pairCard.isConnected) return;
    if (!r.ok) return void (triesLeft > 0 && setTimeout(() => askPair(triesLeft - 1), 6000));
    if (!r.data.length || !pairCard.hidden) return;
    pairCard.hidden = false;
    pairCard.append(h('h2', {}, 'Both ends'), h('p', { class: 'hint' }, 'Recorded at the same time on another phone. Pick one to join the two into one exchange.'),
      h('div', { class: 'seg' }, ...r.data.map((o) => h('button', { type: 'button', onclick: async () => {
        const got = await getRemote(o.id);
        if (got.ok) showPair(got.data, got.data.setup.usNames[0] || o.owner);
      } }, `${o.owner} · ${new Date(o.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${fmtTime(o.duration)}`))));
  });
  if (getToken() && saved.clock) askPair(3);

  // A picture of each coached player taken during the session, with a name that can be filled in afterwards.
  const whoCard = h('section', { class: 'card', hidden: !saved.photos || !Object.keys(saved.photos).length });
  if (saved.photos) {
    whoCard.append(h('h2', {}, 'Who played'));
    usKeys.forEach((k, i) => {
      const src = saved.photos![k];
      if (!src || !/^data:image\/jpeg;base64,/.test(src)) return;
      const input = h('input', { type: 'text', value: setup.usNames[i] ?? '', placeholder: `Name of player ${i + 1}`, 'aria-label': `Name of player ${i + 1}` });
      const said = h('span', { class: 'hint' });
      const row = h('div', { class: 'who' }, h('img', { src, alt: `Player ${i + 1} as seen in this session` }), input);
      if (isLocal) row.append(h('button', { type: 'button', onclick: () => {
        saved.setup.usNames[i] = input.value.trim().slice(0, 40);
        saveSession(saved as Parameters<typeof saveSession>[0]);
        void syncAll();
        said.textContent = 'Saved with this session.';
      } }, 'Save name'), said);
      whoCard.append(row);
    });
  }

  // The racket hand the swings showed, to confirm once and keep on the profile.
  const handSeen = sm.players.us1?.handSeen;
  const handCard = h('section', { class: 'card', hidden: !(handSeen && !asCoach && isLocal && me && (me.hand ?? 'auto') !== handSeen) });
  if (handSeen) {
    const word = (x: 'R' | 'L') => (x === 'R' ? 'right' : 'left');
    const keep = async (hand: 'R' | 'L') => {
      const r = await updateProfile({ hand });
      handCard.replaceChildren(h('p', { class: 'hint' }, r.ok ? `Saved: ${word(hand)}-handed. Strokes are now read from that arm.` : r.error));
    };
    handCard.append(
      h('h2', {}, 'Racket hand'),
      h('p', {}, `You looked ${word(handSeen)}-handed in this session. Is that right?`),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', onclick: () => void keep(handSeen) }, `Yes, ${word(handSeen)}-handed`),
        h('button', { type: 'button', onclick: () => void keep(handSeen === 'R' ? 'L' : 'R') }, `No, ${word(handSeen === 'R' ? 'L' : 'R')}-handed`)),
    );
  }

  const serverNote = h('p', { class: 'hint', role: 'status' });
  const retryBtn = h('button', { type: 'button', hidden: true }, 'Send video to X1 Badminton again');
  let driveDownload: (() => Promise<void>) | null = null;
  const serverBtn = h('button', { type: 'button', hidden: true, onclick: async () => {
    if (driveDownload) return void driveDownload();
    serverBtn.disabled = true;
    const blob = await fetchVideo(saved.id);
    serverBtn.disabled = false;
    if (!blob) return void (error.textContent = 'Could not download the video.');
    const a = h('a', { href: URL.createObjectURL(blob), download: `xdab-video-${saved.id}.${blob.type.includes('mp4') ? 'mp4' : 'webm'}` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  } });
  // Every session's video is sent to the XDab server by itself, where the player, coach and admin can get it.
  const keepOnServer = async (video: Blob, triesLeft: number): Promise<void> => {
    retryBtn.hidden = true;
    if (!getToken() || !serverKeepsVideo()) return;
    if (videoStored(saved.id)) return void (serverNote.textContent = 'Video saved to X1 Badminton.');
    // The session's data has to arrive first; it is sent in the background.
    if (!loadSessions().find((s) => s.id === saved.id)?.synced) {
      if (triesLeft > 0) return void setTimeout(() => void keepOnServer(video, triesLeft - 1), 3000);
      serverNote.textContent = 'Video not sent yet: the session has not reached X1 Badminton.';
      retryBtn.hidden = false;
      return;
    }
    serverNote.textContent = 'Sending video to X1 Badminton…';
    const r = await uploadVideo(saved.id, video, (share) => (serverNote.textContent = `Sending video to X1 Badminton… ${Math.round(share * 100)}%`));
    serverNote.textContent = r.ok ? 'Video saved to X1 Badminton.' : `Video not sent yet: ${r.error}`;
    retryBtn.hidden = r.ok;
  };
  // The video is still being written for a moment after the session ends, so look a few times.
  const lookForVideo = (triesLeft: number): void => void loadRecording(saved.id).then(async (video) => {
    if (!video) {
      if (triesLeft > 0) return void setTimeout(() => lookForVideo(triesLeft - 1), 1500);
      // Not on this phone: offer the copy kept on the server (to the player, their coach or the admin).
      if (!getToken()) return;
      // In Google Drive (sent there by the phone that recorded it): the player, their coach or the admin can fetch it.
      const inDrive = await driveCopy(saved.id);
      if (inDrive.ok && inDrive.data.have) {
        serverBtn.hidden = false;
        serverBtn.textContent = `Download video + data (zip${inDrive.data.size ? `, ${Math.round(inDrive.data.size / 1e6)} MB` : ''})`;
        driveDownload = async () => {
          serverBtn.disabled = true;
          const t = await driveTicket(saved.id);
          serverBtn.disabled = false;
          if (!t.ok) return void (error.textContent = t.error);
          // The browser downloads it itself, so a long video does not have to fit in the app's memory.
          h('a', { href: `/api/zip/${t.data.ticket}`, download: '' }).click();
          serverNote.textContent = 'Downloading: look in the phone\'s downloads.';
        };
        return;
      }
      if (inDrive.ok && !inDrive.data.have && driveOn()) serverNote.textContent = 'The video is not in Google Drive yet: open X1 Badminton on the phone that recorded it and keep it open until it says saved.';
      const have = await remoteVideo(saved.id);
      if (!have.ok || !have.data.done) return;
      serverBtn.hidden = false;
      serverBtn.textContent = `Download video (${Math.round(have.data.size / 1e6)} MB)`;
      return;
    }
    retryBtn.onclick = () => void keepOnServer(video, 2);
    void keepOnServer(video, 6);
    const build = () => sessionZip(saved, video, mapBlob);
    let zipReady: Blob | null = null;
    zipBtn.hidden = false;
    zipBtn.onclick = async () => {
      zipBtn.disabled = true;
      try {
        error.textContent = '';
        const file = (zipReady ??= await build());
        const shared = new File([file], zipName, { type: 'application/zip' });
        // On a phone the share sheet offers Drive and other apps; otherwise the file is downloaded.
        let viaSheet = !!navigator.canShare?.({ files: [shared] });
        if (viaSheet) {
          try { await navigator.share({ files: [shared], title: zipName }); } catch (e) {
            // The phone only opens its share sheet straight after a tap, and a long video takes longer
            // than that to pack. The file is ready now, so it is saved as a download instead.
            if ((e as Error).name !== 'AbortError') viaSheet = false;
          }
        }
        if (!viaSheet) {
          const a = h('a', { href: URL.createObjectURL(file), download: zipName });
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
        }
      } catch (e) {
        error.textContent = `Could not prepare the file: ${(e as Error).message}`;
      }
      zipBtn.disabled = false;
    };
    // Once the admin has connected a Google Drive, the zip goes to its XDab folder by itself.
    const send = async (triesLeft: number): Promise<void> => {
      driveBtn.hidden = true;
      if (!getToken()) return;
      // The session's data has to reach the server first.
      if (!loadSessions().find((x) => x.id === saved.id)?.synced) await syncAll();
      if (!loadSessions().find((x) => x.id === saved.id)?.synced) {
        if (triesLeft > 0) return void setTimeout(() => void send(triesLeft - 1), 3000);
        driveNote.textContent = 'Not sent to Google Drive yet: the session has not reached X1 Badminton.';
        driveBtn.hidden = false;
        return;
      }
      driveNote.textContent = 'Sending to Google Drive…';
      // Shows how far it has got, so it is clear when the phone can be put away.
      const tick = window.setInterval(() => {
        const p = driveProgress();
        if (p !== null && driveNote.isConnected) driveNote.textContent = `Sending to Google Drive: ${Math.round(p * 100)}%. Keep the app open until it says saved.`;
      }, 1000);
      try {
        await sendToDrive(saved.id, build).finally(() => window.clearInterval(tick));
        driveNote.textContent = 'Saved to Google Drive (folder "XDab").';
      } catch (e) {
        driveNote.textContent = `Not sent to Google Drive yet: ${(e as Error).message}.`;
        driveBtn.hidden = false;
      }
    };
    driveBtn.onclick = () => void send(1);
    if (!driveOn()) return;
    if (driveSent(saved.id)) driveNote.textContent = 'Saved to Google Drive (folder "XDab").';
    else void send(6);
  });
  lookForVideo(8);

  const remove = async () => {
    if (!confirm('Delete this session and its notes? This cannot be undone.')) return;
    const local = loadSessions().find((s) => s.id === saved.id);
    if (!local || local.synced) {
      const r = await deleteRemote(saved.id);
      if (!r.ok && r.status !== 404) return void (error.textContent = r.error);
    }
    removeSession(saved.id);
    back();
  };

  app.root.replaceChildren(
    h('main', { class: 'page' },
      h('header', { class: 'brand' },
        h('h1', {}, asCoach ? `${saved.owner!.name}: session` : 'Session summary'),
        h('p', {}, `${new Date(saved.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · ${setup.mode} · ${setup.coachView ? 'group' : setup.format} · ${fmtTime(sm.duration)}`),
        noShuttle ? h('p', { class: 'hint' }, 'Footwork practice with no shuttle: movement is analysed, strokes are not counted.') : null,
        !noShuttle && sm.drill && h('p', { class: 'hint' }, sm.drill.kind === 'feeding' ? `Looks like shuttle feeding${sm.drill.focus ? `: ${sm.drill.focus} practice` : ''}` : sm.drill.kind === 'single-stroke' ? `Looks like ${sm.drill.focus} practice` : 'Looks like rally play'),
        saved.marks?.length ? h('p', { class: 'hint' }, `Tagged: ${saved.marks.map((m) => `${fmtTime(m.t)} ${m.value}${m.kind === 'people' ? ' on court' : ''}`).join(' · ')}`) : null,
        saved.info && h('p', { class: 'hint' }, `${saved.info.version ? `${saved.info.version} · ` : ''}${saved.info.fps} pose readings a second · camera ${saved.info.video} · shuttle seen ${saved.info.flights} times · ${saved.info.mic?.startsWith('off') ? `microphone ${saved.info.mic}` : `${saved.info.hits} hits heard`}`),
        scoreLine && h('p', { class: 'final-score' }, `Score: ${scoreLine}`),
      ),
      h('section', { class: 'card' },
        h('h2', {}, 'Work on next'),
        sm.detail && sm.detail.fine < sm.detail.fine + sm.detail.coarse + sm.detail.none
          ? h('p', { class: 'hint' }, `Arm and shoulder technique was judged on ${sm.detail.fine} of ${sm.detail.fine + sm.detail.coarse + sm.detail.none} strokes${sm.detail.none ? `, and nothing at all on ${sm.detail.none}` : ''}: on the rest the player was too small in the picture, or read too few times a second, for an honest call. Closer, or zoomed in, gives more.`)
          : null,
        fixes.length
          ? h('ol', { class: 'cues' }, fixes.map((r) => h('li', {}, h('strong', {}, `${tag(r)}${r.label}. `), r.fix, h('span', { class: 'hint' }, ` (missed ${r.total - r.pass} of ${r.total})`))))
          : h('p', { class: 'hint' }, noShuttle ? footCue() : judged.length ? 'No repeated faults stood out in this session.' : 'Not enough strokes were seen to pick out patterns yet.'),
        strengths.length ? h('h3', {}, 'Going well') : null,
        strengths.length ? h('ul', { class: 'cues good' }, strengths.map((r) => h('li', {}, `${tag(r)}${r.good || r.label}`, h('span', { class: 'hint' }, ` (${r.pass} of ${r.total})`)))) : null,
      ),
      groupLine && h('section', { class: 'card' }, h('h2', {}, 'Group'), groupLine),
      whoCard, handCard, mapCard, pairCard,
      notesPanel({ sessionId: saved.id, own: isLocal }, asCoach),
      ...usKeys.map((k) => {
        const st = sm.players[k];
        const rt = st ? avg(st.reactions) : null;
        return h('section', { class: 'card' },
          h('h2', {}, n > 1 ? `${name(k)}: technique and movement` : 'Technique and movement'),
          noShuttle ? null : techniqueTable(k),
          footworkBlock(k),
          st && h('div', { class: 'move' },
            heatmap(st.heat),
            h('dl', {},
              h('dt', {}, 'Distance covered'), h('dd', {}, `${Math.round(st.distance)} m`),
              h('dt', {}, 'Average reaction to opponent hit'), h('dd', {}, rt === null ? 'not measured' : `${rt.toFixed(2)} s (${st.reactions.length} measured)`),
              sm.repliesHeard?.length ? h('dt', {}, 'Opponent replies heard, swing not seen') : null, sm.repliesHeard?.length ? h('dd', {}, `${sm.repliesHeard.length}`) : null,
              h('dt', {}, 'Court coverage'), h('dd', { class: 'hint' }, 'Your half, net at the top (red line)'),
            ),
          ),
        );
      }),
      ...(saved.log?.length ? usKeys.map((k, i) => {
        const m = strokeMaps(saved.log!, `us${i + 1}`);
        if (!m.gotTop) return null;
        return h('section', { class: 'card' },
          h('h2', {}, n > 1 ? `${name(k)}: court maps` : 'Court maps'),
          h('div', { class: 'maps' },
            h('figure', {}, courtMap(m.got, m.sent),
              h('figcaption', {},
                h('span', { class: 'key sent' }), 'Top half: where you hit it (their side)', h('br', {}),
                h('span', { class: 'key got' }), 'Bottom half: where the shuttle came to you (your side)', h('br', {}),
                h('span', { class: 'hint' }, 'Seen from behind you; the dashed red line is the net'))),
          ),
          h('p', {}, `The opponent sent the shuttle most to your ${m.gotTop}.`),
          h('p', {}, m.sentTop ? `You hit most to their ${m.sentTop}.` : 'Where your shots went is not known yet: the shuttle was not followed far enough after any stroke.'),
          m.sentTop && m.sentTotal < m.got.reduce((a, b) => a + b, 0)
            ? h('p', { class: 'hint' }, `The second map covers ${m.sentTotal} of your ${m.got.reduce((a, b) => a + b, 0)} strokes: those whose shuttle was followed, or whose receiver clearly moved to take them. Where the shuttle was lost, the place is where the receiver went.`) : null,
        );
      }) : []),
      h('section', { class: 'card' },
        h('h2', {}, 'Strokes'),
        types.length
          ? h('table', { class: 'strokes' },
              h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Stroke'), h('th', { scope: 'col', class: 'num' }, asCoach ? 'Player' : 'You'), h('th', { scope: 'col', class: 'num' }, 'Straight'), h('th', { scope: 'col', class: 'num' }, 'Cross'), h('th', { scope: 'col', class: 'num' }, 'Opponents'))),
              h('tbody', {},
                types.map((t) => h('tr', {}, h('th', { scope: 'row' }, STROKE_LABEL[t]), h('td', { class: 'num' }, sm.strokes.us[t] ?? 0), h('td', { class: 'num' }, sm.directions?.us?.[t]?.straight ?? '–'), h('td', { class: 'num' }, sm.directions?.us?.[t]?.cross ?? '–'), h('td', { class: 'num' }, sm.strokes.them[t] ?? 0))),
                h('tr', { class: 'total' }, h('th', { scope: 'row' }, 'Total'), h('td', { class: 'num' }, sm.strokeTotal.us), h('td', {}), h('td', {}), h('td', { class: 'num' }, sm.strokeTotal.them)),
              ),
            )
          : h('p', { class: 'hint' }, noShuttle ? 'Footwork practice: strokes were not counted.' : 'No strokes were detected.'),
        log.length
          ? h('details', {},
              h('summary', {}, `Stroke by stroke (${log.length})`),
              h('div', { class: 'scroll' },
                h('table', { class: 'log' },
                  h('thead', {}, h('tr', {}, ...['Time', 'Rally', 'Who', 'Stroke', 'Zone', 'm/s', 'To fix'].map((c) => h('th', { scope: 'col' }, c)))),
                  h('tbody', {},
                    log.map((e) =>
                      h('tr', { class: e.p.startsWith('us') ? '' : 'opp' },
                        h('td', { class: 'num' }, fmtTime(e.t)),
                        h('td', { class: 'num' }, e.r),
                        h('td', {}, name(e.p)),
                        h('td', {}, `${e.type.startsWith('serve') ? '' : e.side === 'b' ? 'BH ' : 'FH '}${STROKE_LABEL[e.type as StrokeType] ?? e.type}`),
                        h('td', {}, e.zone),
                        h('td', { class: 'num' }, e.v.toFixed(1)),
                        h('td', { class: 'bad' }, (e.bad ?? []).map((r) => ALL_RULE_LABELS[r] ?? r).join(', ')),
                      ),
                    ),
                  ),
                ),
              ),
            )
          : null,
      ),
      h('section', { class: 'card' },
        h('h2', {}, 'Rallies'),
        shots.length
          ? h('dl', {},
              h('dt', {}, 'Rallies'), h('dd', {}, shots.length),
              h('dt', {}, 'Average length'), h('dd', {}, `${avg(shots)!.toFixed(1)} shots`),
              h('dt', {}, 'Longest'), h('dd', {}, `${Math.max(...shots)} shots`),
            )
          : h('p', { class: 'hint' }, 'No rallies were recorded.'),
      ),
      serverNote, driveNote,
      error,
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', onclick: back }, asCoach ? 'Back to sessions' : 'Done'),
        zipBtn, driveBtn, retryBtn, serverBtn,
        h('button', { type: 'button', onclick: exportJson }, 'Export data'),
        !asCoach && h('button', { type: 'button', class: 'danger', onclick: () => void remove() }, 'Delete session'),
      ),
    ),
  );
  window.scrollTo(0, 0);
}
