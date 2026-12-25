const test = require('node:test');
const assert = require('node:assert');
const { assertShadow, isExplainable, applyEach } = require('../lib/common');

const ENGINES = ['oracle', 'mysql', 'postgres', 'sqlserver'];

test('every engine has the same interface', () => {
  for (const e of ENGINES) assert.deepEqual(Object.keys(require(`../${e}`)).sort(), ['apply', 'capture', 'close', 'connect', 'plan']);
});
test('only shadow servers pass the check', () => {
  assertShadow('shadow-psqldb-20261225');
  assertShadow('SHADOW-PSQLDB-2');
  for (const bad of ['', undefined, 'prod-psql', 'my-shadow-1', 'shadow']) assert.throws(() => assertShadow(bad));
});
test('apply refuses production before changing anything', async () => {
  const seen = [];
  const reply = { host: 'prod-1', cluster_name: 'prod-1', version: '8.4.0' };
  const log = sql => { seen.push(sql); };
  const stubs = {
    postgres: { query: async sql => { log(sql); return { rows: [reply] }; } },
    mysql: { query: async sql => { log(sql); return [[reply]]; } },
    oracle: { execute: async sql => { log(sql); return { rows: [reply] }; } },
    sqlserver: { request: () => ({ input() {}, query: async sql => { log(sql); return { recordset: [reply] }; } }) },
  };
  for (const e of ENGINES) await assert.rejects(require(`../${e}`).apply(stubs[e], {}), /isn't a shadow server/, e);
  assert.equal(seen.length, ENGINES.length);
  assert.ok(seen.every(sql => /^(SELECT|SHOW)/.test(sql)));
});
test('only statements with a plan are explained', () => {
  for (const ok of ['SELECT 1', ' with x as (select 1) select 1', '/* app */ UPDATE t SET a = 1']) assert.ok(isExplainable(ok));
  for (const no of ['DROP TABLE t', 'CALL p()', '', null, 'ANALYZE SELECT 1']) assert.ok(!isExplainable(no));
});
test('one failed change does not stop the rest', async () => {
  const r = await applyEach([1, 2, 3], String, async n => { if (n === 2) throw new Error('no'); });
  assert.deepEqual(r, { applied: ['1', '3'], skipped: ['2: no'] });
});
test('the Oracle module stays off licensed views and packages', () => {
  const source = require('fs').readFileSync(require.resolve('../oracle'), 'utf8').replace(/^\/\/.*$/gm, '');
  assert.doesNotMatch(source, /dba_hist_|active_session_history|dbms_sqltune|dbms_workload_repository|dbms_advisor/i);
});
