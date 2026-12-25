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
const { evaluate, unmatchableRules } = require('./lib/evaluate');

function list() {
  for (const c of configs.list()) {
    const m = c.settings.monitor || {};
    const reason = c.settings.engine !== 'postgres' ? `engine '${c.settings.engine}' isn't supported yet`
      : !configs.isSet(m.host) || !configs.isSet(m.credentials) ? 'monitor.host or monitor.credentials is not set' : null;
    if (reason) console.error(`${c.server}/${c.database}: not monitored, ${reason}`);
    else console.log(`${c.server}|${c.database}|${m.credentials}|${configs.tuningProblems(c).length ? '' : c.settings.delivery.credentials}`);
  }
}

async function check(server, database) {
  const config = configs.load(server, database), { settings } = config;
  const { rows, blocked } = await withProduction(config, async p => ({ rows: await p.statements(), blocked: await p.blocked() }));

  const file = path.join(runs.HOME, 'monitor', `${server}_${database}.json`);
  const activeRuns = runs.tuning().filter(r => r.server === server && r.database === database).length;
  const result = evaluate({ settings, rows, blocked, activeRuns, state: runs.readJson(file, {}) });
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
