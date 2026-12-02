import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openStore(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS records (
      kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, usage TEXT NOT NULL, bytes BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, token TEXT NOT NULL, available_at INTEGER NOT NULL
    ) STRICT;
  `);
  const get = (kind, id) => {
    const row = db.prepare('SELECT value FROM records WHERE kind = ? AND id = ?').get(kind, id);
    return row ? JSON.parse(row.value) : null;
  };
  const put = (kind, id, value) => {
    db.prepare(`INSERT INTO records VALUES (?, ?, ?)
      ON CONFLICT(kind,id) DO UPDATE SET value = excluded.value`).run(kind, id, JSON.stringify(value));
  };
  const list = (kind) => db.prepare('SELECT value FROM records WHERE kind = ? ORDER BY id')
    .all(kind).map((row) => JSON.parse(row.value));

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    get, put, list, transaction,
    addAsset(id, label, usage, bytes) {
      db.prepare('INSERT OR IGNORE INTO assets VALUES (?, ?, ?, ?)').run(id, label, usage, bytes);
    },
    getAsset(id) {
      return db.prepare('SELECT * FROM assets WHERE id = ?').get(id);
    },
    listAssets() {
      return db.prepare("SELECT id, label, usage FROM assets WHERE usage <> 'cover' ORDER BY label, id").all();
    },
    claimRun(id, token, now, availableAt) {
      return db.prepare(`INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE
        SET token=excluded.token, available_at=excluded.available_at
        WHERE runs.available_at <= ?`).run(id, token, availableAt, now).changes === 1;
    },
    releaseRun(id, token) {
      db.prepare('DELETE FROM runs WHERE id = ? AND token = ?').run(id, token);
    },
    deferRun(id, token, availableAt) {
      db.prepare('UPDATE runs SET available_at = ? WHERE id = ? AND token = ?').run(availableAt, id, token);
    },
    close() { db.close(); }
  };
}
