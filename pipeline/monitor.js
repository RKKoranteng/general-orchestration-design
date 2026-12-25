// Checks queries against their SLOs. Called every 5 minutes by slo-monitor.Jenkinsfile.
//
//   node pipeline/monitor.js list
//       prints server|database|monitor credential|delivery credential for each
//       database that can be monitored. The last is empty if tuning isn't set up
//   node pipeline/monitor.js check --server S --database D
//       prints START|server|database|fingerprint|breach time|mean ms for each run to start
//
// check needs DB_USER and DB_PASSWORD, for a role with pg_monitor, and the
// pg_stat_statements extension in the monitored database.
const path = require('path');
const { parseArgs } = require('util');
const configs = require('./lib/config');
const runs = require('./lib/runs');
const { withProduction } = require('./lib/production');
const { scrubSql } = require('./lib/scrub');
const { evaluate, unmatchableRules } = require('./lib/evaluate');

function list() {
  for (const c of configs.list()) {
    const m = c.settings.monitor || {};
    const reason = c.settings.engine !== 'postgres' ? `engine '${c.settings.engine}' isn't supported yet`
      : !configs.isSet(m.host) || !configs.isSet(m.credentials) ? "the host's address or monitor.credentials is not set" : null;
    if (reason) console.error(`${c.server}/${c.database}: not monitored, ${reason}`);
    else console.log(`${c.server}|${c.database}|${m.credentials}|${configs.tuningProblems(c).length ? '' : c.settings.delivery.credentials}`);
  }
}

// Saves each breached query's SQL for the Insight page, without the values in it.
async function addSql(breached, texts) {
  const unknown = Object.keys(breached).filter(f => breached[f].active && !breached[f].sql);
  if (!unknown.length) return;
  // The page can do without the SQL, so a failure here must not stop a run from starting.
  try { for (const { fingerprint, text } of await texts(unknown)) breached[fingerprint].sql = scrubSql(text).slice(0, runs.MAX_SQL); } catch (e) { console.error(`Couldn't read the SQL of the slow queries: ${e.message}`); }
}

async function check(server, database) {
  const config = configs.load(server, database), { settings } = config;
  const file = path.join(runs.HOME, 'monitor', `${server}_${database}.json`);
  const activeRuns = runs.tuning().filter(r => r.server === server && r.database === database).length;
  const result = await withProduction(config, async p => {
    const found = evaluate({ settings, rows: await p.statements(), blocked: await p.blocked(), activeRuns, state: runs.readJson(file, {}) });
    await addSql(found.state.breached, p.texts);
    return found;
  });
  runs.writeJson(file, result.state);
  const ignored = unmatchableRules(settings);
  if (ignored.length) console.error(`Rules that can't match, because PostgreSQL's statistics only record the user: ${ignored.join(', ')}`);
  result.log.forEach(line => console.error(line));
  result.start.forEach(s => console.log(`START|${server}|${database}|${s.fingerprint}|${s.breachAt}|${s.meanMs}`));
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { server: { type: 'string' }, database: { type: 'string' } } });
  if (positionals[0] === 'list') return list();
  if (positionals[0] === 'check') return check(values.server || '', values.database || '');
  throw new Error('Usage: node pipeline/monitor.js list|check');
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { addSql };
