import { DatabaseSync } from 'node:sqlite';

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS purchases (
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      state TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS purchase_events (
      sequence INTEGER PRIMARY KEY,
      purchase_id TEXT NOT NULL REFERENCES purchases(id),
      event TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS events_by_purchase ON purchase_events(purchase_id, sequence);
  `);

  const insert = db.prepare('INSERT INTO purchases VALUES (?, 0, ?)');
  const update = db.prepare('UPDATE purchases SET state = ?, revision = revision + 1 WHERE id = ? AND revision = ?');
  const append = db.prepare('INSERT INTO purchase_events (purchase_id, event) VALUES (?, ?)');
  const get = db.prepare('SELECT revision, state FROM purchases WHERE id = ?');
  const timeline = db.prepare('SELECT sequence, event FROM purchase_events WHERE purchase_id = ? ORDER BY sequence');

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    create(id, state, event) {
      transaction(() => {
        insert.run(id, JSON.stringify(state));
        append.run(id, JSON.stringify(event));
      });
    },
    load(id) {
      const row = get.get(id);
      if (!row) throw new Error('Unknown purchase ID.');
      return { id, revision: row.revision, state: JSON.parse(row.state) };
    },
    save(record, next, event) {
      return transaction(() => {
        const updated = update.run(JSON.stringify(next), record.id, record.revision);
        if (!updated.changes) return false;
        append.run(record.id, JSON.stringify(event));
        return true;
      });
    },
    timeline(id) {
      return timeline.all(id).map(row => ({ sequence: row.sequence, ...JSON.parse(row.event) }));
    },
    close() { db.close(); },
  };
}
