const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');
const targets = require('../lib/targets');

const LIFECYCLE = 'slo:\n  default_tier: standard\n  defaults: { min_executions: 50 }\n  tiers:\n    critical: { target: { type: latency, p95_ms: 200, p99_ms: 500 }, window_min: 10 }\n    standard: { target: { type: latency, p95_ms: 2000 } }\n';
const files = {
  'lifecycle/prod.yml': `name: prod\ndescription: Live\n${LIFECYCLE}`,
  'lifecycle/dev.yml': `name: dev\ndescription: Dev\n${LIFECYCLE.replace('200,', '400,')}`,
  'hosts/h1.yml': 'lifecycle: prod\naddress: 10.0.0.1\nos: linux\ninfrastructure: { ref: v1 }\n',
  'hosts/h2.yml': 'lifecycle: dev\naddress: 10.0.0.2\nos: linux\n',
  'database/plain.yml': 'host: h1\ndatabase: app\nengine: postgres\nmonitor: { port: 5433 }\ndelivery: { repo: r }\nslo: {}\n',
  'database/own.yml': 'host: h1\ndatabase: pay\nengine: postgres\nslo:\n  default_tier: critical\n  tiers:\n    critical: { target: { p95_ms: 150 } }\n    batchy: { target: { type: none } }\n',
  'database/dev.yml': 'host: h2\ndatabase: app\nengine: postgres\n',
};
function open(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'targets-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [f, text] of Object.entries({ ...files, ...extra })) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); }
  return targets(yaml, root);
}

test('a database gets its host, and its SLOs from the lifecycle', () => {
  const { settings: s, server } = open().load('h1', 'app');
  assert.equal(server, 'h1');
  assert.deepEqual([s.lifecycle, s.default_tier, s.tiers.critical.target.p95_ms, s.defaults.min_executions], ['prod', 'standard', 200, 50]);
  assert.deepEqual([s.monitor, s.infrastructure.ref, s.delivery.environment], [{ port: 5433, host: '10.0.0.1' }, 'v1', 'prod']);
  assert.equal(open().load('h2', 'app').settings.tiers.critical.target.p95_ms, 400);
});
test("a database's own SLOs win, and the rest still come from the lifecycle", () => {
  const { settings: s } = open().load('h1', 'pay');
  assert.deepEqual(s.tiers.critical, { target: { type: 'latency', p95_ms: 150, p99_ms: 500 }, window_min: 10 });
  assert.deepEqual([s.default_tier, s.tiers.standard.target.p95_ms, s.tiers.batchy.target.type], ['critical', 2000, 'none']);
  assert.equal(open().load('h1', 'app').settings.tiers.critical.target.p95_ms, 200);
});
test('a broken file is reported and the others still load', () => {
  const reports = [];
  const t = open({
    'database/a.yml': '', 'database/b.yml': 'host: nope\ndatabase: x\n', 'database/c.yml': 'host: ../h1\ndatabase: x\n', 'database/d.yml': 'host: h3\ndatabase: x\n',
    'hosts/h3.yml': 'lifecycle: stage\n', 'database/e.yml': 'host: h1\n', 'database/z.yml': 'host: h1\ndatabase: app\n',
  });
  assert.equal(t.list(m => reports.push(m)).length, 3);
  for (const why of [/a\.yml is empty/, /no targets\/hosts\/nope/, /host is not set/, /no targets\/lifecycle\/stage/, /e\.yml: database is not set/, /z\.yml is the same database as plain/]) assert(reports.some(r => why.test(r)), String(why));
  assert.throws(() => t.load('h1', 'zzz'), /has host h1 and database zzz/);
});
test('the inventory is in release order and includes empty environments', () => {
  const t = open({ 'lifecycle/dev.yml': 'name: dev\norder: 1\n', 'lifecycle/test.yml': 'name: test\norder: 2\n', 'lifecycle/prod.yml': 'name: prod\norder: 3\n', 'hosts/h4.yml': 'lifecycle: gone\n', 'hosts/h5.yml': 'lifecycle: prod\n' }).inventory();
  assert.deepEqual(t.lifecycles.map(l => l.name), ['dev', 'test', 'prod']);
  assert.deepEqual(t.hosts.map(h => `${h.name} ${h.lifecycle}`), ['h1 prod', 'h2 dev', 'h5 prod']);
  assert.deepEqual(t.databases.map(d => `${d.name} ${d.host} ${d.lifecycle}`), ['app h2 dev', 'pay h1 prod', 'app h1 prod']);
  assert.deepEqual(t.problems, ['targets/hosts/h4.yml: there is no lifecycle named gone']);
});
test("the repo's own targets load, and every tier in use exists", () => {
  const reports = [], found = targets(yaml).list(m => reports.push(m));
  assert.deepEqual(reports, []);
  for (const { settings: s } of found) for (const name of [s.default_tier, ...s.rules.map(r => r.tier), ...s.overrides.map(o => o.tier)]) assert(s.tiers[name], name);
});
