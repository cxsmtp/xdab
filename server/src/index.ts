import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { appendFile, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AcademyMember, CoachListItem, Note, PlayerListItem, PlayerOverview, SavedSession, SessionListItem, User } from '@xdab/shared';
import { openDb } from './db.js';
import { disconnectDrive, driveConnected, DriveError, driveStatus, loadDrive, findStored, openStored, openUpload, pollConnect, startConnect, testDrive, useRestoreDetails } from './drive.js';
import { mailConfigured, sendCode } from './mail.js';

/**
 * XDab server: serves the built phone app and keeps accounts, sessions and
 * coach notes. One Node process with no npm dependencies.
 *
 * Who can see what:
 *   - a session belongs to the player who recorded it;
 *   - the coach that player has chosen can read it and add notes to it;
 *   - nobody else can.
 */
const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const DATA_DIR = resolve(process.env.DATA_DIR ?? join(here, '../data'));
const CLIENT_DIR = resolve(process.env.CLIENT_DIR ?? join(here, '../../client/dist'));
const AUDIO_DIR = join(DATA_DIR, 'audio');
/** Development only: return the sign-in code in the API response instead of relying on email. */
const DEV_CODES = process.env.DEV_SHOW_CODE === '1' && !mailConfigured;

const MAX_JSON = 2 * 1024 * 1024;
const MAX_AUDIO = 12 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Session videos, kept so the player, their coach and the admin can get them back. Oldest go first once the store is full. */
const VIDEO_DIR = join(DATA_DIR, 'video');
const MAX_VIDEO = 1024 * 1024 * 1024;
const MAX_VIDEO_CHUNK = 9 * 1024 * 1024;
const VIDEO_STORE = Number(process.env.VIDEO_STORE_GB ?? 0) * 1024 * 1024 * 1024;
const VIDEO_KEEP_DAYS = Number(process.env.VIDEO_KEEP_DAYS ?? 7);
const VIDEO_TYPES: Record<string, string> = { 'video/mp4': 'mp4', 'video/webm': 'webm' };
const AUDIO_TYPES = ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/mpeg', 'audio/aac', 'audio/wav', 'audio/x-m4a'];

const db = openDb(DATA_DIR);
// Read in the background: the host does not allow waiting at the top of the file.
void loadDrive(DATA_DIR).catch((e) => console.error('drive settings:', (e as Error).message));

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
function fail(status: number, message: string): never {
  throw new HttpError(status, message);
}

// ---- helpers ---------------------------------------------------------------

type Row = Record<string, unknown>;
const get = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as Row | undefined;
const all = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as Row[];
const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) fail(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readRaw(req, MAX_JSON);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    fail(400, 'body is not valid JSON');
  }
  if (!isObject(body)) fail(400, 'body must be a JSON object');
  return body as Record<string, unknown>;
}

/** Fixed-window limiter kept in memory; enough to stop casual abuse of the email sender. */
const hits = new Map<string, { n: number; reset: number }>();
function limit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now > h.reset) hits.set(key, { n: 1, reset: now + windowMs });
  else if (++h.n > max) fail(429, 'too many requests, please wait a few minutes');
  if (hits.size > 5000) for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
}
const clientIp = (req: IncomingMessage) =>
  String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim() || req.socket.remoteAddress || 'unknown';

// ---- users -----------------------------------------------------------------

/** Accounts that may create profiles for other people and see every session. */
const ADMIN_EMAILS = new Set((process.env.ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));
const isAdmin = (u: Row) => ADMIN_EMAILS.has(u.email as string);
const cleanName = (v: unknown) => {
  const name = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 60) fail(400, 'name must be 1 to 60 characters');
  return name;
};
/** Whether `user` may record sessions for, and read the sessions of, `playerId`. */
/** Whether `user` may send the video of session row `s`: its owner, whoever recorded it for them, or an admin. */
const mayUpload = (user: Row, s: Row) => s.user_id === user.id || isAdmin(user) || (() => { try { return (JSON.parse(s.data as string) as { recordedBy?: string }).recordedBy === user.id; } catch { return false; } })();
const looksAfter = (user: Row, playerId: string) => {
  if (isAdmin(user)) return true;
  const p = get('SELECT id, coach_id, head_id FROM users WHERE id = ?', playerId);
  return !!p && oversees(user, p);
};
/**
 * The head coach whose whole academy `user` sees: themselves for a coach (a coach on their own is the
 * head of an academy of one), their head coach for a manager, nobody for a player.
 */
const academyOf = (user: Row): string | null =>
  user.is_manager === 1 && user.head_id ? (user.head_id as string) : user.is_coach === 1 ? (user.id as string) : null;
/** Whether `user` sees `person` (a row with id, coach_id, head_id) through coaching: their own player, or anyone in the academy they head or manage. */
function oversees(user: Row, person: Row): boolean {
  if (person.id === user.id) return false;
  if (user.is_coach === 1 && person.coach_id === user.id) return true;
  const head = academyOf(user);
  if (!head) return false;
  if (person.id === head) return user.id !== head; // a manager sees the head coach's own sessions
  if (person.coach_id === head || person.head_id === head) return true;
  return !!person.coach_id && !!get('SELECT id FROM users WHERE id = ? AND head_id = ? AND is_coach = 1', person.coach_id as string, head);
}

const inviteRole = (u: Row): 'coach' | 'manager' | 'player' => (u.invite_role === 'manager' ? 'manager' : u.invite_role === 'player' ? 'player' : 'coach');
/** Who invited this person, if that invitation can still be accepted: any coach for a player, a head coach for staff. */
const inviter = (u: Row): Row | undefined => !u.invite_head || u.invite_head === u.id ? undefined
  : u.invite_role === 'player' ? get('SELECT id, name, email FROM users WHERE id = ? AND is_coach = 1', u.invite_head as string)
  : get('SELECT id, name, email FROM users WHERE id = ? AND is_coach = 1 AND head_id IS NULL', u.invite_head as string);

const cleanHand = (v: unknown): 'R' | 'L' | 'auto' => (v === 'R' || v === 'L' ? v : 'auto');

