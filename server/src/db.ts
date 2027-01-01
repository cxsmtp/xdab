import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * All persistent state lives in one SQLite file inside DATA_DIR (plus the
 * audio recordings as files next to it). SQLite ships with Node, needs no
 * separate service, and is ample for a club-sized app.
 */
export function openDb(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'xdab.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS users (
      id         TEXT PRIMARY KEY,
      email      TEXT NOT NULL UNIQUE,
      name       TEXT NOT NULL DEFAULT '',
      is_coach   INTEGER NOT NULL DEFAULT 0,
      coach_id   TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS users_coach ON users(coach_id);

    -- One pending sign-in code per email address.
    CREATE TABLE IF NOT EXISTS otps (
      email      TEXT PRIMARY KEY,
      code_hash  TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      sent_at    INTEGER NOT NULL,
      sent_count INTEGER NOT NULL DEFAULT 1,
      window_at  INTEGER NOT NULL
    );

    -- Sign-in tokens; only a hash is stored.
    CREATE TABLE IF NOT EXISTS tokens (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      date       TEXT NOT NULL,
      mode       TEXT NOT NULL,
      format     TEXT NOT NULL,
      duration   REAL NOT NULL,
      strokes    INTEGER NOT NULL,
      data       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id, date);

    CREATE TABLE IF NOT EXISTS notes (
      id         TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      author_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind       TEXT NOT NULL,
      role       TEXT NOT NULL,
      text       TEXT NOT NULL DEFAULT '',
      duration   REAL NOT NULL DEFAULT 0,
      mime       TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notes_session ON notes(session_id, created_at);

    -- What each phone said about sending a session's video to Google Drive: for finding out why one did not arrive.
    CREATE TABLE IF NOT EXISTS drive_log (
      n          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      at         TEXT NOT NULL,
      what       TEXT NOT NULL,
      msg        TEXT NOT NULL DEFAULT ''
    );
  `);
  // Added after the first release: the racket hand saved on a profile.
  const cols = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'hand')) db.exec("ALTER TABLE users ADD COLUMN hand TEXT NOT NULL DEFAULT 'auto'");
  // An academy: a head coach, the coaches under them (head_id), and managers who see what the head coach sees.
  if (!cols.some((c) => c.name === 'head_id')) db.exec('ALTER TABLE users ADD COLUMN head_id TEXT');
  // An invitation into an academy that the person has not accepted yet: it opens nothing until they do.
  if (!cols.some((c) => c.name === 'invite_head')) db.exec("ALTER TABLE users ADD COLUMN invite_head TEXT");
  if (!cols.some((c) => c.name === 'invite_role')) db.exec("ALTER TABLE users ADD COLUMN invite_role TEXT");
  if (!cols.some((c) => c.name === 'is_manager')) db.exec('ALTER TABLE users ADD COLUMN is_manager INTEGER NOT NULL DEFAULT 0');
  // The name the inviter typed: shown to them until the person accepts, so an invitation never reveals who has an account.
  if (!cols.some((c) => c.name === 'invite_name')) db.exec('ALTER TABLE users ADD COLUMN invite_name TEXT');
  // Set when the head coach hands a player to one of the academy's coaches, so the player returns if that coach leaves.
  if (!cols.some((c) => c.name === 'assigned_by')) db.exec('ALTER TABLE users ADD COLUMN assigned_by TEXT');
  return db;
}
