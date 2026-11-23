'use strict';
// THE MISS LEDGER (2026-11-23).
//
// Every finding in a Codex validation report is stored as one typed "miss": a defect Claude
// handed over as ready and Codex then found. The ready gate in the project repo
// (scripts/ready-gate.js) prints the recurring types at the moment Claude claims ready and
// refuses a handback that does not attack each one.
//
// Storage is the existing docs table, no schema change:
//   kind 'miss', who 'codex', outcome = severity (high | material | nit),
//   title = the miss type, body = the finding verbatim, reason = the scope (the area changed),
//   path = 'miss:<report path relative to the project root>#<finding number>'.
// The row hash is the path alone (store.js docSha), so ingesting the same report again stores
// nothing new. Misses are NOT in recall's search kinds: they are read through `misses` only.
//
// Tagging is a fixed keyword table (miss-types.json). No model is asked: the owner's rule is no
// paid or AI runs for mechanical work, and a keyword table is something he can read and correct.
// `decide` is owner-only by design and is never used for this.

const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, noConfigMessage } = require('./config');
const { openStore } = require('./store');

const TYPES_FILE = path.join(__dirname, 'miss-types.json');
const SEVERITIES = { high: 'high', critical: 'high', p0: 'high', p1: 'high', material: 'material', medium: 'material', p2: 'material', nit: 'nit', low: 'nit', p3: 'nit' };

function loadTypes(file = TYPES_FILE) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return raw.types.map((t) => ({ type: t.type, patterns: t.patterns.map((p) => new RegExp(p, 'i')) }));
}

// A pattern hit in the finding's bold title counts 2, in the rest 1 (the title is Codex's own
// one-line statement of the defect; the body is mostly evidence). Highest score wins, a tie goes
// to the type listed first, no hit at all is 'other'.
function tagFinding(text, types = loadTypes()) {
  const s = String(text);
  const m = s.match(/^\*\*(.+?)\*\*/);
  const title = m ? m[1] : '';
  const body = m ? s.slice(m[0].length) : s;
  let best = 'other', bestScore = 0;
  for (const t of types) {
    const score = t.patterns.reduce((n, re) => n + (re.test(title) ? 2 : 0) + (re.test(body) ? 1 : 0), 0);
    if (score > bestScore) { best = t.type; bestScore = score; }
  }
  return best;
}

// The findings of one report: the numbered items under "## Findings", up to the next "## "
// heading. An item runs until the next numbered item; its wrapped lines belong to it.
// Items may be numbered ("1." / "1)") or bulleted ("-" / "*"); a bullet is numbered by position.
// A non-empty section that holds neither ("None" aside) is NOT dropped: each paragraph becomes one
// finding and `unlisted` is set so the caller says so. Codex pass 1 on this ledger (2026-11-23)
// found a bulleted report that ingested as zero findings, silently.
function parseReport(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((l) => /^##\s+findings\s*$/i.test(l.trim()));
  // An incomplete report is an error, never "zero findings": only an explicit "None" means none
  // (Codex pass 2, 2026-11-23). ingestReport() turns these into a failed ingest.
  if (start < 0) { const e = new Error('the report has no "## Findings" section'); e.code = 'NO_FINDINGS_SECTION'; throw e; }
  const items = [];
  const body = [];
  let cur = null;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^##\s/.test(l)) break;
    body.push(l);
    const m = l.match(/^\s{0,3}(?:(\d+)[.)]|[-*])\s+(.*)$/);
    if (m) { cur = { n: m[1] ? Number(m[1]) : items.length + 1, text: m[2] }; items.push(cur); continue; }
    // A findings TABLE whose first cell is a severity: each row is one finding.
    const row = l.match(/^\s*\|\s*\**(high|critical|material|medium|nit|low|p[0-3])\**\s*\|(.*)$/i);
    if (row) { cur = null; items.push({ n: items.length + 1, text: `**${row[1]}:** ${row[2].replace(/\s*\|\s*$/, '').split('|').map((c) => c.trim()).join(' ; ')}` }); continue; }
    if (cur && l.trim()) cur.text += ' ' + l.trim();
  }
  let unlisted = false;
  if (!items.length) {
    const prose = body.join('\n').trim();
    if (!prose) { const e = new Error('the "## Findings" section is empty; a report with no findings says "None"'); e.code = 'EMPTY_FINDINGS'; throw e; }
    if (!/^\**none\b/i.test(prose)) {
      unlisted = true;
      prose.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)
        .forEach((p, i) => items.push({ n: i + 1, text: p }));
    }
  }
  // Duplicate numbers (a numbered list restarted mid-section) would share one row; renumber by position.
  if (new Set(items.map((it) => it.n)).size !== items.length) items.forEach((it, i) => { it.n = i + 1; });
  return items.map((it) => {
    const sev = it.text.match(/^\*\*\s*(high|critical|material|medium|nit|low|p[0-3])\b/i);
    return { n: it.n, severity: sev ? SEVERITIES[sev[1].toLowerCase()] : 'material', text: it.text.trim(), unlisted };
  });
}