function toUser(u: Row): User {
  const coach = u.coach_id ? get('SELECT id, name FROM users WHERE id = ? AND is_coach = 1', u.coach_id as string) : undefined;
  return {
    id: u.id as string,
    email: u.email as string,
    name: u.name as string,
    isCoach: u.is_coach === 1,
    isAdmin: isAdmin(u),
    isManager: u.is_manager === 1 && !!u.head_id,
    head: u.head_id ? ((h) => (h ? { id: h.id as string, name: h.name as string } : null))(get('SELECT id, name FROM users WHERE id = ? AND is_coach = 1', u.head_id as string)) : null,
    invite: u.invite_head ? ((h) => (h ? { head: h.name as string, email: h.email as string, role: inviteRole(u) } : null))(inviter(u)) : null,
    hand: cleanHand(u.hand),
    coach: coach ? { id: coach.id as string, name: coach.name as string } : null,
  };
}

/** A sign-in lasts this long; after that the phone asks for a new code. */
const TOKEN_DAYS = 180;
function auth(req: IncomingMessage): Row {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
  const user = m && get('SELECT u.* FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.created_at > ?', sha(m[1]), new Date(Date.now() - TOKEN_DAYS * 86400_000).toISOString());
  if (!user) fail(401, 'sign in required');
  return user as Row;
}

/** The session row if this user may read it (its owner, or the owner's coach). */
function readableSession(user: Row, id: string): Row {
  if (!UUID.test(id)) fail(400, 'invalid session id');
  const s = get(
    `SELECT s.*, o.name AS owner_name, o.coach_id AS owner_coach, o.head_id AS owner_head
       FROM sessions s JOIN users o ON o.id = s.user_id WHERE s.id = ?`, id);
  if (!s || (s.user_id !== user.id && !isAdmin(user) && !oversees(user, { id: s.user_id, coach_id: s.owner_coach, head_id: s.owner_head }))) fail(404, 'session not found');
  return s as Row;
}

const listItem = (s: Row): SessionListItem => ({
  id: s.id as string, date: s.date as string, mode: s.mode as SessionListItem['mode'],
  format: s.format as SessionListItem['format'], duration: s.duration as number, strokes: s.strokes as number,
});

function toNote(n: Row): Note {
  return {
    id: n.id as string, sessionId: n.session_id as string, kind: n.kind as Note['kind'], role: n.role as Note['role'],
    text: n.text as string, duration: n.duration as number, createdAt: n.created_at as string,
    author: { id: n.author_id as string, name: n.author_name as string }, hasAudio: n.mime !== null,
  };
}

// ---- API -------------------------------------------------------------------

