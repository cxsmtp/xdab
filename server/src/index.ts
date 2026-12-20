import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SavedSession, SessionListItem } from '@xdab/shared';

/**
 * XDab server: serves the built phone app and keeps every finished session so
 * the history outlives any one phone. One process, no dependencies.
 *
 * Storage is one JSON file per session behind the small `store` object below;
 * swapping it for a database later only means replacing those three functions.
 * There are no user accounts yet: anyone who can reach the server can read and
 * add sessions.
 */
const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const DATA_DIR = resolve(process.env.DATA_DIR ?? join(here, '../data'));
const CLIENT_DIR = resolve(process.env.CLIENT_DIR ?? join(here, '../../client/dist'));
const SESSIONS = join(DATA_DIR, 'sessions');
const MAX_BODY = 2 * 1024 * 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const store = {
  async put(s: SavedSession): Promise<void> {
    await mkdir(SESSIONS, { recursive: true });
    const file = join(SESSIONS, `${s.id}.json`);
    // Write then rename, so a crash can never leave a half-written session.
    await writeFile(`${file}.tmp`, JSON.stringify(s));
    await rename(`${file}.tmp`, file);
  },
  async get(id: string): Promise<SavedSession | null> {
    try {
      return JSON.parse(await readFile(join(SESSIONS, `${id}.json`), 'utf8')) as SavedSession;
    } catch {
      return null;
    }
  },
  async list(): Promise<SessionListItem[]> {
    let names: string[] = [];
    try {
      names = (await readdir(SESSIONS)).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const all = await Promise.all(names.map((n) => store.get(n.slice(0, -5))));
    return all
      .filter((s): s is SavedSession => s !== null)
      .map((s) => ({
        id: s.id, date: s.date, mode: s.setup.mode, format: s.setup.format,
        duration: s.summary.duration, strokes: s.summary.strokeTotal.us,
      }))
      .sort((a, b) => b.date.localeCompare(a.date));
  },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Minimal shape check; returns a reason when the body is not a session. */
function invalid(body: unknown, id: string): string | null {
  if (!isObject(body)) return 'body must be a JSON object';
  if (body.id !== id) return 'id in the body must match the URL';
  if (typeof body.date !== 'string' || Number.isNaN(Date.parse(body.date))) return 'date must be an ISO date string';
  const { setup, summary } = body;
  if (!isObject(setup) || !['practice', 'match'].includes(setup.mode as string) || !['singles', 'doubles'].includes(setup.format as string)) return 'setup is missing or invalid';
  if (!isObject(summary) || typeof summary.duration !== 'number' || !isObject(summary.strokeTotal) || typeof summary.strokeTotal.us !== 'number') return 'summary is missing or invalid';
  return null;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('body is not valid JSON'), { status: 400 });
  }
}

async function api(req: IncomingMessage, res: ServerResponse, path: string) {
  if (path === 'health' && req.method === 'GET') return json(res, 200, { ok: true });
  if (path === 'sessions' && req.method === 'GET') return json(res, 200, await store.list());

  const m = /^sessions\/([^/]+)$/.exec(path);
  if (m) {
    const id = m[1];
    if (!ID.test(id)) return json(res, 400, { error: 'invalid session id' });
    if (req.method === 'GET') {
      const s = await store.get(id);
      return s ? json(res, 200, s) : json(res, 404, { error: 'session not found' });
    }
    if (req.method === 'PUT') {
      const body = await readBody(req);
      const reason = invalid(body, id);
      if (reason) return json(res, 400, { error: reason });
      await store.put(body as SavedSession);
      return json(res, 200, { id });
    }
  }
  json(res, 404, { error: 'not found' });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
  '.task': 'application/octet-stream', '.png': 'image/png', '.ico': 'image/x-icon',
};

async function serveStatic(res: ServerResponse, path: string, method: string) {
  let file = normalize(join(CLIENT_DIR, path));
  if (file !== CLIENT_DIR && !file.startsWith(CLIENT_DIR + sep)) return json(res, 403, { error: 'forbidden' });
  const info = await stat(file).catch(() => null);
  if (!info || info.isDirectory()) file = join(CLIENT_DIR, 'index.html');
  const final = await stat(file).catch(() => null);
  if (!final) return json(res, 503, { error: 'the app has not been built yet: run npm run build' });
  const hashed = file.includes(`${sep}assets${sep}`);
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'content-length': final.size,
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}

const server = createServer((req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return json(res, 400, { error: 'bad path' });
  }
  const run = path.startsWith('/api/')
    ? api(req, res, path.slice(5))
    : req.method === 'GET' || req.method === 'HEAD'
      ? serveStatic(res, path, req.method)
      : Promise.resolve(json(res, 405, { error: 'method not allowed' }));
  run.catch((e: Error & { status?: number }) => {
    if (!e.status) console.error(e);
    if (!res.headersSent) json(res, e.status ?? 500, { error: e.status ? e.message : 'internal error' });
    else res.destroy();
  });
});

server.listen(PORT, () => console.log(`XDab server listening on http://localhost:${PORT} (data in ${DATA_DIR})`));
