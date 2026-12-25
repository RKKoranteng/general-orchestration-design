const test = require('node:test');
const assert = require('node:assert');
const { evaluate, tierFor, inMaintenance } = require('../lib/evaluate');

const T0 = new Date('2026-12-23T15:00:00Z'); // a Wednesday
const at = min => new Date(T0.getTime() + min * 60000);
const settings = (over = {}) => ({
  mode: 'active', default_tier: 'default',
  defaults: { min_executions: 50, cooldown_hours: 24, start_tuning: true },
  tiers: {
    critical: { target: { type: 'latency', p95_ms: 200 }, window_min: 10, min_executions: 100, cooldown_hours: 4, priority: 1 },
    default: { target: { type: 'baseline', multiplier: 2 }, window_min: 60, priority: 5 },
    excluded: { target: { type: 'none' } },
  },
  rules: [{ name: 'app', match: { user: ['app'] }, tier: 'critical' }, { name: 'svc', match: { service: ['x'] }, tier: 'excluded' }],
  overrides: [{ fingerprint: '42', tier: 'critical', target: { p95_ms: 1000 } }],
  ...over,
  trigger: { consecutive_breaches: 2, max_concurrent_runs: 2, max_runs_per_day: 10, skip_when: ['maintenance_window', 'query_blocked_by_lock', 'system_wide_slowdown'], maintenance_windows: [], ...over.trigger },
});
// Runs one query through checks at 0, 10, 20... minutes with the given mean per window.
function play(s, means, { fingerprint = '1', user = 'app', calls = 200, extra } = {}) {
  let state = {}, result, c = 1000, ms = 1000;
  const all = [];
  for (let i = 0; i <= means.length; i++) {
    if (i) { c += calls; ms += calls * means[i - 1]; }
    result = evaluate({ settings: s, rows: [{ fingerprint, user, calls: c, totalMs: ms }], state, now: at(i * 10), ...extra });
    state = JSON.parse(JSON.stringify(result.state));
    all.push(result.start.length);
  }
  return { all, result, state };
}

test('starts a run only after consecutive breaches, dated from the first', () => {
  const { all, result } = play(settings(), [500, 500]);
  assert.deepEqual(all, [0, 0, 1]);
  assert.equal(result.start[0].breachAt, T0.toISOString());
});
test('a healthy window resets the count', () => assert.deepEqual(play(settings(), [500, 100, 500]).all, [0, 0, 0, 0]));
test('cooldown prevents a second run', () => assert.deepEqual(play(settings(), [500, 500, 500, 500]).all, [0, 0, 1, 0, 0]));
test('too few executions are not judged', () => assert.deepEqual(play(settings(), [500, 500], { calls: 20 }).all, [0, 0, 0]));
test('observe mode never starts a run', () => {
  const { all, result } = play(settings({ mode: 'observe' }), [500, 500]);
  assert.deepEqual(all, [0, 0, 0]);
  assert.match(result.log.join('\n'), /mode is observe/);
});
test('an override changes the target', () => assert.deepEqual(play(settings(), [500, 500], { fingerprint: '42' }).all, [0, 0, 0]));
test('limits and locks stop a run', () => {
  assert.deepEqual(play(settings(), [500, 500], { extra: { activeRuns: 2 } }).all, [0, 0, 0]);
  assert.deepEqual(play(settings(), [500, 500], { extra: { blocked: ['1'] } }).all, [0, 0, 0]);
  assert.deepEqual(play(settings({ trigger: { max_runs_per_day: 0 } }), [500, 500]).all, [0, 0, 0]);
});
test('a statistics reset starts a new window', () => {
  const { state } = play(settings(), [500]);
  const r = evaluate({ settings: settings(), rows: [{ fingerprint: '1', user: 'app', calls: 5, totalMs: 9999 }], state, now: at(20) });
  assert.equal(r.start.length, 0);
  assert.equal(r.state.queries['1|app'].count, 0);
});
test('most queries slow at once does not start a run', () => {
  const s = settings({ trigger: { consecutive_breaches: 1 } });
  const rows = (c, ms) => Array.from({ length: 6 }, (_, i) => ({ fingerprint: String(i), user: 'app', calls: c, totalMs: ms }));
  const first = evaluate({ settings: s, rows: rows(0, 0), now: T0 });
  const r = evaluate({ settings: s, rows: rows(200, 200 * 900), state: first.state, now: at(10) });
  assert.equal(r.start.length, 0);
  assert.match(r.log.join('\n'), /look at the host/);
});
test('rules on fields PostgreSQL does not record never match', () => assert.equal(tierFor(settings(), { fingerprint: '9', user: 'other' }).name, 'default'));
test('maintenance windows use their own time zone, including past midnight', () => {
  const w = [{ days: ['Sun'], start: '01:00', end: '04:00', timezone: 'America/New_York' }];
  assert.equal(inMaintenance(w, new Date('2026-12-27T07:00:00Z')), true);   // Sunday 02:00
  assert.equal(inMaintenance(w, new Date('2026-12-27T02:00:00Z')), false);  // Saturday 21:00
  const late = [{ days: ['Sat'], start: '23:00', end: '02:00', timezone: 'UTC' }];
  assert.equal(inMaintenance(late, new Date('2026-12-27T01:00:00Z')), true);
  assert.equal(inMaintenance(late, new Date('2026-12-26T01:00:00Z')), false);
});
test('notes each breached query for the Insight page, and why no run started', async () => {
  const first = play(settings(), [500]).state;
  assert.deepEqual(first.breached, {}); // one slow window isn't a breach yet
  const { state } = play(settings(), [500, 500]), b = state.breached['1'];
  assert.deepEqual([b.active, b.targetMs, b.meanMs, b.since, b.started, b.why], [true, 200, 500, T0.getTime(), at(20).getTime(), '']);
  assert.deepEqual([play(settings(), [500, 500, 500]).state.breached['1'].why, play(settings(), [500, 500, 500]).state.breached['1'].started], ['in cooldown', at(20).getTime()]);
  assert.equal(play(settings({ mode: 'observe' }), [500, 500]).state.breached['1'].why, 'mode is observe');
  assert.equal(play(settings(), [500, 500, 100]).state.breached['1'].active, false);

  const { addSql } = require('../monitor'), asked = [];
  await addSql(state.breached, async f => { asked.push(f); return [{ fingerprint: '1', text: "SELECT * FROM t WHERE name = 'Ann Lee' AND a = $1" }]; });
  await addSql(state.breached, async f => { asked.push(f); return []; });
  assert.deepEqual([state.breached['1'].sql, asked], ["SELECT * FROM t WHERE name = '?' AND a = $1", [['1']]]);
  const quiet = console.error;
  console.error = () => {};
  try { await addSql({ 2: { active: true } }, async () => { throw new Error('gone'); }); } finally { console.error = quiet; }
});