type Handler = (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<unknown> | unknown;
const routes: { method: string; path: RegExp; handler: Handler }[] = [];
const route = (method: string, path: string, handler: Handler) =>
  routes.push({ method, path: new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`), handler });

// The Google client ID is public by design (it names the app to Google); it lets phones upload to their own Drive.
route('GET', 'health', () => ({ ok: true, mail: mailConfigured, devCodes: process.env.DEV_SHOW_CODE === '1', videoDrive: driveConnected(), videoStore: VIDEO_STORE > 0 }));

route('POST', 'auth/request', async (req) => {
  const body = await readJson(req);
  const email = String(body.email ?? '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) fail(400, 'enter a valid email address');
  if (!mailConfigured && !DEV_CODES) fail(503, 'email sending is not set up on this server yet');
  limit(`ip:${clientIp(req)}`, 12, 10 * 60_000);

  const now = Date.now();
  const prev = get('SELECT * FROM otps WHERE email = ?', email);
  if (prev && now - (prev.sent_at as number) < 45_000) fail(429, 'a code was just sent, please wait a moment before asking again');
  const sameWindow = prev && now - (prev.window_at as number) < 60 * 60_000;
  if (sameWindow && (prev.sent_count as number) >= 6) fail(429, 'too many codes requested for this address, try again in an hour');

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  run(
    `INSERT INTO otps (email, code_hash, expires_at, attempts, sent_at, sent_count, window_at) VALUES (?, ?, ?, 0, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0,
       sent_at = excluded.sent_at, sent_count = excluded.sent_count, window_at = excluded.window_at`,
    email, sha(`${email}:${code}`), now + 10 * 60_000, now, sameWindow ? (prev.sent_count as number) + 1 : 1,
    sameWindow ? (prev.window_at as number) : now);
  try {
    await sendCode(email, code);
  } catch (e) {
    console.error('sending sign-in code failed:', (e as Error).message);
    fail(502, 'could not send the email, please try again');
  }
  return DEV_CODES ? { ok: true, devCode: code } : { ok: true };
});

route('POST', 'auth/verify', async (req) => {
  const body = await readJson(req);
  const email = String(body.email ?? '').trim().toLowerCase();
  const code = String(body.code ?? '').trim();
  limit(`verify:${clientIp(req)}`, 30, 10 * 60_000);
  // Guesses against one address are capped for the day, however many codes are asked for.
  limit(`verify-mail:${email}`, 20, 24 * 60 * 60_000);
  const otp = get('SELECT * FROM otps WHERE email = ?', email);
  if (!otp || Date.now() > (otp.expires_at as number) || (otp.attempts as number) >= 5) fail(400, 'that code has expired, ask for a new one');
  const given = Buffer.from(sha(`${email}:${code}`)), want = Buffer.from(otp!.code_hash as string);
  if (!timingSafeEqual(given, want)) {
    run('UPDATE otps SET attempts = attempts + 1 WHERE email = ?', email);
    fail(400, 'that code is not correct');
  }
  run('DELETE FROM otps WHERE email = ?', email);

  let user = get('SELECT * FROM users WHERE email = ?', email);
  const isNew = !user;
  if (!user) {
    run('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)', randomUUID(), email, new Date().toISOString());
    user = get('SELECT * FROM users WHERE email = ?', email)!;
  }
  const token = randomBytes(32).toString('hex');
  run('INSERT INTO tokens (token_hash, user_id, created_at) VALUES (?, ?, ?)', sha(token), user.id as string, new Date().toISOString());
  return { token, user: toUser(user), isNew };
});

route('POST', 'auth/logout', (req, _res, _p, url) => {
  const user = auth(req);
  if (url.searchParams.get('all') === '1') run('DELETE FROM tokens WHERE user_id = ?', user.id as string);
  else run('DELETE FROM tokens WHERE token_hash = ?', sha((req.headers.authorization ?? '').slice(7)));
  return { ok: true };
});

route('GET', 'me', (req) => toUser(auth(req)));

route('PATCH', 'me', async (req) => {
  const user = auth(req);
  const body = await readJson(req);
  if ('name' in body) {
    run('UPDATE users SET name = ? WHERE id = ?', cleanName(body.name), user.id as string);
  }
  if ('hand' in body) run('UPDATE users SET hand = ? WHERE id = ?', cleanHand(body.hand), user.id as string);
  if ('isCoach' in body) {
    run('UPDATE users SET is_coach = ? WHERE id = ?', body.isCoach ? 1 : 0, user.id as string);
    // Someone who stops coaching no longer has players.
    if (!body.isCoach) {
      run('UPDATE users SET coach_id = NULL WHERE coach_id = ?', user.id as string);
      run('UPDATE users SET head_id = NULL, is_manager = 0 WHERE head_id = ?', user.id as string);
      run('UPDATE users SET invite_head = NULL, invite_role = NULL, invite_name = NULL WHERE invite_head = ?', user.id as string);
      if (user.is_manager !== 1) run('UPDATE users SET head_id = NULL WHERE id = ?', user.id as string);
    }
  }
  // Answering a head coach's invitation. Accepting is what opens this person's sessions (and, for a coach, their players) to the academy.
  if ('invite' in body) {
    const me = get('SELECT * FROM users WHERE id = ?', user.id as string)!;
    const head = inviter(me);
    if (body.invite === 'accept' && head && me.invite_role === 'player') run('UPDATE users SET coach_id = ? WHERE id = ?', head.id as string, user.id as string);
    else if (body.invite === 'accept' && head && !me.head_id && !get('SELECT id FROM users WHERE head_id = ?', user.id as string)) {
      if (me.invite_role === 'manager') run('UPDATE users SET head_id = ?, is_manager = 1 WHERE id = ?', head.id as string, user.id as string);
      else run('UPDATE users SET head_id = ?, is_manager = 0, is_coach = 1 WHERE id = ?', head.id as string, user.id as string);
    } else if (body.invite === 'accept') fail(409, 'this invitation can no longer be accepted');
    run('UPDATE users SET invite_head = NULL, invite_role = NULL, invite_name = NULL WHERE id = ?', user.id as string);
  }
  // A coach joins an academy by choosing its head coach; that lets the head coach and managers see this coach's players.
  if ('headId' in body) {
    const headId = body.headId === null ? null : String(body.headId);
    const me = get('SELECT * FROM users WHERE id = ?', user.id as string)!;
    if (headId !== null) {
      // Joining is by the head coach's invitation only; this route is for leaving.
      fail(403, 'ask the head coach to invite you');
      if (me.is_coach !== 1) fail(400, 'only a coach can join an academy as a coach');
      if (headId === user.id) fail(400, 'you cannot be your own head coach');
      const head = get('SELECT id, head_id, is_manager FROM users WHERE id = ? AND is_coach = 1', headId);
      if (!head) fail(404, 'coach not found');
      if (head!.head_id) fail(400, 'that coach belongs to another academy');
      if (get('SELECT id FROM users WHERE head_id = ? AND is_manager = 0', user.id as string)) fail(400, 'coaches work under you, so you are a head coach yourself');
    }
    // Players the head coach handed to this coach go back to the head coach.
    if (me.head_id) run('UPDATE users SET coach_id = ?, assigned_by = NULL WHERE coach_id = ? AND assigned_by = ?', me.head_id as string, user.id as string, me.head_id as string);
    run('UPDATE users SET head_id = ?, is_manager = 0 WHERE id = ?', headId, user.id as string);
  }
  if ('coachId' in body) {
    const coachId = body.coachId === null ? null : String(body.coachId);
    if (coachId !== null) {
      if (coachId === user.id) fail(400, 'you cannot be your own coach');
      if (!get('SELECT id FROM users WHERE id = ? AND is_coach = 1', coachId)) fail(404, 'coach not found');
    }
    run('UPDATE users SET coach_id = ?, assigned_by = NULL WHERE id = ?', coachId, user.id as string);
  }
  return toUser(get('SELECT * FROM users WHERE id = ?', user.id as string)!);
});

/** Coaches anyone signed in can choose from. Emails are never listed. */
route('GET', 'coaches', (req, _res, _p, url): CoachListItem[] => {
  const user = auth(req);
  const q = `%${(url.searchParams.get('q') ?? '').trim().toLowerCase().replace(/[%_]/g, '')}%`;
  return all(
    "SELECT id, name FROM users WHERE is_coach = 1 AND name != '' AND id != ? AND lower(name) LIKE ? ORDER BY name LIMIT 50",
    user.id as string, q,
  ).map((c) => ({ id: c.id as string, name: c.name as string }));
});

/** The players who have chosen the caller as their coach. */
route('GET', 'players', (req): PlayerListItem[] => {
  const user = auth(req);
  const head = academyOf(user);
  if (!head && !isAdmin(user)) fail(403, 'only coaches and managers have players');
  return all(
    `SELECT u.id, u.name, u.email, u.hand, u.coach_id, u.head_id, c.name AS coach_name, COUNT(s.id) AS sessions, MAX(s.date) AS last
       FROM users u LEFT JOIN sessions s ON s.user_id = u.id LEFT JOIN users c ON c.id = u.coach_id
      WHERE u.id != ? GROUP BY u.id ORDER BY last DESC, u.name`,
    user.id as string,
  ).filter((p) => isAdmin(user) || oversees(user, p)).map((p) => ({
    id: p.id as string, name: (p.name as string) || (p.email as string).split('@')[0],
    sessions: p.sessions as number, lastSession: (p.last as string | null) ?? null, hand: cleanHand(p.hand),
    coach: p.coach_id ? { id: p.coach_id as string, name: (p.coach_name as string) || 'coach' } : null,
  })).concat(user.is_coach === 1 ? all("SELECT id, name, invite_name FROM users WHERE invite_head = ? AND invite_role = 'player' ORDER BY name", user.id as string).map((p) => ({
    id: p.id as string, name: (p.invite_name as string) || (p.name as string) || 'invited', sessions: 0, lastSession: null, hand: 'auto' as const, coach: null, pending: true,
  })) : []);
});

/**
 * A coach adds a student by email. Someone who already has a profile must accept before anything of theirs
 * is shown. A new email gets a profile linked to this coach at once, so the coach can record for them
 * straight away; that person sees the coach in their profile when they first sign in and can remove them.
 */
route('POST', 'players', async (req) => {
  const user = auth(req);
  if (user.is_coach !== 1) fail(403, 'only a coach can add players');
  limit(`invite:${user.id}`, 30, 60 * 60_000);
  const body = await readJson(req);
  const email = String(body.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 200) fail(400, 'enter a valid email address');
  const name = cleanName(body.name);
  if (email === user.email) fail(400, 'that is you');
  const existing = get('SELECT * FROM users WHERE email = ?', email);
  if (!existing) run('INSERT INTO users (id, email, name, is_coach, hand, created_at, coach_id) VALUES (?, ?, ?, 0, ?, ?, ?)', randomUUID(), email, name, cleanHand(body.hand), new Date().toISOString(), user.id as string);
  else if (existing.coach_id !== user.id && (!existing.invite_head || existing.invite_head === user.id)) run("UPDATE users SET invite_head = ?, invite_role = 'player', invite_name = ? WHERE id = ?", user.id as string, name, existing.id as string);
  return { ok: true };
});

/** A coach lets a player go, or takes back an invitation. The player's sessions stay the player's. */
route('DELETE', 'players/:id', (req, _res, [id]) => {
  const user = auth(req);
  if (get('SELECT id FROM users WHERE id = ? AND coach_id = ?', id, user.id as string)) run('UPDATE users SET coach_id = NULL WHERE id = ?', id);
  else if (get("SELECT id FROM users WHERE id = ? AND invite_head = ? AND invite_role = 'player'", id, user.id as string)) run('UPDATE users SET invite_head = NULL, invite_role = NULL, invite_name = NULL WHERE id = ?', id);
  else fail(404, 'not one of your players');
  return { ok: true };
});

/** One person's sessions added up: for themselves, or for whoever looks after them. */
route('GET', 'players/:id/overview', (req, _res, [id]): PlayerOverview => {
  const user = auth(req);
  const who = id === 'me' ? (user.id as string) : id;
  if (who !== user.id && (!UUID.test(who) || !looksAfter(user, who))) fail(404, 'player not found');
  const rows = all('SELECT date, duration, strokes, data FROM sessions WHERE user_id = ? ORDER BY date DESC LIMIT 40', who);
  const types = new Map<string, number>();
  const checks = new Map<string, PlayerOverview['checks'][number]>();
  let minutes = 0, strokes = 0, trips = 0, back = 0;
  const weeks = Array<number>(8).fill(0);
  rows.forEach((r, i) => {
    minutes += (r.duration as number) / 60;
    const w = Math.floor((Date.now() - Date.parse(r.date as string)) / (7 * 86400_000));
    if (w >= 0 && w < 8) weeks[7 - w]++;
    let sm: SavedSession['summary'] | undefined;
    try { sm = (JSON.parse(r.data as string) as SavedSession).summary; } catch { return; }
    if (!sm) return;
    strokes += sm.strokeTotal?.us ?? 0;
    for (const [t, n] of Object.entries(sm.strokes?.us ?? {})) types.set(t, (types.get(t) ?? 0) + (n ?? 0));
    for (const list of Object.values(sm.technique ?? {})) for (const row of list) {
      // The fixed recover-to-base check was withdrawn as unreliable; old sessions still carry it.
      if (row.rule === 'recovery') continue;
      const c = checks.get(row.rule) ?? { rule: row.rule, label: row.label, fix: row.fix, pass: 0, total: 0, recent: [0, 0] as [number, number], earlier: [0, 0] as [number, number] };
      c.pass += row.pass; c.total += row.total;
      const part = i < 5 ? c.recent : c.earlier;
      part[0] += row.pass; part[1] += row.total;
      checks.set(row.rule, c);
    }
    for (const f of Object.values(sm.footwork ?? {})) { trips += f.reaches; back += f.reaches * f.recovered; }
  });
  return {
    sessions: rows.length, minutes: Math.round(minutes), strokes,
    types: [...types].map(([type, n]) => ({ type, n })).sort((a, b) => b.n - a.n),
    checks: [...checks.values()].filter((c) => c.total >= 3).sort((a, b) => a.pass / a.total - b.pass / b.total),
    footwork: { trips, recovered: trips ? back / trips : null },
    weeks,
  };
});

/** The caller's academy: the coaches under the head coach and the managers. A coach on their own gets an empty list. */
route('GET', 'academy', (req): { head: { id: string; name: string } | null; canEdit: boolean; members: AcademyMember[] } => {
  const user = auth(req);
  const headId = academyOf(user);
  if (!headId) fail(403, 'only coaches and managers have an academy');
  const head = get('SELECT id, name FROM users WHERE id = ?', headId)!;
  const members = all(
    `SELECT u.id, u.name, u.email, u.is_manager, (SELECT COUNT(*) FROM users p WHERE p.coach_id = u.id) AS players
       FROM users u WHERE u.head_id = ? ORDER BY u.is_manager DESC, u.name`, headId,
  ).map((m): AcademyMember => ({ id: m.id as string, name: (m.name as string) || (m.email as string).split('@')[0], role: m.is_manager === 1 ? 'manager' : 'coach', players: m.players as number }));
  // People invited and not yet in: only the head coach sees these, by the name the head coach gave or the start of the email typed.
  if (headId === user.id) for (const m of all("SELECT id, name, invite_name, invite_role FROM users WHERE invite_head = ? AND invite_role IS NOT 'player' ORDER BY name", headId))
    members.push({ id: m.id as string, name: (m.invite_name as string) || (m.name as string) || 'invited', role: m.invite_role === 'manager' ? 'manager' : 'coach', players: 0, pending: true });
  return { head: { id: head.id as string, name: head.name as string }, canEdit: headId === user.id && !user.head_id, members };
});

/** Only a head coach changes the academy: a coach who does not work under someone else. */
function headCoach(req: IncomingMessage): Row {
  const user = auth(req);
  if (user.is_coach !== 1 || user.head_id) fail(403, 'only the head coach can change the academy');
  return user;
}

/**
 * The head coach invites a coach or a manager by email. Nothing is shared until that person signs in with
 * the email and accepts. The answer is the same whether or not the email has a profile, so this cannot be
 * used to find out who has an account.
 */
route('POST', 'academy/members', async (req) => {
  const user = headCoach(req);
  limit(`invite:${user.id}`, 30, 60 * 60_000);
  const body = await readJson(req);
  const role = body.role === 'manager' ? 'manager' : 'coach';
  const email = String(body.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 200) fail(400, 'enter a valid email address');
  const name = cleanName(body.name);
  if (email === user.email) fail(400, 'that is you');
  const existing = get('SELECT * FROM users WHERE email = ?', email);
  if (!existing) {
    run('INSERT INTO users (id, email, name, is_coach, hand, created_at, invite_head, invite_role) VALUES (?, ?, ?, 0, ?, ?, ?, ?)',
      randomUUID(), email, name, 'auto', new Date().toISOString(), user.id as string, role);
  } else if (existing.head_id === user.id) {
    // Already in this academy: the head coach may change their role between coach and manager.
    run('UPDATE users SET is_manager = ?, is_coach = CASE WHEN ? = 1 THEN is_coach ELSE 1 END WHERE id = ?', role === 'manager' ? 1 : 0, role === 'manager' ? 1 : 0, existing.id as string);
  } else if (!existing.head_id && (!existing.invite_head || existing.invite_head === user.id)) {
    // Someone else's invitation that is still waiting is never replaced.
    run('UPDATE users SET invite_head = ?, invite_role = ?, invite_name = ? WHERE id = ?', user.id as string, role, name, existing.id as string);
  }
  return { ok: true };
});

route('DELETE', 'academy/members/:id', (req, _res, [id]) => {
  const user = headCoach(req);
  if (get('SELECT id FROM users WHERE id = ? AND head_id = ?', id, user.id as string)) {
    run('UPDATE users SET coach_id = ?, assigned_by = NULL WHERE coach_id = ? AND assigned_by = ?', user.id as string, id, user.id as string);
    run('UPDATE users SET head_id = NULL, is_manager = 0 WHERE id = ?', id);
  }
  else if (get("SELECT id FROM users WHERE id = ? AND invite_head = ? AND invite_role IS NOT 'player'", id, user.id as string)) run('UPDATE users SET invite_head = NULL, invite_role = NULL, invite_name = NULL WHERE id = ?', id);
  else fail(404, 'not in your academy');
  return { ok: true };
});

/** The head coach moves a player of the academy to another of its coaches (or to themselves). */
route('PATCH', 'academy/players/:id', async (req, _res, [id]) => {
  const user = headCoach(req);
  const body = await readJson(req);
  const coachId = String(body.coachId ?? '');
  const player = get('SELECT id, coach_id, head_id FROM users WHERE id = ?', id);
  if (!player || !player.coach_id || !oversees(user, player)) fail(404, 'player not found');
  if (coachId !== user.id && !get('SELECT id FROM users WHERE id = ? AND head_id = ? AND is_coach = 1', coachId, user.id as string)) fail(404, 'coach not in your academy');
  if (coachId === id) fail(400, 'a coach cannot coach themselves');
  run('UPDATE users SET coach_id = ?, assigned_by = ? WHERE id = ?', coachId, coachId === user.id ? null : (user.id as string), id);
  return { ok: true };
});

/** An admin sets up a profile for someone; that person then signs in with the same email. */
route('POST', 'admin/users', async (req) => {
  const user = auth(req);
  if (!isAdmin(user)) fail(403, 'admins only');
  const body = await readJson(req);
  const email = String(body.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 200) fail(400, 'enter a valid email address');
  const name = cleanName(body.name);
  const existing = get('SELECT id FROM users WHERE email = ?', email);
  if (existing) fail(409, 'someone with that email already has a profile');
  const id = randomUUID();
  run('INSERT INTO users (id, email, name, is_coach, hand, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, email, name, body.isCoach ? 1 : 0, cleanHand(body.hand), new Date().toISOString());
  return { id, name };
});

route('GET', 'sessions', (req, _res, _p, url): SessionListItem[] => {
  const user = auth(req);
  const player = url.searchParams.get('player');
  let owner = user.id as string;
  if (player && player !== owner) {
    if (!looksAfter(user, player) || !get('SELECT id FROM users WHERE id = ?', player)) fail(404, 'player not found');
    owner = player;
  }
  return all('SELECT id, date, mode, format, duration, strokes FROM sessions WHERE user_id = ? ORDER BY date DESC LIMIT 500', owner).map(listItem);
});

route('GET', 'sessions/:id', (req, _res, [id]): SavedSession => {
  const s = readableSession(auth(req), id);
  return { ...(JSON.parse(s.data as string) as SavedSession), owner: { id: s.user_id as string, name: s.owner_name as string } };
});

/** Other sessions this person may read that were recorded at the same time (the phone behind the other player). */
route('GET', 'sessions/:id/overlapping', (req, _res, [id]) => {
  const user = auth(req);
  const s = readableSession(user, id);
  const end = Date.parse(s.date as string), start = end - (s.duration as number) * 1000;
  if (!Number.isFinite(end)) return [];
  const rows = all(
    `SELECT s.id, s.date, s.mode, s.format, s.duration, s.strokes, s.user_id, o.name AS owner_name, o.coach_id AS owner_coach, o.head_id AS owner_head
       FROM sessions s JOIN users o ON o.id = s.user_id
      WHERE s.id != ? AND s.date > ? AND s.date < ? ORDER BY s.date ASC LIMIT 2000`,
    id, new Date(start).toISOString(), new Date(end + 4 * 3600_000).toISOString());
  return rows
    .filter((r) => r.user_id === user.id || isAdmin(user) || oversees(user, { id: r.user_id, coach_id: r.owner_coach, head_id: r.owner_head }))
    .filter((r) => { const e = Date.parse(r.date as string), b = e - (r.duration as number) * 1000; return Math.min(e, end) - Math.max(b, start) >= 20_000; })
    .slice(0, 10)
    .map((r) => ({ ...listItem(r), owner: (r.owner_name as string) || 'player' }));
});

route('PUT', 'sessions/:id', async (req, _res, [id]) => {
  const user = auth(req);
  if (!UUID.test(id)) fail(400, 'invalid session id');
  const body = await readJson(req);
  limit(`save:${user.id}`, 240, 60 * 60_000);
  if (body.id !== id) fail(400, 'id in the body must match the URL');
  if (typeof body.date !== 'string' || Number.isNaN(Date.parse(body.date))) fail(400, 'date must be an ISO date string');
  const { setup, summary } = body;
  if (!isObject(setup) || !['practice', 'match'].includes(setup.mode as string) || !['singles', 'doubles'].includes(setup.format as string)) fail(400, 'setup is missing or invalid');
  if (!isObject(summary) || typeof summary.duration !== 'number' || !isObject(summary.strokeTotal) || typeof summary.strokeTotal.us !== 'number') fail(400, 'summary is missing or invalid');
  // A coach or admin can record a session on their own phone for one of their players.
  let owner = user.id as string;
  if (typeof body.playerId === 'string' && body.playerId !== owner) {
    if (!looksAfter(user, body.playerId) || !get('SELECT id FROM users WHERE id = ?', body.playerId)) fail(404, 'player not found');
    if (!isAdmin(user) && user.is_coach !== 1) fail(403, 'only a coach records sessions for a player');
    owner = body.playerId;
  }
  const existing = get('SELECT user_id, data FROM sessions WHERE id = ?', id);
  if (existing && existing.user_id !== owner) fail(403, 'this session belongs to another account');
  // A session already stored for someone else is only replaced by whoever recorded it.
  if (existing && owner !== user.id && !isAdmin(user) && (JSON.parse(existing.data as string) as { recordedBy?: string }).recordedBy !== user.id) fail(403, 'only whoever recorded this session can change it');
  if (owner !== user.id) body.recordedBy = user.id; else delete body.recordedBy;
  delete body.owner;
  const sm = summary as { duration: number; strokeTotal: { us: number } };
  const st = setup as { mode: string; format: string };
  run(
    `INSERT INTO sessions (id, user_id, date, mode, format, duration, strokes, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET date = excluded.date, mode = excluded.mode, format = excluded.format,
       duration = excluded.duration, strokes = excluded.strokes, data = excluded.data`,
    id, owner, body.date as string, st.mode, st.format, sm.duration, Math.round(sm.strokeTotal.us), JSON.stringify(body));
  return { id };
});

async function storedVideo(id: string): Promise<{ file: string; size: number; type: string } | null> {
  for (const [type, ext] of Object.entries(VIDEO_TYPES)) {
    const file = join(VIDEO_DIR, `${id}.${ext}`);
    const info = await stat(file).catch(() => null);
    if (info) return { file, size: info.size, type };
  }
  return null;
}
const removeVideo = (id: string) => Promise.all(['mp4', 'webm', 'part'].map((ext) => rm(join(VIDEO_DIR, `${id}.${ext}`), { force: true })));

/** Keeps the video store within its size by removing the oldest videos. */
async function trimVideos() {
  const files = await Promise.all((await readdir(VIDEO_DIR)).map(async (name) => ({ name, ...(await stat(join(VIDEO_DIR, name))) })));
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let total = 0;
  const tooOld = Date.now() - VIDEO_KEEP_DAYS * 86_400_000;
  for (const f of files) {
    total += f.size;
    if (total > VIDEO_STORE || f.mtimeMs < tooOld) await rm(join(VIDEO_DIR, f.name), { force: true });
  }
}

// How much of a session's video the server already holds, so an interrupted upload carries on.
route('GET', 'sessions/:id/video/have', async (req, _res, [id]) => {
  readableSession(auth(req), id);
  const done = await storedVideo(id);
  if (done) return { size: done.size, done: true };
  const part = await stat(join(VIDEO_DIR, `${id}.part`)).catch(() => null);
  return { size: part?.size ?? 0, done: false };
});

// The phone sends the video in pieces: ?at= is where this piece starts, ?total= the full size.
route('PUT', 'sessions/:id/video', async (req, _res, [id], url) => {
  const user = auth(req);
  const s = readableSession(user, id);
  if (!mayUpload(user, s)) fail(403, 'only the phone that recorded the session can add its video');
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (VIDEO_STORE <= 0) fail(403, 'this server does not keep videos');
  if (!VIDEO_TYPES[type]) fail(415, 'unsupported video type');
  const at = Number(url.searchParams.get('at')), total = Number(url.searchParams.get('total'));
  if (!Number.isInteger(at) || !Number.isInteger(total) || at < 0 || total <= 0 || total > MAX_VIDEO) fail(400, 'bad position or size');
  if (await storedVideo(id)) return { size: total, done: true };
  await mkdir(VIDEO_DIR, { recursive: true });
  const part = join(VIDEO_DIR, `${id}.part`);
  if (at === 0) await rm(part, { force: true });
  const have = (await stat(part).catch(() => null))?.size ?? 0;
  if (have !== at) fail(409, `expected the piece starting at ${have}`);
  const data = await readRaw(req, MAX_VIDEO_CHUNK);
  if (!data.length || at + data.length > total) fail(400, 'piece does not fit');
  await appendFile(part, data);
  if (at + data.length < total) return { size: at + data.length, done: false };
  await rename(part, join(VIDEO_DIR, `${id}.${VIDEO_TYPES[type]}`));
  await trimVideos();
  return { size: total, done: true };
});

route('GET', 'sessions/:id/video', async (req, res, [id]) => {
  readableSession(auth(req), id);
  const v = await storedVideo(id);
  if (!v) fail(404, 'no video stored for this session');
  res.writeHead(200, { 'content-type': v!.type, 'content-length': v!.size, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
  createReadStream(v!.file).on('error', () => res.destroy()).pipe(res);
  return res;
});

// ---- Google Drive (the admin's), where session videos go --------------------
const admin = (req: IncomingMessage) => {
  const u = auth(req);
  if (!isAdmin(u)) fail(403, 'admin only');
  return u;
};
/** Runs a Drive step, turning its failures into answers the app can show. */
async function drive<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (e) {
    if (e instanceof DriveError) fail(e.status, e.message);
    throw e;
  }
}
route('GET', 'admin/drive', (req) => { admin(req); return driveStatus(); });
route('POST', 'admin/drive/connect', async (req) => { admin(req); const body = await readJson(req); return drive(() => startConnect(body)); });
route('POST', 'admin/drive/poll', async (req) => { admin(req); const state = await drive(pollConnect); return { state, status: driveStatus() }; });
route('POST', 'admin/drive/restore', async (req) => {
  admin(req);
  const body = await readJson(req);
  await drive(() => useRestoreDetails(String(body.text ?? '')));
  return driveStatus();
});
route('POST', 'admin/drive/test', async (req) => { admin(req); await drive(testDrive); return { ok: true }; });
route('DELETE', 'admin/drive', async (req) => { admin(req); await disconnectDrive(); return driveStatus(); });

// A player's phone asks where to send a session's zip; it then uploads straight to Google.
route('POST', 'sessions/:id/drive-upload', async (req, _res, [id]) => {
  const user = auth(req);
  const s = readableSession(user, id);
  if (!mayUpload(user, s)) fail(403, 'only the phone that recorded the session can send its video');
  limit(`drive:${user.id}`, 120, 60 * 60_000);
  const body = await readJson(req);
  const size = Number(body.size);
  if (!Number.isInteger(size) || size <= 0 || size > MAX_VIDEO) fail(400, 'bad size');
  const who = String(s.owner_name ?? '').replace(/[^\p{L}\p{N} ]/gu, '').trim().slice(0, 40) || 'player';
  const ver = String(body.version ?? '').replace(/[^\w.:-]/g, '').slice(0, 24);
  const name = `${String(s.date).slice(0, 16).replace(/[:T]/g, '-')} ${who} ${id.slice(0, 8)}${ver ? ` ${ver.replace(/:/g, '')}` : ''}.zip`;
  const origin = String(req.headers.origin ?? `https://${req.headers.host ?? ''}`);
  return { url: await drive(() => openUpload(name, size, 'application/zip', origin)), name };
});

// The phone says how sending a video went (asked, sent, failed and why, video no longer on the phone).
route('POST', 'sessions/:id/drive-report', async (req, _res, [id]) => {
  const user = auth(req);
  readableSession(user, id);
  limit(`drivelog:${user.id}`, 300, 60 * 60_000);
  const body = await readJson(req);
  const clean = (v: unknown, n: number) => String(v ?? '').replace(/[^\x20-\x7e]/g, ' ').slice(0, n);
  run('INSERT INTO drive_log (session_id, at, what, msg) VALUES (?, ?, ?, ?)', id, new Date().toISOString(), clean(body.what, 20), clean(body.msg, 300));
  run('DELETE FROM drive_log WHERE n <= (SELECT MAX(n) FROM drive_log) - 2000');
  return { ok: true };
});

// ---- analysis feed -----------------------------------------------------------
// Read access for whoever tunes the rules, without a player's sign-in: every session's
// data, and its video while one is held. Off unless FEED_KEY is set on the server.
const FEED_KEY = process.env.FEED_KEY ?? '';
function feedAuth(req: IncomingMessage) {
  const given = Buffer.from(String(req.headers['x-feed-key'] ?? ''));
  const want = Buffer.from(FEED_KEY);
  if (FEED_KEY.length < 32 || given.length !== want.length || !timingSafeEqual(given, want)) fail(404, 'not found');
}
route('GET', 'feed', async (req, _res, _p, url) => {
  feedAuth(req);
  const since = url.searchParams.get('since') ?? '';
  const rows = all('SELECT s.id, s.date, s.mode, s.format, s.duration, s.strokes, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.date > ? ORDER BY s.date DESC LIMIT 200', since);
  return Promise.all(rows.map(async (r) => ({ ...r, video: (await storedVideo(r.id as string))?.size ?? 0 })));
});
route('GET', 'feed-drive-log', (req) => {
  feedAuth(req);
  return all('SELECT session_id, at, what, msg FROM drive_log ORDER BY n DESC LIMIT 400');
});
route('GET', 'feed/:id', (req, _res, [id]) => {
  feedAuth(req);
  const s = UUID.test(id) && get('SELECT data FROM sessions WHERE id = ?', id);
  if (!s) fail(404, 'not found');
  return JSON.parse((s as Row).data as string);
});
route('GET', 'feed/:id/video', async (req, res, [id]) => {
  feedAuth(req);
  const v = UUID.test(id) ? await storedVideo(id) : null;
  if (!v) fail(404, 'not found');
  res.writeHead(200, { 'content-type': v!.type, 'content-length': v!.size, 'cache-control': 'private, no-store' });
  createReadStream(v!.file).on('error', () => res.destroy()).pipe(res);
  return res;
});
// The session's zip (video, data, shuttle picture) straight from Google Drive; nothing touches this server's disk.
route('GET', 'feed/:id/zip', async (req, res, [id]) => {
  feedAuth(req);
  if (!UUID.test(id) || !driveConnected()) fail(404, 'not found');
  const z = await openStored(id).catch((e) => fail(e instanceof DriveError ? e.status : 502, e instanceof DriveError ? e.message : 'Google Drive failed'));
  if (!z) fail(404, 'not found');
  res.writeHead(200, { 'content-type': 'application/zip', ...(z!.size ? { 'content-length': z!.size } : {}), 'cache-control': 'private, no-store' });
  Readable.fromWeb(z!.body as import('node:stream/web').ReadableStream<Uint8Array>).on('error', () => res.destroy()).pipe(res);
  return res;
});
// The same zip for the people allowed to see the session (the player, their coach, the academy, the admin),
// so a video recorded on one phone can be fetched on another. It passes through; nothing is kept here.
route('GET', 'sessions/:id/drive', async (req, _res, [id]) => {
  readableSession(auth(req), id);
  if (!driveConnected()) return { have: false, size: 0 };
  const f = await drive(() => findStored(id));
  return { have: !!f, size: Number(f?.size ?? 0) };
});
const zipTickets = new Map<string, { id: string; until: number }>();
route('POST', 'sessions/:id/zip-ticket', (req, _res, [id]) => {
  const user = auth(req);
  readableSession(user, id);
  if (!driveConnected()) fail(404, 'not found');
  limit(`zip:${user.id}`, 40, 60 * 60_000);
  const now = Date.now();
  for (const [k, v] of zipTickets) if (v.until < now) zipTickets.delete(k);
  const ticket = randomBytes(24).toString('hex');
  zipTickets.set(ticket, { id, until: now + 2 * 60_000 });
  return { ticket };
});
// The ticket is the permission: it is long, random, works once and for two minutes.
route('GET', 'zip/:ticket', async (_req, res, [ticket]) => {
  const t = zipTickets.get(ticket);
  zipTickets.delete(ticket);
  if (!t || t.until < Date.now()) fail(404, 'This download link has expired: go back and tap download again.');
  const z = await openStored(t!.id).catch((e) => fail(e instanceof DriveError ? e.status : 502, e instanceof DriveError ? e.message : 'Google Drive failed'));
  if (!z) fail(404, 'not found');
  const name = z!.name.replace(/[^\w .-]/g, '_');
  res.writeHead(200, { 'content-type': 'application/zip', ...(z!.size ? { 'content-length': z!.size } : {}), 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'private, no-store' });
  Readable.fromWeb(z!.body as import('node:stream/web').ReadableStream<Uint8Array>).on('error', () => res.destroy()).pipe(res);
  return res;
});
// Once a video has been studied it is removed, so the store stays small.
route('DELETE', 'feed/:id/video', async (req, _res, [id]) => {
  feedAuth(req);
  if (!UUID.test(id)) fail(404, 'not found');
  await removeVideo(id);
  return { ok: true };
});

route('DELETE', 'sessions/:id', async (req, _res, [id]) => {
  const user = auth(req);
  const s = readableSession(user, id);
  if (s.user_id !== user.id) fail(403, 'only the player can delete a session');
  const notes = all('SELECT id FROM notes WHERE session_id = ?', id);
  run('DELETE FROM sessions WHERE id = ?', id);
  await removeVideo(id);
  await Promise.all(notes.map((n) => rm(join(AUDIO_DIR, n.id as string), { force: true })));
  return { ok: true };
});

const NOTE_SELECT = 'SELECT n.*, a.name AS author_name FROM notes n JOIN users a ON a.id = n.author_id';

route('GET', 'sessions/:id/notes', (req, _res, [id]): Note[] => {
  readableSession(auth(req), id);
  return all(`${NOTE_SELECT} WHERE n.session_id = ? ORDER BY n.created_at`, id).map(toNote);
});

/** Create or update a note. The id comes from the phone so a retried upload never duplicates it. */
route('PUT', 'sessions/:id/notes/:noteId', async (req, _res, [id, noteId]) => {
  const user = auth(req);
  const s = readableSession(user, id);
  if (!UUID.test(noteId)) fail(400, 'invalid note id');
  const body = await readJson(req);
  const kind = body.kind === 'audio' ? 'audio' : 'text';
  const text = String(body.text ?? '').trim().slice(0, 4000);
  if (kind === 'text' && !text) fail(400, 'a text note cannot be empty');
  // A coach always speaks as the coach; a player may log what their coach said in person.
  const role = s.user_id === user.id ? (body.role === 'coach' ? 'coach' : 'player') : 'coach';
  const duration = Math.max(0, Math.min(3600, Number(body.duration) || 0));
  const createdAt = typeof body.createdAt === 'string' && !Number.isNaN(Date.parse(body.createdAt)) ? body.createdAt : new Date().toISOString();
  const existing = get('SELECT author_id, session_id FROM notes WHERE id = ?', noteId);
  if (existing && (existing.author_id !== user.id || existing.session_id !== id)) fail(403, 'this note belongs to someone else');
  run(
    `INSERT INTO notes (id, session_id, author_id, kind, role, text, duration, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET text = excluded.text, role = excluded.role, duration = excluded.duration`,
    noteId, id, user.id as string, kind, role, text, duration, createdAt);
  return toNote(get(`${NOTE_SELECT} WHERE n.id = ?`, noteId)!);
});

function noteFor(user: Row, noteId: string): Row {
  if (!UUID.test(noteId)) fail(400, 'invalid note id');
  const n = get('SELECT * FROM notes WHERE id = ?', noteId);
  if (!n) fail(404, 'note not found');
  readableSession(user, n!.session_id as string);
  return n as Row;
}

route('PUT', 'notes/:noteId/audio', async (req, _res, [noteId]) => {
  const user = auth(req);
  const n = noteFor(user, noteId);
  if (n.author_id !== user.id) fail(403, 'only the author can attach the recording');
  const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!AUDIO_TYPES.includes(mime)) fail(415, 'unsupported audio type');
  const data = await readRaw(req, MAX_AUDIO);
  if (!data.length) fail(400, 'empty recording');
  await mkdir(AUDIO_DIR, { recursive: true });
  await writeFile(join(AUDIO_DIR, noteId), data);
  run('UPDATE notes SET mime = ? WHERE id = ?', mime, noteId);
  return { ok: true };
});

route('GET', 'notes/:noteId/audio', async (req, res, [noteId]) => {
  const n = noteFor(auth(req), noteId);
  const file = join(AUDIO_DIR, noteId);
  const info = n.mime ? await stat(file).catch(() => null) : null;
  if (!info) fail(404, 'recording not uploaded yet');
  res.writeHead(200, {
    'content-type': n.mime as string, 'content-length': info!.size,
    'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff',
  });
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
  return res;
});

route('DELETE', 'notes/:noteId', async (req, _res, [noteId]) => {
  const user = auth(req);
  const n = noteFor(user, noteId);
  if (n.author_id !== user.id) fail(403, 'only the author can delete a note');
  run('DELETE FROM notes WHERE id = ?', noteId);
  await rm(join(AUDIO_DIR, noteId), { force: true });
  return { ok: true };
});

async function api(req: IncomingMessage, res: ServerResponse, path: string, url: URL) {
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.path.exec(path);
    if (!m) continue;
    const out = await r.handler(req, res, m.slice(1), url);
    if (out !== res) json(res, 200, out);
    return;
  }
  fail(404, 'not found');
}

// ---- static app --------------------------------------------------------------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
  '.task': 'application/octet-stream', '.png': 'image/png', '.ico': 'image/x-icon',
};

