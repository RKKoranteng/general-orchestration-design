const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tuning-'));
process.env.SHADOW_HOME = home; // before anything loads runs.js
const { scrubSql, scrubPlan, assertClean } = require('../lib/scrub');
const { check } = require('../lib/guardrails');
const { judge } = require('../lib/gate');
const { addInclude, writeFix, writeRollback } = require('../lib/delivery');
const { advance } = require('../deliver');
const { run, tune } = require('../tune');

const capture = {
  engine: 'postgres', version: 160000, fingerprint: '1',
  query: { fingerprint: '1', text: 'SELECT * FROM t WHERE a = $1', calls: 10, totalMs: 100, meanMs: 10 }, workload: [],
  plan: { shape: 'slow', full: { Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 't', Schema: 'public', Filter: "(a = 'Ann Lee')" } } },
  settings: [], columnStatistics: [], tables: [{ schema: 'public', name: 't', kind: 'r' }, { schema: 'public', name: 'v', kind: 'v' }],
  columns: ['a', 'b', 'Odd Name'].map(name => ({ schema: 'public', table: 't', name })),
  indexes: [{ schema: 'public', table: 't', name: 'old', method: 'btree', valid: true, predicate: false, columns: ['b', 'a'], include: [], definition: 'CREATE INDEX old ON public.t (b, a)' }],
};
const idea = (o = {}) => ({ schema: 'public', table: 't', method: 'btree', columns: [{ name: 'a', descending: false }], include: [], not_null: [], reason: 'r', ...o });
const cols = (...names) => names.map(name => ({ name, descending: false }));

test('scrubber removes every kind of literal and keeps names', () => {
  assert.equal(scrubSql(`SELECT "Col 1", x1 FROM t WHERE a = 'O''Brien' AND b = E'it\\'s' AND c = $$x$$ AND d > 12.5 AND e = $2 -- Ann`), `SELECT "Col 1", x1 FROM t WHERE a = '?' AND b = '?' AND c = '?' AND d > ? AND e = $2`);
  assert.equal(scrubSql('SELECT 1 /* Ann Lee */'), 'SELECT ?');
  assert(!JSON.stringify(scrubPlan({ ...capture.plan.full.Plan, Output: ["'Ann'"] })).includes('Ann'));
  assert.throws(() => assertClean({ a: ["x = 'left'"] }), /Nothing was sent/);
});

