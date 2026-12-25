// Follows each fix after its pull request: deploy once merged, check production, and
// roll back if it didn't help. Called every 5 minutes by slo-monitor.Jenkinsfile.
//
//   node pipeline/deliver.js step --server S --database D
//       prints DEPLOY|delivery id|environment and ROLLBACK|delivery id|environment for Jenkins to act on
//   node pipeline/deliver.js deploying --id DELIVERY_ID    the deploy job was started
//   node pipeline/deliver.js rollback --id DELIVERY_ID
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { spawnSync } = require('child_process');
const configs = require('./lib/config');
const runs = require('./lib/runs');
const { quote } = require('./lib/guardrails');

const FOLDER = path.join(runs.HOME, 'deliveries');
const ID = /^tuning-[a-z0-9-]+-\d{14}$/;
const fileFor = id => { if (!ID.test(id)) throw new Error(`Invalid delivery id: ${id}`); return path.join(FOLDER, `${id}.json`); };

// Notes when the status last changed, for the Insight page.
const save = (d, next) => runs.writeJson(fileFor(d.id), next.status === d.status ? next : { ...next, changed: new Date().toISOString() });

// Decides the next step. No I/O, so every path can be tested.
function advance(d, { prState, index, rows, now, rules, delivery }) {
  const next = { ...d }, t = now.getTime(), minutes = (delivery.check_after_min || 60);
  if (d.status === 'review') {
    if (prState === 'merged') return { next: { ...next, status: 'merged' }, log: 'approved' };
    if (prState === 'closed') return { next: { ...next, status: 'rejected' }, log: 'the pull request was closed without merging' };
    return { next, log: 'waiting for review' };
  }
  if (d.status === 'deploying') {
    if (index === 'valid') return { next: { ...next, status: 'checking', checkStarted: t, start: Object.fromEntries(rows.map(r => [`${r.fingerprint}|${r.user}`, [r.calls, r.totalMs]])) }, log: 'deployed, now measuring' };
    return { next, log: index === 'invalid' ? 'the index is being built, or its build failed' : 'waiting for the deploy job, which may need approval' };
  }
  if (d.status === 'checking') {
    if (index !== 'valid') return { next: { ...next, status: 'removed' }, log: 'the index was removed by someone else' };
    if (t - d.checkStarted < minutes * 60000) return { next, log: 'measuring' };
    let calls = 0, total = 0, expected = 0, actual = 0;
    for (const r of rows) {
      const [c0, t0] = d.start[`${r.fingerprint}|${r.user}`] || [0, 0];
      if (r.calls < c0) return { next: { ...next, status: 'deploying' }, log: 'statistics were reset, measuring again' };
      const dc = r.calls - c0, dt = r.totalMs - t0;
      if (r.fingerprint === d.fingerprint) { calls += dc; total += dt; }
      const usual = d.before.workload[r.fingerprint];
      if (usual && r.fingerprint !== d.fingerprint) { expected += dc * usual; actual += dt; }
    }
    if (calls < (delivery.check_min_executions || 50)) return { next, log: `measuring, ${calls} runs so far` };
    const mean = total / calls, gain = (1 - mean / d.before.meanMs) * 100, others = expected ? (actual / expected - 1) * 100 : 0;
    const after = { meanMs: mean, gainPct: gain, othersPct: others };
    // Production is noisier than a replay, so half the tested improvement is enough.
    if (gain < rules.min_target_improvement_pct / 2) return { next: { ...next, status: 'rolling_back', after }, action: 'ROLLBACK', log: `the slow query changed by ${(-gain).toFixed(0)}%, rolling back` };
    if (others > rules.max_query_regression_pct) return { next: { ...next, status: 'rolling_back', after }, action: 'ROLLBACK', log: `other queries got ${others.toFixed(0)}% slower, rolling back` };
    return { next: { ...next, status: 'done', after }, log: `the slow query is ${gain.toFixed(0)}% faster in production` };
  }
  return { next };
}