function relPath(file, root) {
  const abs = path.resolve(file);
  const rel = path.relative(root, abs);
  return (rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : abs).replace(/\\/g, '/');
}

function ingestReport(store, cfg, { file, scope, types = loadTypes() }) {
  if (!scope || !String(scope).trim()) throw new Error('a miss needs a scope (the area the report was about): --scope "<area>"');
  const text = fs.readFileSync(file, 'utf8');
  const findings = parseReport(text);
  const rel = relPath(file, cfg.root);
  const ts = fs.statSync(file).mtime.toISOString();
  // A finding is found again by (project, path), never by hash alone: one store can hold several
  // projects, and rows stored before the project joined the hash (2026-11-23) must still match.
  // Case-insensitive on Windows, where two spellings open the same report (Codex pass 2).
  const existing = store.db.prepare(process.platform === 'win32'
    ? `SELECT id, title FROM docs WHERE kind = 'miss' AND project = ? AND lower(path) = lower(?) LIMIT 1`
    : `SELECT id, title FROM docs WHERE kind = 'miss' AND project = ? AND path = ? LIMIT 1`);
  const out = [];
  for (const f of findings) {
    const type = tagFinding(f.text, types);
    const p = `miss:${rel}#${f.n}`;
    const old = existing.get(cfg.project, p);
    if (old) {
      // Ingesting again after the keyword table grew re-tags the stored finding, so an 'other'
      // does not stay 'other' forever. Only the type changes; the finding text never does.
      const retagged = old.title !== type;
      if (retagged) store.db.prepare('UPDATE docs SET title = ? WHERE id = ?').run(type, old.id);
      out.push({ ...f, type, id: old.id, inserted: false, retagged });
      continue;
    }
    const r = store.insertDoc({
      project: cfg.project, kind: 'miss', who: 'codex', outcome: f.severity, title: type, body: f.text,
      reason: String(scope).trim(), path: p, ts, origin: 'codex-report',
    });
    out.push({ ...f, type, id: r.id, inserted: r.inserted, retagged: false });
  }
  return { file: rel, findings: out, unlisted: findings.some((f) => f.unlisted) };
}

// The recurring types, most frequent first, with the newest example of each.
function listMisses(db, { project, scope, top = 8, since } = {}) {
  const where = [`kind = 'miss'`, `status = 'active'`];
  const params = [];
  // One store file can hold more than one project (a registry); a miss belongs to its own.
  if (project) { where.push('project = ?'); params.push(project); }
  if (scope) { where.push('lower(reason) = lower(?)'); params.push(String(scope).trim()); }
  if (since) { where.push('ts >= ?'); params.push(String(since)); }
  const w = where.join(' AND ');
  const rows = db.prepare(`SELECT title AS type, COUNT(*) AS count, MAX(ts) AS newest FROM docs WHERE ${w}
    GROUP BY title ORDER BY count DESC, newest DESC, title LIMIT ?`).all(...params, Number(top) || 8);
  const example = db.prepare(`SELECT id, ts, body, reason, path, outcome FROM docs WHERE ${w} AND title = ? ORDER BY ts DESC, id DESC LIMIT 1`);
  return rows.map((r) => ({ type: r.type, count: r.count, newest: example.get(...params, r.type) }));
}

