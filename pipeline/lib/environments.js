// Gives the tuning run a masked shadow database, by thin clone or by full restore.
const fs = require('fs');
const runs = require('./runs');
const vbox = require('./vbox');
const ssh = require('./ssh');
const shadow = require('../shadow');

const goldenFor = config => runs.list().filter(r => r.kind === 'golden' && r.status === 'golden' && r.server === config.server && r.database === config.database)
  .sort((a, b) => b.created.localeCompare(a.created));

async function reach(run, close) {
  const tunnel = await ssh.tunnel(run, runs.dir(run.id));
  return {
    id: run.id,
    options: { host: '127.0.0.1', port: tunnel.port, database: run.database, user: 'shadow_admin', password: process.env.DB_OWNER_PASSWORD },
    async close() { tunnel.close(); close(); },
  };
}

async function thinClone(config, now = Date.now()) {
  const [golden] = goldenFor(config);
  if (!golden) throw new Error('There is no golden copy yet. Run the Golden Copy job');
  const age = (now - Date.parse(golden.created)) / 3600000, limit = config.settings.clone.golden_copy.max_age_hours;
  if (age > limit) throw new Error(`The golden copy is ${age.toFixed(0)} hours old, the limit is ${limit}`);
  const run = { id: runs.newId(config.database), kind: 'clone', from: golden.id, server: config.server, database: config.database, status: 'building', created: new Date().toISOString(), destroyAfterHours: config.settings.clone.destroy_after_hours || 24 };
  runs.save(run);
  try {
    vbox.thinClone(golden.id, run.id);
    run.ip = vbox.start(run.id);
    run.status = 'ready';
    runs.save(run);
    return await reach(run, () => shadow.destroy(run.id));
  } catch (e) { shadow.destroy(run.id); throw e; }
}

async function fullRestore(config, breachAt) {
  const run = shadow.build(config, { 'breach-at': breachAt });
  try { return await reach(run, () => shadow.destroy(run.id)); } catch (e) { shadow.destroy(run.id); throw e; }
}

// Builds a new golden copy, then removes older ones that no clone is using.
async function refreshGolden(config) {
  const run = shadow.build(config, { golden: true });
  try {
    // Clones must get their own identity, or the network gives them all one address.
    ssh.command(run, runs.dir(run.id), 'sudo truncate -s 0 /etc/machine-id && sudo rm -f /var/lib/dbus/machine-id && sudo ln -s /etc/machine-id /var/lib/dbus/machine-id && sync');
    vbox.seal(run.id);
  } catch (e) { shadow.destroy(run.id); throw e; }
  runs.save({ ...run, status: 'golden', ip: null });
  // The infra checkout and Terraform state aren't needed any more.
  for (const f of fs.readdirSync(runs.dir(run.id))) if (f !== 'run.json') fs.rmSync(`${runs.dir(run.id)}/${f}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  for (const old of goldenFor(config).filter(g => g.id !== run.id)) {
    if (runs.list().some(r => r.from === old.id)) { console.log(`${old.id} is kept until the clones using it are gone`); continue; }
    try { shadow.destroy(old.id); } catch (e) { console.error(`${old.id} is kept for now: ${e.message}`); }
  }
  return run.id;
}

module.exports = { thinClone, fullRestore, refreshGolden, goldenFor };