test('guardrails write the SQL themselves and refuse anything unknown', () => {
  const { fix } = check(idea({ columns: [{ name: 'Odd Name', descending: true }], include: ['b'], not_null: ['a'] }), capture);
  assert.equal(fix.deploy, 'CREATE INDEX CONCURRENTLY idx_t_odd_name ON public.t USING btree ("Odd Name" DESC) INCLUDE (b) WHERE a IS NOT NULL');
  assert.equal(fix.rollback, 'DROP INDEX CONCURRENTLY public.idx_t_odd_name');
  for (const [bad, why] of [
    [idea({ table: 't; DROP TABLE t' }), /isn't an ordinary table/], [idea({ table: 'v' }), /isn't an ordinary table/], [idea({ columns: cols('a); DROP TABLE t; --') }), /no column/],
    [idea({ method: 'hash; x' }), /isn't allowed/], [idea({ columns: [] }), /no columns/], [idea({ columns: cols('a', 'a') }), /twice/], [idea({ columns: cols('b') }), /already covers/], [{}, /incomplete/], [null, /incomplete/],
  ]) { const r = check(bad, capture); assert.equal(r.ok, false); assert.match(r.reason, why); }
  assert.match(check(idea({ columns: cols('a', 'b') }), capture, { maxColumns: 1 }).reason, /more than 1/);
  assert.match(check(idea(), capture, { tried: [check(idea(), capture).fix.key] }).reason, /already tried/);
});

const rules = { min_target_improvement_pct: 20, max_query_regression_pct: 10, max_total_workload_regression_pct: 0, max_write_slowdown_pct: 5, noise_floor_ms: 0.05, min_workload_coverage_pct: 80 };
const q = (fingerprint, ms, o = {}) => ({ fingerprint, ms, calls: 10, write: false, ...o });
test('regression gate passes only when every rule is met', () => {
  const run = (before, after, coverage = 100) => judge({ before, after, target: '1', coverage, rules });
  assert.equal(run([q('1', 100), q('2', 1)], [q('1', 5), q('2', 1.04)]).pass, true);
  assert.match(run([q('1', 100)], [q('1', 90)]).reasons[0], /improved by 10.0%/);
  assert.match(run([q('1', 100), q('2', 10)], [q('1', 5), q('2', 12)]).reasons[0], /Query 2 got 20.0% slower/);
  assert.match(run([q('1', 100), q('2', 10, { write: true })], [q('1', 5), q('2', 10.8, { write: true })]).reasons[0], /Writes got 8.0% slower/);
  assert.match(run([q('1', 100), q('2', 100, { calls: 1000 })], [q('1', 5), q('2', 105, { calls: 1000 })]).reasons.join(), /whole workload/);
  assert.match(run([q('1', 100)], [q('1', 5)], 50).reasons[0], /Only 50%/);
  assert.equal(run([q('1', 100), q('2', 1)], [q('1', 5)]).pass, false);
  assert.equal(run([q('1', 100), q('2', 10, { noise: 1 })], [q('1', 5), q('2', 11.2, { noise: 1 })]).pass, true);
  assert.match(run([q('1', 100), q('2', 10, { noise: 8 })], [q('1', 5), q('2', 12, { noise: 8 })]).reasons[0], /varied too much/);
});

test('fix package goes after the last index, and rollback is a new change', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-'));
  try {
    const yml = 'databaseChangeLog:\n  - include:\n      file: tables/t.sql\n      relativeToChangelogFile: true\n  - include:\n      file: indexes/a.sql\n      relativeToChangelogFile: true\n\n  # views\n  - include:\n      file: views/v.sql\n      relativeToChangelogFile: true\n';
    fs.writeFileSync(path.join(dir, 'changelog.yaml'), yml);
    const { fix } = check(idea(), capture);
    writeFix(dir, fix);
    assert.deepEqual([...fs.readFileSync(path.join(dir, 'changelog.yaml'), 'utf8').matchAll(/file: (\S+)/g)].map(m => m[1]), ['tables/t.sql', 'indexes/a.sql', 'indexes/idx_t_a.sql', 'views/v.sql']);
    const first = fs.readFileSync(path.join(dir, 'indexes/idx_t_a.sql'), 'utf8');
    assert.throws(() => writeFix(dir, fix), /already exists/);
    writeRollback(dir, fix);
    const second = fs.readFileSync(path.join(dir, 'indexes/idx_t_a.sql'), 'utf8');
    assert.match(second.slice(first.length), /^\n--changeset /);
    assert(second.startsWith(first) && second.includes('DROP INDEX CONCURRENTLY IF EXISTS public.idx_t_a;'));
    assert(!fs.existsSync(path.join(dir, 'unit-test/indexes/idx_t_a_test.sql')));
    assert.throws(() => addInclude('databaseChangeLog:\n', 'indexes/x.sql'), /where indexes go/);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('delivery deploys once approved, then keeps or rolls back', () => {
  const at = m => new Date(Date.UTC(2026, 0, 1) + m * 60000), delivery = { check_after_min: 60, check_min_executions: 50 };
  const go = (d, seen) => advance(d, { rules, delivery, now: at(0), rows: [], ...seen });
  const base = { fingerprint: '1', status: 'review', before: { meanMs: 10, workload: { 1: 10, 2: 1 } } };
  assert.equal(go(base, { prState: 'open' }).next.status, 'review');
  assert.equal(go(base, { prState: 'closed' }).next.status, 'rejected');
  assert.equal(go(base, { prState: 'merged' }).next.status, 'merged');
  const row = (fingerprint, calls, totalMs) => ({ fingerprint, user: 'u', calls, totalMs });
  const deploying = { ...base, status: 'deploying' };
  assert.equal(go(deploying, { index: 'invalid' }).next.status, 'deploying');
  const checking = go(deploying, { index: 'valid', rows: [row('1', 100, 1000), row('2', 100, 100)] }).next;
  assert.equal(checking.status, 'checking');
  const later = (minutes, ...rows) => go(checking, { now: at(minutes), index: 'valid', rows });
  assert.equal(later(30, row('1', 200, 1100)).next.status, 'checking');
  assert.equal(later(61, row('1', 110, 1010)).next.status, 'checking');
  assert.equal(later(61, row('1', 200, 1100), row('2', 200, 200)).next.status, 'done');
  assert.equal(later(61, row('1', 200, 2000)).action, 'ROLLBACK');
  assert.equal(later(61, row('1', 200, 1100), row('2', 200, 300)).action, 'ROLLBACK');
  assert.equal(later(61, row('1', 5, 10)).next.status, 'deploying');
  assert.equal(go(checking, { index: 'missing' }).next.status, 'removed');
});

// The whole loop with a pretend engine: which copies are made, and what's always cleaned up.
function pretend({ strategy = 'thin_clone', shapes = ['slow'], ideas, afterMs = () => 1 }) {
  const seen = { copies: [], open: 0, asked: [], removed: 0 };
  const make = kind => async () => { seen.copies.push(kind); seen.open++; return { options: {}, close: async () => { seen.open--; } }; };
  let applied = null, plans = 0;
  return {
    seen,
    config: { server: 's', database: 'd', settings: { engine: 'postgres', clone: { strategy, fallback: 'full_restore', verify_plan_match: true }, regression_gate: { ...rules, replay_runs: 1 }, tuning: { max_rounds: 2 } } },
    world: {
      production: {}, thinClone: make('clone'), fullRestore: make('restore'),
      engine: { connect: async () => ({}), close: async () => {}, capture: async () => capture, apply: async () => ({}), plan: async () => ({ shape: shapes[Math.min(plans++, shapes.length - 1)] }) },
      tuning: {
        prepare: async () => ({ statements: [{ fingerprint: '1' }], skipped: [], coverage: 100 }),
        replay: async () => [q('1', applied ? afterMs(applied) : 10)],
        applyFix: async (db, fix) => { applied = fix; return { bytes: 1, buildMs: 1 }; }, removeFix: async () => { applied = null; seen.removed++; },
      },
      propose: async (context, { attempts }) => { applied = null; seen.asked.push(attempts.map(a => a.rejected[0])); return { candidates: ideas.shift() || [], model: 'm' }; },
    },
  };
}
const quiet = () => {};
const breach = { fingerprint: '1', breachAt: '2026-01-01T00:00:00Z' };

test('a rejected fix goes back to the AI with the reason, and the next one can pass', async () => {
  const p = pretend({ strategy: 'full_restore', ideas: [[idea({ columns: cols('nope') }), idea()], [idea({ columns: cols('a', 'b') })]], afterMs: f => (f.name === 'idx_t_a_b' ? 1 : 10) });
  const r = await tune(p.config, breach, p.world, quiet);
  assert.equal(r.status, 'proven');
  assert.equal(r.fix.name, 'idx_t_a_b');
  assert.deepEqual(p.seen.asked, [[], ['t has no column nope', 'The slow query improved by 0.0%, and needs 20%']]);
  assert.deepEqual([p.seen.copies, p.seen.open, p.seen.removed], [['restore'], 0, 2]);
});
test('falls back to a full restore when the clone has a different plan', async () => {
  const p = pretend({ shapes: ['other', 'slow'], ideas: [[idea()]] });
  assert.equal((await tune(p.config, breach, p.world, quiet)).status, 'proven');
  assert.deepEqual([p.seen.copies, p.seen.open], [['clone', 'restore'], 0]);
});
test('stops before asking the AI when no copy reproduces the plan', async () => {
  const p = pretend({ shapes: ['other'], ideas: [[idea()]] });
  await assert.rejects(tune(p.config, breach, p.world, quiet), /doesn't reproduce/);
  assert.deepEqual([p.seen.asked.length, p.seen.open], [0, 0]);
});
test('copies are removed when the AI fails, and rejected fixes are not repeated', async () => {
  const p = pretend({ ideas: [] });
  p.world.propose = async () => { throw new Error('refusal'); };
  await assert.rejects(tune(p.config, breach, p.world, quiet), /refusal/);
  assert.equal(p.seen.open, 0);
  const h = pretend({ ideas: [[idea()]] });
  const r = await tune(h.config, breach, h.world, quiet, [{ status: 'rejected', fix: check(idea(), capture).fix }]);
  assert.equal(r.status, 'no_fix');
  assert.equal(h.seen.asked[0][0], 'The DBA rejected it');
});
test('a run saves how far it has got, and its SQL without values', async () => {
  const p = pretend({ ideas: [[idea()]] }), folder = path.join(home, 'tuning'), saved = [];
  const read = dir => JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.json'))), 'utf8'));
  const look = work => async (...a) => { const r = read(folder); saved.push([r.status, r.stage, r.sql]); return work(...a); };
  p.world.thinClone = look(p.world.thinClone);
  p.world.propose = look(p.world.propose);
  p.world.pullRequest = async () => ({ number: 7, url: 'https://github.com/o/r/pull/7' });
  p.config.settings.delivery = { environment: 'prod' };
  try {
    await run(p.config, breach, p.world, quiet);
    const sql = 'SELECT * FROM t WHERE a = $1', delivery = read(path.join(home, 'deliveries'));
    assert.deepEqual(saved, [['running', 'building', sql], ['running', 'optimizing', sql]]);
    assert.deepEqual([read(folder).status, delivery.status, delivery.sql, delivery.breachAt, Math.round(delivery.testedPct)], ['proven', 'review', sql, breach.breachAt, 90]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
