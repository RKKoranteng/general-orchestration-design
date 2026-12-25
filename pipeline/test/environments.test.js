const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-'));
process.env.SHADOW_HOME = home;
process.env.DB_OWNER_PASSWORD = 'x';
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

// Pretend servers, so the order of steps and the cleanup can be checked.
const log = [], vms = new Set();
const fake = (file, exports) => { const id = require.resolve(file); require.cache[id] = { id, filename: id, loaded: true, exports }; };
let tunnelFails = false;
fake('../lib/vbox', {
  DIR: '', exists: id => vms.has(id), seal: id => log.push(`seal ${id}`), start: () => '10.0.0.5',
  thinClone: (from, id) => { log.push(`clone ${from}`); vms.add(id); }, remove: id => { log.push(`remove ${id}`); vms.delete(id); },
});
fake('../lib/ssh', { command: () => log.push('new identity'), tunnel: async () => { if (tunnelFails) throw new Error('no route'); return { port: 5, close: () => log.push('close tunnel') }; } });
const runs = require('../lib/runs');
const shadow = require('../shadow');
const { thinClone, refreshGolden } = require('../lib/environments');
shadow.build = config => {
  const run = { id: runs.newId(config.database), kind: 'golden', status: 'ready', server: config.server, database: config.database, created: new Date().toISOString(), destroyAfterHours: 24, ip: '10.0.0.4' };
  runs.save(run); vms.add(run.id); fs.writeFileSync(path.join(runs.dir(run.id), 'terraform.tfstate.old'), '');
  return run;
};
const config = { server: 's', database: 'd', settings: { clone: { golden_copy: { max_age_hours: 48 }, destroy_after_hours: 24 } } };

test('golden copies are sealed, cloned, replaced, and kept while a clone uses them', async () => {
  await assert.rejects(thinClone(config), /no golden copy/);
  const first = await refreshGolden(config);
  assert.deepEqual(log.splice(0), ['new identity', `seal ${first}`]);
  assert.deepEqual(fs.readdirSync(runs.dir(first)), ['run.json']);

  const clone = await thinClone(config);
  assert.equal(clone.options.host, '127.0.0.1');
  assert.equal(log.splice(0)[0], `clone ${first}`);
  const second = await refreshGolden(config);
  assert(vms.has(first) && vms.has(second));
  await clone.close();
  const third = await refreshGolden(config);
  assert.deepEqual([...vms], [third]);

  await assert.rejects(thinClone(config, Date.now() + 49 * 3600000), /49 hours old/);
  shadow.cleanup(Date.now() + 49 * 3600000);
  assert.deepEqual([...vms], [third]);
});
test("a clone that can't be reached is removed", async () => {
  const before = vms.size;
  tunnelFails = true;
  await assert.rejects(thinClone(config), /no route/);
  assert.equal(vms.size, before);
});
