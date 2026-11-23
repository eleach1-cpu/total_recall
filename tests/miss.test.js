'use strict';
// The miss ledger (2026-11-23): Codex findings stored as typed misses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore } = require('../lib/store');
const miss = require('../lib/miss');
const { buildBrief } = require('../lib/brief');

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-miss-'));
  return { dir, store: openStore(path.join(dir, 'p.sqlite')) };
}

const REPORT = `# Codex Independent Validation
## Verdict
FAIL, two defects.
## Findings

1. **High — \`--dry-run\` can delete or rewrite issues.** In an isolated database, \`--append-remands --dry-run\`
deleted the ledgered rows.

2. **The parser drops explicitly listed remands.** \`A26018037\` lists eight remanded issues and returns zero.

3. **Something nobody has a word for yet.** It just happened.
## Verification performed
1. Ran things.
`;

test('parseReport reads only the numbered findings, joins wrapped lines, and reads the severity', () => {
  const f = miss.parseReport(REPORT);
  assert.equal(f.length, 3, 'the numbered item under Verification performed is not a finding');
  assert.equal(f[0].severity, 'high');
  assert.equal(f[1].severity, 'material', 'no severity word means material');
  assert.match(f[0].text, /deleted the ledgered rows\.$/, 'a wrapped line belongs to its item');
  assert.deepEqual(miss.parseReport('# x\n## Findings\nNone\n## Limitations\nNone\n'), []);
  // An incomplete report is an error, never zero findings (Codex pass 2).
  assert.throws(() => miss.parseReport('no findings heading at all\n1. not a finding'), /no "## Findings" section/);
  assert.throws(() => miss.parseReport('# x\n## Findings\n\n## Limitations\nNone\n'), /section is empty/);
  assert.deepEqual(miss.parseReport('## Findings\n**None.** Nothing material.\n'), []);
});

test('bulleted, severity-table and paragraph-only Findings are never dropped (Codex pass 1)', () => {
  const bullets = miss.parseReport('## Findings\n\n- **P2 - Paths can bypass OCR.** In a file.\n- **P1 - Another.** Text.\n## Verification performed\n- not a finding\n');
  assert.deepEqual(bullets.map((f) => [f.n, f.severity]), [[1, 'material'], [2, 'high']]);
  const table = miss.parseReport('## Findings\n| Severity | Entries | Defect |\n|---|---|---|\n| P1 | **7521** | Wrong condition. |\n| P3 | 8620 | Cap. |\n## Limitations\nNone\n');
  assert.deepEqual(table.map((f) => f.severity), ['high', 'nit']);
  assert.match(table[0].text, /7521.*Wrong condition/);
  const prose = miss.parseReport('## Findings\n**P2 - Label truncation keeps the defect.** Details.\n\nA second paragraph.\n## Limitations\nNone\n');
  assert.equal(prose.length, 2);
  assert.ok(prose.every((f) => f.unlisted), 'paragraph fallback must say so');
  const renum = miss.parseReport('## Findings\n1. a\n2. b\n1. c\n');
  assert.deepEqual(renum.map((f) => f.n), [1, 2, 3], 'a restarted list would have shared a row');
});

test('the same report path in two projects stores both; a pre-project-hash row is still found (Codex pass 1)', () => {
  const { dir, store } = fresh();
  const file = path.join(dir, 'report.md');
  fs.writeFileSync(file, REPORT);
  const a = miss.ingestReport(store, { project: 'a', root: dir }, { file, scope: 's' });
  const b = miss.ingestReport(store, { project: 'b', root: dir }, { file, scope: 's' });
  assert.equal(a.findings.filter((x) => x.inserted).length, 3);
  assert.equal(b.findings.filter((x) => x.inserted).length, 3, 'the second project lost its findings');
  // A row written before the project joined the hash carries a different sha; it must match by path.
  store.insertDoc({ project: 'c', kind: 'miss', who: 'codex', outcome: 'high', title: 'other', body: 'old', reason: 's', path: 'miss:report.md#1', ts: '2026-11-23T00:00:00.000Z', sha: 'legacy-sha-1' });
  const c = miss.ingestReport(store, { project: 'c', root: dir }, { file, scope: 's' });
  assert.deepEqual(c.findings.map((x) => x.inserted), [false, true, true]);
  assert.equal(c.findings[0].retagged, true);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM docs WHERE kind = 'miss' AND project = 'c'`).get().n, 3);
  store.close();
});

test('on Windows, a second spelling of the same report path is not a second report (Codex pass 2)', { skip: process.platform !== 'win32' }, () => {
  const { dir, store } = fresh();
  fs.writeFileSync(path.join(dir, 'Report.md'), REPORT);
  const cfg = { project: 'p', root: dir };
  miss.ingestReport(store, cfg, { file: path.join(dir, 'Report.md'), scope: 's' });
  const again = miss.ingestReport(store, cfg, { file: path.join(dir, 'REPORT.MD'), scope: 's' });
  assert.equal(again.findings.filter((x) => x.inserted).length, 0);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM docs WHERE kind = 'miss'`).get().n, 3);
  store.close();
});

test('tagFinding uses the table, weights the bold title, and falls back to other', () => {
  const f = miss.parseReport(REPORT);
  assert.equal(miss.tagFinding(f[0].text), 'dry-run-writes');
  assert.equal(miss.tagFinding(f[1].text), 'rare-input-shape');
  assert.equal(miss.tagFinding(f[2].text), 'other');
  // A preview that double-counts is an input-shape defect, not a write.
  assert.equal(miss.tagFinding('**The preview double-counts tinnitus in `A24026767`.** Existing sequence 1 already carries it.'), 'rare-input-shape');
});

