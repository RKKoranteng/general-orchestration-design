const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const insight = require('../insight');

const now = Date.parse('2026-12-25T12:00:00Z'), H = 3600000, ago = h => now - h * H, iso = h => new Date(ago(h)).toISOString();
const inventory = { databases: [{ name: 'app', host: 'h1', lifecycle: 'prod' }, { name: 'app', host: 'h2', lifecycle: 'test' }] };
const fix = { name: 'idx_t_a', table: 't' }, pr = { number: 7, url: 'https://github.com/o/r/pull/7' };

// Writes what the pipeline would, then reads the page's list.
function read({ breached = {}, tuning = [], deliveries = [], checked = now }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-')), quiet = console.error;
  const put = (f, body) => { fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true }); fs.writeFileSync(path.join(home, f), typeof body === 'string' ? body : JSON.stringify(body)); };
  console.error = () => {};
  try {
    put('monitor/h1_app.json', { checked, breached });
    tuning.forEach((r, i) => put(`tuning/${i}.json`, { server: 'h1', database: 'app', ...r }));
    deliveries.forEach((d, i) => put(`deliveries/${i}.json`, { server: 'h1', database: 'app', fix, pr, ...d }));
    put('tuning/damaged.json', '{');
    return insight(inventory, { SHADOW_HOME: home }, now);
  } finally { console.error = quiet; fs.rmSync(home, { recursive: true, force: true }); }
}
const breach = (more = {}) => ({ active: true, sql: 'SELECT 1', targetMs: 200, meanMs: 900, since: ago(3), judged: ago(0.1), why: '', ...more });
const one = o => { const { queries } = read({ breached: { 1: breach(o.breach) }, ...o }); assert.equal(queries.length, 1); return queries[0]; };

test('shows each breached query with its target and how far its fix has got', () => {
  const started = { started: ago(2) }, run = more => [{ fingerprint: '1', started: iso(1.9), status: 'running', stage: 'building', ...more }];
  const delivered = more => ({ breach: started, tuning: run({ status: 'proven', pr }), deliveries: [{ fingerprint: '1', created: iso(1), ...more }] });
  const q = one({ breach: { why: 'mode is observe' } });
  assert.deepEqual([q.host, q.database, q.lifecycle, q.sql, q.status, q.meanMs, q.targetMs, q.pr], ['h1', 'app', 'prod', 'SELECT 1', 'breached', 900, 200, undefined]);
  assert.match(q.detail, /observe mode/);
  assert.match(one({ breach: started }).detail, /hasn't started after an hour/);
  assert.equal(one({ breach: started, tuning: run() }).status, 'building');
  assert.equal(one({ breach: started, tuning: run({ stage: 'optimizing' }) }).status, 'optimizing');
  const review = one(delivered({ status: 'review', testedPct: 91.6 }));
  assert.deepEqual([review.status, review.pr, review.detail], ['review', pr, 'Index idx_t_a on t, 92% faster in testing']);
  for (const [saved, shown] of [['merged', 'deploying'], ['deploying', 'deploying'], ['checking', 'checking'], ['rolling_back', 'rolling_back'], ['rejected', 'rejected'], ['rolled_back', 'rolled_back'], ['done', 'improved']]) {
    assert.equal(one(delivered({ status: saved, changed: iso(0.5) })).status, shown);
  }
  const failed = one({ breach: started, tuning: run({ status: 'failed', finished: iso(1), reason: "Key (name)=(Ann Lee) is too long" }) });
  assert(failed.status === 'failed' && !JSON.stringify(failed).includes('Ann'));
  assert.equal(one({ breach: { started: ago(30), since: ago(31) }, tuning: run({ started: iso(30) }) }).status, 'failed'); // the agent stopped
});

test('an open fix stays, a finished one goes after a week, and a new breach starts again', () => {
  const calm = { 1: breach({ active: false, started: ago(400) }) };
  const list = d => read({ breached: calm, deliveries: [{ fingerprint: '1', created: iso(300), ...d }] }).queries.map(q => q.status);
  assert.deepEqual([list({ status: 'review' }), list({ status: 'done', changed: iso(24) }), list({ status: 'done', changed: iso(200) })], [['review'], ['done'], []]);
  const old = [{ fingerprint: '1', status: 'done', created: iso(20), changed: iso(18) }];
  assert.equal(one({ breach: { started: ago(0.5) }, deliveries: old }).status, 'queued');
  assert.equal(one({ breach: { started: ago(21), why: 'in cooldown' }, deliveries: old }).status, 'breached');
  assert.equal(one({ breach: { started: ago(0.5) }, deliveries: [{ ...old[0], status: 'review' }] }).status, 'review'); // the job finds this and stops
  assert.equal(one({ deliveries: [{ ...old[0], status: 'review', pr: { number: 1, url: 'javascript:alert(1)' } }] }).pr, undefined);
});

test('says which databases have not been checked lately, and shows samples only before the first run', () => {
  assert.deepEqual(read({}).unchecked, [{ name: 'app', host: 'h2' }]);
  assert.equal(read({ checked: ago(1) }).unchecked.length, 2);
  const first = insight(inventory, { SHADOW_HOME: path.join(os.tmpdir(), 'not-there') }, now);
  assert(first.sample && first.queries.length);
  const checked = read({}); // samples go as soon as the monitor has run, even with nothing to show
  assert.deepEqual([checked.sample, checked.queries], [undefined, []]);
  assert.equal(read({ checked: 0, deliveries: [{ fingerprint: '1', status: 'review', created: iso(1) }] }).sample, undefined);
});