async function step(config) {
  const { withProduction } = require('./lib/production'), { pullRequestState } = require('./lib/delivery');
  const { delivery, regression_gate: rules } = config.settings;
  const open = (fs.existsSync(FOLDER) ? fs.readdirSync(FOLDER) : []).filter(f => f.endsWith('.json')).map(f => runs.readJson(path.join(FOLDER, f)))
    .filter(d => d.server === config.server && d.database === config.database);
  for (const d of open) {
    // A rollback that failed is offered again until it works.
    if (d.status === 'rolling_back') { console.log(`ROLLBACK|${d.id}|${delivery.environment}`); continue; }
    if (d.status === 'merged') { console.log(`DEPLOY|${d.id}|${delivery.environment}`); continue; }
    if (!['review', 'deploying', 'checking'].includes(d.status)) continue;
    const seen = { now: new Date(), rules, delivery };
    if (d.status === 'review') seen.prState = await pullRequestState(delivery, d.pr.number);
    else await withProduction(config, async p => { seen.index = await p.indexState(d.fix.schema, d.fix.name); seen.rows = await p.statements(); });
    const { next, action, log } = advance(d, seen);
    save(d, next);
    console.error(`${d.fix.name}: ${log}`);
    // Offered again until Jenkins confirms that the deploy job started.
    if (next.status === 'merged') console.log(`DEPLOY|${d.id}|${delivery.environment}`);
    if (action === 'ROLLBACK') console.log(`ROLLBACK|${d.id}|${delivery.environment}`);
  }
}

function deploying(id) {
  const d = runs.readJson(fileFor(id));
  if (!d || d.status !== 'merged') throw new Error(`${id} isn't waiting to be deployed`);
  save(d, { ...d, status: 'deploying', deployStarted: Date.now() });
}

// Applies only this index's changelog file, so no other pending change goes with it.
async function rollback(id, applyChange) {
  const d = runs.readJson(fileFor(id));
  if (!d || d.status !== 'rolling_back') throw new Error(`${id} isn't waiting to be rolled back`);
  const config = configs.load(d.server, d.database), { delivery, monitor } = config.settings;
  const { pullRequest, writeRollback } = require('./lib/delivery');
  const apply = applyChange || (dir => {
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'liquibase.ps1'), delivery.environment, 'update', `--changelog-file=indexes/${d.fix.name}.sql`],
      { stdio: 'inherit', env: { ...process.env, DB_HOST: monitor.host, DB_NAME: config.database } });
    if (r.error || r.status !== 0) throw new Error('Liquibase could not remove the index');
  });
  const pr = await pullRequest({
    delivery, workDir: path.join(runs.HOME, 'work', `${id}-rollback`), branch: `shadow-tuning/remove-${d.fix.name}`, title: `Remove index ${d.fix.name}`,
    body: `The index ${quote(d.fix.schema)}.${d.fix.name} from #${d.pr.number} didn't help production as it did in testing, so it was **already removed from ${delivery.environment}**.\n\n| Measure | Result |\n|---|---|\n| Slow query | ${d.before.meanMs.toFixed(2)} ms to ${d.after.meanMs.toFixed(2)} ms |\n| Other queries | ${d.after.othersPct.toFixed(1)}% change |\n\nMerge this so the schema repo matches.`,
    change: async dir => { writeRollback(dir, d.fix); await apply(dir); },
  });
  save(d, { ...d, status: 'rolled_back', rollbackPr: pr });
  console.log(`Removed ${d.fix.name}. ${pr.url}`);
}

async function main() {
  const { values: v, positionals: [command] } = parseArgs({ allowPositionals: true, options: { server: { type: 'string' }, database: { type: 'string' }, id: { type: 'string' } } });
  if (command === 'step') return step(configs.load(v.server || '', v.database || ''));
  if (command === 'deploying') return deploying(v.id || '');
  if (command === 'rollback') return rollback(v.id || '');
  throw new Error('Usage: node pipeline/deliver.js step|deploying|rollback');
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { advance, step, deploying, rollback };
