'use strict';
// The lookups around one turn must read that conversation only. On 2026-12-20 they were reading every
// turn in the store (195,000 of them), which made each session start take ~36 seconds.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openStore } = require('../lib/store');

test('turn lookups use the (session_id, ts) index and keep their order on equal times', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-index-'));
  const seen = [];
  const prepare = DatabaseSync.prototype.prepare;
  const file = path.join(dir, 's.sqlite');
  const store = openStore(file);
  try {
    const times = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:02.000Z'];
    const ids = times.map((ts, i) => store.insertDoc({ project: 'p', kind: 'turn', session_id: 's1', ts, role: i % 2 ? 'assistant' : 'user', title: `t${i}`, body: `body ${i}` }).id);
    store.insertDoc({ project: 'p', kind: 'turn', session_id: 's2', ts: times[0], role: 'user', title: 'other', body: 'another conversation' });

    DatabaseSync.prototype.prepare = function (sql) { seen.push(sql); return prepare.call(this, sql); };
    const before = store.spokenTurnsBefore('s1', times[2], ids[2], 12).map((r) => r.id);
    const near = store.neighbours(ids[2]);
    DatabaseSync.prototype.prepare = prepare;

    assert.deepEqual(before, [ids[1], ids[0]]);
    assert.equal(near.prev.id, ids[1]);
    assert.equal(near.next.id, ids[3]);

    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const lookups = seen.filter((sql) => /ORDER BY ts/.test(sql));
      assert.equal(lookups.length, 3);
      for (const sql of lookups) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) || []).length).fill('1')).map((r) => r.detail).join('; ');
        assert.match(plan, /docs_session \(session_id=\? AND ts[<>]\?\)/, plan);
      }
    } finally { db.close(); }
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    store.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});
