// api-store.js — standalone SQLite L2 store for api.js (OpenAI-compatible mode).
//
// Stores solved duck.ai challenge tokens and fe-metadata in a DEDICATED file
// (DATA_DIR/duck-api.db), completely separate from the Telegram bot's duck.db
// so running both services against the same DATA_DIR never collides.
//
// Contract matches duckai.js store:
//   get(key)       -> string | null
//   set(key, val)  -> writes string, or deletes row when val == null
//   close()        -> closes the SQLite handle

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

async function openSqlite(file) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const d = new DatabaseSync(file);
    d.exec('PRAGMA journal_mode = WAL;');
    d.exec('PRAGMA busy_timeout = 5000;');
    return {
      exec: (q) => d.exec(q),
      get: (q, p) => d.prepare(q).get(...(p || [])),
      run: (q, p) => d.prepare(q).run(...(p || [])),
      close: () => { try { d.close(); } catch (e) {} },
    };
  } catch (e) {
    let BS;
    try { BS = (await import('better-sqlite3')).default; } catch (e2) { BS = null; }
    if (!BS) {
      throw new Error(
        'api-store needs SQLite (Node >= 22.5 node:sqlite or better-sqlite3). Original error: ' + e.message
      );
    }
    const d = new BS(file);
    d.pragma('journal_mode = WAL');
    d.pragma('busy_timeout = 5000');
    return {
      exec: (q) => d.exec(q),
      get: (q, p) => d.prepare(q).get(...(p || [])),
      run: (q, p) => d.prepare(q).run(...(p || [])),
      close: () => { try { d.close(); } catch (e2) {} },
    };
  }
}

export async function openApiStore(dataDir) {
  const dir = path.resolve(dataDir || process.env.DATA_DIR || path.join(here, '..', 'data'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'duck-api.db');
  const db = await openSqlite(file);
  db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);');

  return {
    file,
    async get(key) {
      const row = db.get('SELECT value FROM kv WHERE key = ?', [String(key)]);
      return row ? row.value : null;
    },
    async set(key, value) {
      const k = String(key);
      if (value == null) {
        db.run('DELETE FROM kv WHERE key = ?', [k]);
      } else {
        db.run('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)', [k, String(value)]);
      }
    },
    close() {
      db.close();
    },
  };
}