async function serveStatic(res: ServerResponse, path: string, method: string) {
  let file = normalize(join(CLIENT_DIR, path));
  if (file !== CLIENT_DIR && !file.startsWith(CLIENT_DIR + sep)) fail(403, 'forbidden');
  const info = await stat(file).catch(() => null);
  if (!info || info.isDirectory()) file = join(CLIENT_DIR, 'index.html');
  const final = await stat(file).catch(() => null);
  if (!final) fail(503, 'the app has not been built yet: run npm run build');
  const hashed = file.includes(`${sep}assets${sep}`);
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'content-length': final!.size,
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (method === 'HEAD') return void res.end();
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

/** Sent with every answer: the app loads only its own code, cannot be framed, and is always fetched over HTTPS. */
const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=31536000',
  'permissions-policy': 'camera=(self), microphone=(self), geolocation=()',
  'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' blob: data: https://storage.googleapis.com https://www.googleapis.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
};
const server = createServer((req, res) => {
  let url: URL;
  let path: string;
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
    path = decodeURIComponent(url.pathname);
  } catch {
    return json(res, 400, { error: 'bad path' });
  }
  const work = path.startsWith('/api/')
    ? api(req, res, path.slice(5), url)
    : req.method === 'GET' || req.method === 'HEAD'
      ? serveStatic(res, path, req.method)
      : Promise.reject(new HttpError(405, 'method not allowed'));
  work.catch((e: Error) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) json(res, status, { error: status === 500 ? 'internal error' : e.message });
    else res.destroy();
  });
});

server.listen(PORT, () =>
  console.log(`XDab server on http://localhost:${PORT} (data in ${DATA_DIR}, email ${mailConfigured ? 'on' : 'off'})`));
