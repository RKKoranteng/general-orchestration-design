const test = require('node:test');
const assert = require('node:assert');
const { problems, parseBackupLocation } = require('../lib/config');
const { newId, dir } = require('../lib/runs');
const { assertOnlyCreates } = require('../shadow');

test('a backup from a Windows host is refused, but a rehearsal is not', () => {
  const settings = { engine: 'postgres', os: 'windows', infrastructure: { repo: 'https://example.com/r', ref: 'v1', path: 'a', engine_path: 'a', engine_settings: 'prod' } };
  assert.match(problems({ settings }).join(), /os must be linux/);
  assert.deepEqual(problems({ settings }, { rehearsal: true }), []);
});
test('backup locations with passwords or odd characters are rejected', () => {
  assert.deepEqual(parseBackupLocation('sftp://backup@nas.local/pg/repo'), { user: 'backup', host: 'nas.local', port: '22', path: '/pg/repo' });
  for (const bad of ['CHANGE_ME', 'sftp://u:p@h/x', 's3://bucket/x', 'sftp://u@h/x;rm', 'sftp://h/x']) assert.equal(parseBackupLocation(bad), null);
});
test('infra paths cannot leave the repo', () => {
  const settings = { engine: 'postgres', infrastructure: { repo: 'https://example.com/r', ref: 'v1', path: '../../x', engine_path: 'a', engine_settings: 'prod' } };
  assert.deepEqual(problems({ settings }, { rehearsal: true }), ['infrastructure.path must be a folder inside the infra repo']);
});
test('run ids are safe names, and other names are refused', () => {
  const id = newId('My_DB', new Date('2026-12-24T17:30:05Z'));
  assert.equal(id, 'shadow-my-db-20261224173005');
  assert.ok(dir(id).endsWith(id));
  for (const bad of ['', 'dev-psql', '../x', 'shadow-x']) assert.throws(() => dir(bad));
});
test('a plan that changes or deletes anything is refused', () => {
  const change = (...actions) => ({ resource_changes: [{ address: 'a', change: { actions } }] });
  assertOnlyCreates(change('create'));
  for (const bad of [['delete'], ['update'], ['delete', 'create']]) assert.throws(() => assertOnlyCreates(change(...bad)));
});