test('ingest stores each finding once; a second ingest of the same report stores nothing', () => {
  const { dir, store } = fresh();
  const file = path.join(dir, 'report.md');
  fs.writeFileSync(file, REPORT);
  const cfg = { project: 'p', root: dir };
  const a = miss.ingestReport(store, cfg, { file, scope: 'bva-issues parser' });
  assert.equal(a.findings.filter((x) => x.inserted).length, 3);
  assert.equal(a.file, 'report.md', 'the path is relative to the project root');
  const b = miss.ingestReport(store, cfg, { file, scope: 'bva-issues parser' });
  assert.equal(b.findings.filter((x) => x.inserted).length, 0, 're-ingest doubled the ledger');
  const row = store.db.prepare(`SELECT * FROM docs WHERE kind = 'miss' AND path = 'miss:report.md#1'`).get();
  assert.equal(row.who, 'codex');
  assert.equal(row.outcome, 'high');
  assert.equal(row.title, 'dry-run-writes');
  assert.equal(row.reason, 'bva-issues parser');
  assert.throws(() => miss.ingestReport(store, cfg, { file, scope: '  ' }), /needs a scope/);
  // The table grows: finding 3 was 'other'; re-ingesting re-tags it without storing a second row.
  const grown = [...miss.loadTypes(), { type: 'novel-thing', patterns: [/nobody has a word/i] }];
  const c = miss.ingestReport(store, cfg, { file, scope: 'bva-issues parser', types: grown });
  assert.deepEqual(c.findings.map((x) => [x.inserted, x.retagged]), [[false, false], [false, false], [false, true]]);
  assert.equal(store.db.prepare(`SELECT title FROM docs WHERE path = 'miss:report.md#3'`).get().title, 'novel-thing');
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM docs WHERE kind = 'miss'`).get().n, 3);
  store.close();
});

test('misses are kept out of ordinary search', () => {
  const { dir, store } = fresh();
  const file = path.join(dir, 'r.md');
  fs.writeFileSync(file, REPORT);
  miss.ingestReport(store, { project: 'p', root: dir }, { file, scope: 'x' });
  const hits = store.search('"remands"', { kinds: require('../lib/recall').KINDS || ['turn', 'statement', 'handoff', 'memory', 'compact_summary', 'map_section', 'changelog'], limit: 10 });
  assert.equal(hits.filter((h) => h.kind === 'miss').length, 0);
  store.close();
});

test('listMisses groups by type, filters by scope and since, and gives the newest example', () => {
  const { store } = fresh();
  const put = (n, type, scope, ts) => store.insertDoc({ project: 'p', kind: 'miss', who: 'codex', outcome: 'material', title: type, body: `finding ${n}`, reason: scope, path: `miss:r.md#${n}`, ts });
  put(1, 'rare-input-shape', 'parser', '2026-11-20T00:00:00.000Z');
  put(2, 'rare-input-shape', 'parser', '2026-11-22T00:00:00.000Z');
  put(3, 'dry-run-writes', 'parser', '2026-11-21T00:00:00.000Z');
  put(4, 'flag-combination', 'builder CLI', '2026-11-23T00:00:00.000Z');
  const all = miss.listMisses(store.db, {});
  assert.deepEqual(all.map((m) => [m.type, m.count]), [['rare-input-shape', 2], ['flag-combination', 1], ['dry-run-writes', 1]]);
  assert.equal(all[0].newest.body, 'finding 2');
  const scoped = miss.listMisses(store.db, { scope: 'PARSER' });
  assert.deepEqual(scoped.map((m) => m.type), ['rare-input-shape', 'dry-run-writes'], 'scope matches case-insensitively');
  assert.deepEqual(miss.listMisses(store.db, { since: '2026-11-22' }).map((m) => m.type), ['flag-combination', 'rare-input-shape']);
  assert.equal(miss.listMisses(store.db, { top: 1 }).length, 1);
  store.insertDoc({ project: 'other', kind: 'miss', who: 'codex', outcome: 'nit', title: 'lock-or-performance', body: 'not ours', reason: 'parser', path: 'miss:o.md#1', ts: '2026-11-23T00:00:00.000Z' });
  assert.ok(!miss.listMisses(store.db, { project: 'p' }).some((m) => m.type === 'lock-or-performance'), 'a miss from another project leaked in');
  store.close();
});

test('the brief carries one miss line only when misses exist', () => {
  const { store } = fresh();
  store.insertDoc({ project: 'p', kind: 'statement', ts: '2026-11-23T00:00:00.000Z', title: 'a rule', body: 'a rule', who: 'owner', outcome: 'standing', quote: 'q' });
  const before = buildBrief(store, { brief: {}, project: 'p' }, new Set());
  assert.ok(!before.some((l) => /top miss types/.test(l)));
  store.insertDoc({ project: 'p', kind: 'miss', who: 'codex', outcome: 'high', title: 'dry-run-writes', body: 'x', reason: 's', path: 'miss:r.md#1', ts: '2026-11-23T00:00:00.000Z' });
  const after = buildBrief(store, { brief: {}, project: 'p' }, new Set());
  assert.ok(after.some((l) => /top miss types.*dry-run-writes \(1\)/.test(l)));
  store.close();
});