function formatList(list, { scope } = {}) {
  if (!list.length) return `no misses recorded${scope ? ` for scope "${scope}"` : ''}\n`;
  const head = `Recurring miss types${scope ? ` for "${scope}"` : ' (all scopes)'}: what Codex found after a "ready" handback`;
  const lines = [head];
  for (const m of list) {
    const ex = String(m.newest.body).replace(/\s+/g, ' ').slice(0, 160);
    lines.push(`  ${m.type} (${m.count}), newest ${m.newest.ts.slice(0, 10)} #${m.newest.id}: ${ex}`);
  }
  return lines.join('\n') + '\n';
}

// The brief's one line. Empty when nothing is recorded, so a store with no misses looks as before.
function briefLine(db, project, top = 3) {
  let list = [];
  try { list = listMisses(db, { project, top }); } catch { return null; }
  if (!list.length) return null;
  return `Your top miss types (Codex findings after "ready"): ${list.map((m) => `${m.type} (${m.count})`).join(', ')}. The ready gate makes each one an attack before Codex.`;
}

function command(args) {
  const cfg = loadConfig();
  if (!cfg) { process.stdout.write(noConfigMessage() + '\n'); return 0; }
  const f = args.flags;
  if (args.cmd === 'miss') {
    const [sub, file] = args.positional;
    if (sub !== 'ingest' || !file) { process.stderr.write('usage: total_recall miss ingest <codex-report.md> --scope "<area>"\n'); return 1; }
    if (typeof f.scope !== 'string' || !f.scope.trim()) { process.stderr.write('total_recall miss ingest: --scope "<area>" is required\n'); return 1; }
    if (!fs.existsSync(file)) { process.stderr.write(`total_recall miss ingest: report not found: ${file}\n`); return 1; }
    const store = openStore(cfg.store);
    try {
      const r = ingestReport(store, cfg, { file, scope: f.scope });
      if (f.json) { process.stdout.write(JSON.stringify(r) + '\n'); return 0; }
      const fresh = r.findings.filter((x) => x.inserted).length;
      process.stdout.write(`miss ingest ${r.file}: ${r.findings.length} finding(s), ${fresh} new, ${r.findings.length - fresh} already stored (${r.findings.filter((x) => x.retagged).length} re-tagged), scope "${f.scope.trim()}"\n`);
      for (const x of r.findings) process.stdout.write(`  ${x.inserted ? 'stored' : 'already'} #${x.id} [${x.type}] ${x.severity}: ${x.text.replace(/\s+/g, ' ').slice(0, 120)}\n`);
      if (r.unlisted) process.stdout.write('the Findings section had no list items; each paragraph was stored as one finding. Check them above.\n');
      const other = r.findings.filter((x) => x.type === 'other');
      if (other.length) process.stdout.write(`${other.length} finding(s) matched no miss type; add keywords to lib/miss-types.json so the table grows\n`);
      return 0;
    } finally { store.close(); }
  }
  // misses
  const store = openStore(cfg.store, { readOnly: true });
  try {
    const scope = typeof f.scope === 'string' ? f.scope : undefined;
    const list = listMisses(store.db, { project: cfg.project, scope, top: f.top, since: typeof f.since === 'string' ? f.since : undefined });
    process.stdout.write(f.json ? JSON.stringify({ scope: scope || null, misses: list }) + '\n' : formatList(list, { scope }));
    return 0;
  } finally { store.close(); }
}

module.exports = { loadTypes, tagFinding, parseReport, ingestReport, listMisses, formatList, briefLine, command, TYPES_FILE };
