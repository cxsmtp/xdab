import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** End-to-end tests against the built server (run `npm run build -w server` first). */
const PORT = 4300 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}/api`;
let proc: ChildProcess;
let dataDir: string;

async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: Buffer; type?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.raw) headers['content-type'] = opts.type ?? 'audio/webm';
  const res = await fetch(`${BASE}/${path}`, { method, headers, body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined) });
  const isJson = res.headers.get('content-type')?.includes('json');
  return { status: res.status, body: (isJson ? await res.json() : Buffer.from(await res.arrayBuffer())) as any, type: res.headers.get('content-type') };
}

async function signIn(email: string, name: string, extra: Record<string, unknown> = {}) {
  const req = await call('POST', 'auth/request', { body: { email } });
  expect(req.status).toBe(200);
  const ver = await call('POST', 'auth/verify', { body: { email, code: req.body.devCode } });
  expect(ver.status).toBe(200);
  const me = await call('PATCH', 'me', { token: ver.body.token, body: { name, ...extra } });
  expect(me.status).toBe(200);
  return { token: ver.body.token as string, user: me.body };
}

const session = (id: string) => ({
  id, date: new Date().toISOString(),
  setup: { mode: 'practice', format: 'singles', usNames: [], themNames: [], usHands: [], voice: false, model: 'lite' },
  summary: { duration: 60, strokes: { us: {}, them: {} }, strokeTotal: { us: 12, them: 9 }, technique: {}, players: {}, rallies: [] },
  log: [{ t: 1.2, p: 'us1', r: 1, type: 'clear', side: 'f', zone: 'rear', v: 7.1, x: 3, y: 12 }],
});

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'xdab-test-'));
  proc = spawn(process.execPath, ['--no-warnings', join(__dirname, '../dist/index.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DEV_SHOW_CODE: '1', ADMIN_EMAILS: 'boss@example.com', MAIL_API_TOKEN: '', MAIL_MAILBOX_ID: '' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

afterAll(() => {
  proc?.kill();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('sign-in', () => {
  it('rejects a wrong code and locks the code after repeated guesses', async () => {
    const email = 'guess@example.com';
    const req = await call('POST', 'auth/request', { body: { email } });
    const wrong = req.body.devCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await call('POST', 'auth/verify', { body: { email, code: wrong } })).status).toBe(400);
    // Even the right code is refused once the attempts are used up.
    expect((await call('POST', 'auth/verify', { body: { email, code: req.body.devCode } })).status).toBe(400);
  });

  it('refuses to send a second code straight away, and rejects bad addresses', async () => {
    expect((await call('POST', 'auth/request', { body: { email: 'twice@example.com' } })).status).toBe(200);
    expect((await call('POST', 'auth/request', { body: { email: 'twice@example.com' } })).status).toBe(429);
    expect((await call('POST', 'auth/request', { body: { email: 'not-an-email' } })).status).toBe(400);
  });

  it('requires a token for private data', async () => {
    expect((await call('GET', 'me')).status).toBe(401);
    expect((await call('GET', 'sessions')).status).toBe(401);
    expect((await call('GET', 'me', { token: 'f'.repeat(64) })).status).toBe(401);
  });
});

describe('players, coaches, sessions and notes', () => {
  it('lets only the player and their chosen coach see a session', async () => {
    const coach = await signIn('coach@example.com', 'Coach Rao', { isCoach: true });
    const other = await signIn('other@example.com', 'Other Coach', { isCoach: true });
    const player = await signIn('player@example.com', 'Asha');
    const id = randomUUID();

    expect((await call('PUT', `sessions/${id}`, { token: player.token, body: session(id) })).status).toBe(200);
    // Uploading twice is harmless.
    expect((await call('PUT', `sessions/${id}`, { token: player.token, body: session(id) })).status).toBe(200);
    expect((await call('GET', 'sessions', { token: player.token })).body).toHaveLength(1);

    // Before being chosen, the coach sees nothing.
    expect((await call('GET', `sessions/${id}`, { token: coach.token })).status).toBe(404);
    expect((await call('GET', 'players', { token: coach.token })).body).toEqual([]);

    // The coach list shows names only, never emails.
    const coaches = await call('GET', 'coaches?q=rao', { token: player.token });
    expect(coaches.body).toEqual([{ id: coach.user.id, name: 'Coach Rao' }]);
    const me = await call('PATCH', 'me', { token: player.token, body: { coachId: coach.user.id } });
    expect(me.body.coach).toEqual({ id: coach.user.id, name: 'Coach Rao' });

    const seen = await call('GET', `sessions/${id}`, { token: coach.token });
    expect(seen.status).toBe(200);
    expect(seen.body.owner.name).toBe('Asha');
    expect(seen.body.log[0].type).toBe('clear');
    expect((await call('GET', 'players', { token: coach.token })).body[0]).toMatchObject({ name: 'Asha', sessions: 1 });
    expect((await call('GET', `sessions?player=${player.user.id}`, { token: coach.token })).body).toHaveLength(1);

    // Another coach, and overwriting someone else's session, are refused.
    expect((await call('GET', `sessions/${id}`, { token: other.token })).status).toBe(404);
    expect((await call('GET', `sessions?player=${player.user.id}`, { token: other.token })).status).toBe(404);
    expect((await call('PUT', `sessions/${id}`, { token: other.token, body: session(id) })).status).toBe(403);
    expect((await call('DELETE', `sessions/${id}`, { token: coach.token })).status).toBe(403);

    // Coach leaves a voice note; the player can hear it, a stranger cannot.
    const noteId = randomUUID();
    const audio = Buffer.from('fake-webm-bytes');
    const note = await call('PUT', `sessions/${id}/notes/${noteId}`, { token: coach.token, body: { kind: 'audio', role: 'player', duration: 4.2 } });
    expect(note.body).toMatchObject({ kind: 'audio', role: 'coach', hasAudio: false, author: { name: 'Coach Rao' } });
    expect((await call('PUT', `notes/${noteId}/audio`, { token: player.token, raw: audio })).status).toBe(403);
    expect((await call('PUT', `notes/${noteId}/audio`, { token: coach.token, raw: audio, type: 'text/html' })).status).toBe(415);
    expect((await call('PUT', `notes/${noteId}/audio`, { token: coach.token, raw: audio, type: 'audio/webm;codecs=opus' })).status).toBe(200);
    const heard = await call('GET', `notes/${noteId}/audio`, { token: player.token });
    expect(heard.type).toBe('audio/webm');
    expect(Buffer.compare(heard.body, audio)).toBe(0);
    expect((await call('GET', `notes/${noteId}/audio`, { token: other.token })).status).toBe(404);
    expect((await call('GET', `notes/${noteId}/audio`)).status).toBe(401);

    // The player adds a text note of their own.
    const mine = randomUUID();
    expect((await call('PUT', `sessions/${id}/notes/${mine}`, { token: player.token, body: { kind: 'text', text: 'Work on footwork' } })).body.role).toBe('player');
    const notes = await call('GET', `sessions/${id}/notes`, { token: coach.token });
    expect(notes.body.map((n: any) => [n.kind, n.role, n.hasAudio])).toEqual([['audio', 'coach', true], ['text', 'player', false]]);
    expect((await call('DELETE', `notes/${mine}`, { token: coach.token })).status).toBe(403);

    // Dropping the coach removes their access at once.
    await call('PATCH', 'me', { token: player.token, body: { coachId: null } });
    expect((await call('GET', `sessions/${id}`, { token: coach.token })).status).toBe(404);
    expect((await call('GET', `notes/${noteId}/audio`, { token: coach.token })).status).toBe(404);

    // Signing out invalidates the token; deleting the session removes its notes.
    expect((await call('DELETE', `sessions/${id}`, { token: player.token })).status).toBe(200);
    expect((await call('GET', `sessions/${id}/notes`, { token: player.token })).status).toBe(404);
    await call('POST', 'auth/logout', { token: player.token });
    expect((await call('GET', 'me', { token: player.token })).status).toBe(401);
  });

  it('keeps the racket hand on a profile and shows it to the coach', async () => {
    const coach = await signIn(`${randomUUID()}@example.com`, 'Hand Coach', { isCoach: true });
    const lefty = await signIn(`${randomUUID()}@example.com`, 'Lefty', { hand: 'L', coachId: coach.user.id });
    expect(lefty.user.hand).toBe('L');
    expect((await call('GET', 'me', { token: coach.token })).body.hand).toBe('auto');
    const players = await call('GET', 'players', { token: coach.token });
    expect(players.body.find((p: any) => p.id === lefty.user.id).hand).toBe('L');
    expect((await call('PATCH', 'me', { token: lefty.token, body: { hand: 'sideways' } })).body.hand).toBe('auto');
  });

  it('rejects malformed sessions', async () => {
    const p = await signIn('shape@example.com', 'Shape');
    const id = randomUUID();
    expect((await call('PUT', 'sessions/abc', { token: p.token, body: {} })).status).toBe(400);
    expect((await call('PUT', `sessions/${id}`, { token: p.token, body: { id: 'x' } })).status).toBe(400);
    expect((await call('PUT', `sessions/${id}`, { token: p.token, body: { ...session(id), summary: {} } })).status).toBe(400);
  });
});

describe('admin', () => {
  it('lets an admin create profiles, record sessions for them and see everything; nobody else can', async () => {
    const admin = await signIn('boss@example.com', 'Boss');
    expect(admin.user.isAdmin).toBe(true);
    const other = await signIn('nosy@example.com', 'Nosy', { isCoach: true });
    expect(other.user.isAdmin).toBe(false);

    // only the admin can create a profile
    expect((await call('POST', 'admin/users', { token: other.token, body: { email: 'kid@example.com', name: 'Kid' } })).status).toBe(403);
    expect((await call('POST', 'admin/users', { token: admin.token, body: { email: 'nope', name: 'Kid' } })).status).toBe(400);
    const made = await call('POST', 'admin/users', { token: admin.token, body: { email: 'Kid@Example.com', name: 'Kid' } });
    expect(made.status).toBe(200);
    expect((await call('POST', 'admin/users', { token: admin.token, body: { email: 'kid@example.com', name: 'Kid' } })).status).toBe(409);

    // the admin records a session for that player; a coach who is not theirs cannot
    const id = randomUUID();
    expect((await call('PUT', `sessions/${id}`, { token: other.token, body: { ...session(id), playerId: made.body.id } })).status).toBe(404);
    expect((await call('PUT', `sessions/${id}`, { token: admin.token, body: { ...session(id), playerId: made.body.id } })).status).toBe(200);
    expect((await call('GET', `sessions/${id}`, { token: other.token })).status).toBe(404);
    expect((await call('GET', 'players', { token: admin.token })).body.some((p: any) => p.id === made.body.id && p.sessions === 1)).toBe(true);
    expect((await call('GET', `sessions?player=${made.body.id}`, { token: admin.token })).body).toHaveLength(1);

    // the player signs in later with the same email and finds the profile and the session waiting
    const req = await call('POST', 'auth/request', { body: { email: 'kid@example.com' } });
    const ver = await call('POST', 'auth/verify', { body: { email: 'kid@example.com', code: req.body.devCode } });
    expect(ver.body.user.name).toBe('Kid');
    expect(ver.body.user.id).toBe(made.body.id);
    const mine = await call('GET', 'sessions', { token: ver.body.token });
    expect(mine.body.map((x: any) => x.id)).toEqual([id]);
  });
});
