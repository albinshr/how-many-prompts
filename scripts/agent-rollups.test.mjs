import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const migration = fs.readFileSync(new URL('../server/migrations/0010_agent_rollups.sql', import.meta.url), 'utf8');

test('agent rollup migration backfills history and keeps inserts, updates, and deletes consistent', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE counts(project TEXT, day TEXT, agent TEXT, n INTEGER, PRIMARY KEY(project, day, agent));
      INSERT INTO counts VALUES ('github:1', '2025-01-01', 'codex', 3),
        ('github:1', '2026-12-01', 'codex', 4), ('github:2', '2026-12-01', 'gemini', 5);
    `);
    db.exec(migration);
    const consistent = () => {
      const actual = db.prepare('SELECT project,agent,n FROM project_agent_totals WHERE n != 0 ORDER BY project,agent').all();
      const expected = db.prepare('SELECT project,agent,SUM(n) n FROM counts GROUP BY project,agent HAVING SUM(n) != 0 ORDER BY project,agent').all();
      assert.deepEqual(actual, expected);
    };
    consistent();
    assert.equal(db.prepare("SELECT n FROM project_agent_totals WHERE project='github:1'").get().n, 7);
    db.exec("INSERT INTO counts VALUES ('github:1','2026-12-02','codex',2)");
    consistent();
    db.exec("INSERT INTO counts VALUES ('github:1','2026-12-02','codex',1) ON CONFLICT(project,day,agent) DO UPDATE SET n=n+excluded.n");
    consistent();
    db.exec("UPDATE counts SET project='github:3',agent='cursor' WHERE day='2025-01-01'");
    consistent();
    db.exec("DELETE FROM counts WHERE project='github:1'");
    consistent();
  } finally {
    db.close();
  }
});
