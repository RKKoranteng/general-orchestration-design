// One tuning run, from a confirmed breach to a pull request. Called by tune.Jenkinsfile.
//
//   node pipeline/tune.js run --server S --database D --fingerprint F --breach-at ISO --mean-ms N
//   node pipeline/tune.js credentials --server S --database D      prints backup|monitor|delivery
//
// Secrets come from the environment: SSH_USER, SSH_KEY, DB_OWNER_PASSWORD, BACKUP_KEY,
// DB_USER, DB_PASSWORD, ANTHROPIC_API_KEY and GITHUB_TOKEN.
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const configs = require('./lib/config');
const runs = require('./lib/runs');
const guardrails = require('./lib/guardrails');
const { judge } = require('./lib/gate');
const { forAI, scrubSql } = require('./lib/scrub');

// The outside world, so tests can run the whole flow without servers or services.
function realWorld(config) {
  const environments = require('./lib/environments');
  const engine = require(`../module/${config.settings.engine}`), { monitor } = config.settings;
  return {
    engine, tuning: require(`../module/${config.settings.engine}/tuning`),
    production: { host: monitor.host, port: monitor.port, database: config.database, user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: monitor.ssl },
    thinClone: () => environments.thinClone(config), fullRestore: at => environments.fullRestore(config, at),
    propose: require('./lib/advisor').propose, pullRequest: require('./lib/delivery').pullRequest,
  };
}

async function using(engine, options, work) {
  const db = await engine.connect(options);
  try { return await work(db); } finally { await engine.close(db); }
}

async function tune(config, breach, world = realWorld(config), log = console.log, history = [], progress = () => {}) {
  const { settings } = config, { engine, tuning } = world, options = settings.tuning || {};
  const maxRounds = options.max_rounds || 3, maxCandidates = options.max_candidates || 3;

  log('Capturing the query from production');
  const capture = { engine: settings.engine, server: config.server, database: config.database, fingerprint: breach.fingerprint, capturedAt: new Date().toISOString(),
    ...await using(engine, world.production, db => engine.capture(db, breach.fingerprint)) };
  const context = forAI(capture);
  progress({ sql: context.slowQuery.text.slice(0, runs.MAX_SQL) });

  let thin = settings.clone.strategy === 'thin_clone', shadow = null;
  const close = async () => { const s = shadow; shadow = null; if (s) await s.close(); };
  // Settings are applied to each new copy, and the slow plan must appear before testing.
  const open = async () => {
    log(thin ? 'Creating a thin clone' : 'Restoring the backup');
    shadow = await (thin ? world.thinClone() : world.fullRestore(breach.breachAt));
    await using(engine, shadow.options, db => engine.apply(db, capture));
    const plan = await using(engine, shadow.options, db => engine.plan(db, capture));
    if (settings.clone.verify_plan_match === false || (plan.shape && plan.shape === capture.plan.shape)) return;
    await close();
    if (!thin || settings.clone.fallback !== 'full_restore') throw new Error(`The copy doesn't reproduce production's plan${plan.reason ? ` (${plan.reason})` : ''}`);
    log("The thin clone doesn't reproduce the slow plan");
    thin = false;
    await open();
  };

  // Fixes a DBA turned down, or that didn't help in production, aren't offered again.
  const attempts = history.map(d => ({ index: d.fix.deploy, rejected: [d.status === 'rejected' ? 'The DBA rejected it' : "It didn't help in production"] }));
  const tried = history.map(d => d.fix.key);
  try {
    await open();
    progress({ stage: 'optimizing' });
    for (let round = 1; round <= maxRounds; round++) {
      log(`Asking for fixes, round ${round} of ${maxRounds}`);
      const answer = await world.propose(context, { attempts, maxCandidates, model: options.model });
      if (!answer.candidates.length) return { status: 'no_fix', reason: 'The AI had no further ideas', attempts, capture };
      for (const idea of answer.candidates) {
        const checked = guardrails.check(idea, capture, { tried, maxColumns: options.max_index_columns || 5 });
        if (!checked.ok) { log(`Not allowed: ${checked.reason}`); attempts.push({ index: idea, rejected: [checked.reason] }); continue; }
        const { fix } = checked;
        tried.push(fix.key);
        if (!shadow) await open();
        log(`Testing ${fix.name}`);
        const result = await using(engine, shadow.options, async db => {
          const workload = await tuning.prepare(db, capture);
          for (const s of workload.skipped) log(`Not replayed: ${s.fingerprint}, ${s.reason}`);
          if (!workload.statements.some(s => s.fingerprint === breach.fingerprint)) throw new Error(`The slow query can't be replayed: ${(workload.skipped.find(s => s.fingerprint === breach.fingerprint) || {}).reason}`);
          const count = settings.regression_gate.replay_runs;
          const before = await tuning.replay(db, workload, count);
          let size;
          // A failed build, such as a value too long to index, is a rejected idea.
          try { size = await tuning.applyFix(db, fix); } catch (e) { return { verdict: { pass: false, reasons: [`The index couldn't be built: ${e.message}`] } }; }
          const after = await tuning.replay(db, workload, count);
          if (!thin) await tuning.removeFix(db, fix);
          return { size, verdict: judge({ before, after, target: breach.fingerprint, coverage: workload.coverage, rules: settings.regression_gate }) };
        });
        if (thin) await close(); // each fix gets a fresh clone
        if (result.verdict.pass) {
          log(`Passed: the slow query is ${(-result.verdict.targetPct).toFixed(0)}% faster`);
          return { status: 'proven', fix, ...result, model: answer.model, attempts, capture };
        }
        // Database errors can quote row values, so the AI gets only a general reason.
        const reasons = result.verdict.reasons;
        log(`Failed: ${reasons.join('; ')}`);
        attempts.push({ index: idea, rejected: reasons.map(r => (r.startsWith("The index couldn't be built") ? "The index couldn't be built" : r)) });
      }
    }
    return { status: 'no_fix', reason: `No fix passed in ${maxRounds} rounds`, attempts, capture };
  } finally { await close(); }
}

async function deliver(config, breach, result, id, world, log = console.log) {
  const { report, writeFix } = require('./lib/delivery');
  const { fix, verdict, size, model, capture } = result, { delivery } = config.settings;
  const body = report({ config, capture, fix, verdict, size, model });
  // Saved first, so the proof survives even if GitHub can't be reached.
  const folder = path.join(runs.HOME, 'packages', id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'fix.sql'), `${fix.deploy};\n`);
  fs.writeFileSync(path.join(folder, 'rollback.sql'), `${fix.rollback};\n`);
  fs.writeFileSync(path.join(folder, 'report.md'), body);
  runs.writeJson(path.join(folder, 'proof.json'), { fix, verdict, size, model, breach });
  log(`Fix package saved to ${folder}`);
  const pr = await world.pullRequest({ delivery, workDir: path.join(runs.HOME, 'work', id), branch: `shadow-tuning/${fix.name}`, title: `Add index ${fix.name}`, body, change: dir => writeFix(dir, fix) });
  const means = Object.fromEntries(capture.workload.map(q => [q.fingerprint, q.meanMs]));
  runs.writeJson(path.join(runs.HOME, 'deliveries', `${id}.json`), { id, server: config.server, database: config.database, fingerprint: breach.fingerprint, breachAt: breach.breachAt, sql: scrubSql(capture.query.text).slice(0, runs.MAX_SQL), testedPct: -verdict.targetPct, status: 'review', created: new Date().toISOString(), fix, pr, before: { meanMs: breach.meanMs || capture.query.meanMs, workload: means } });
  log(`PULL REQUEST ${pr.url}`);
  return pr;
}

async function run(config, breach, world = realWorld(config), log = console.log) {
  const id = runs.newId(config.database).replace(/^shadow/, 'tuning'), file = path.join(runs.HOME, 'tuning', `${id}.json`);
  const folder = path.join(runs.HOME, 'deliveries');
  const past = (fs.existsSync(folder) ? fs.readdirSync(folder) : []).filter(f => f.endsWith('.json')).map(f => runs.readJson(path.join(folder, f)))
    .filter(d => d.server === config.server && d.database === config.database);
  const open = past.find(d => d.fingerprint === breach.fingerprint && ['review', 'merged', 'deploying', 'checking', 'rolling_back'].includes(d.status));
  if (open) { log(`This query already has a fix waiting: ${open.pr.url}`); return { status: 'waiting' }; }
  const record = { id, server: config.server, database: config.database, ...breach, started: new Date().toISOString(), status: 'running', stage: 'building' };
  // Saved as the run moves on, for the Insight page.
  const progress = more => runs.writeJson(file, Object.assign(record, more));
  progress({});
  try {
    const result = await tune(config, breach, world, log, past.filter(d => ['rejected', 'rolled_back', 'removed'].includes(d.status)), progress);
    record.status = result.status;
    record.attempts = result.attempts;
    if (result.status === 'proven') record.pr = await deliver(config, breach, result, id, world, log);
    else { record.reason = result.reason; log(`No fix found: ${result.reason}`); }
    return result;
  } catch (e) { record.status = 'failed'; record.reason = e.message; throw e; } finally {
    record.finished = new Date().toISOString();
    runs.writeJson(file, record);
  }
}

async function main() {
  const { values: v, positionals: [command] } = parseArgs({ allowPositionals: true, options: { server: { type: 'string' }, database: { type: 'string' }, fingerprint: { type: 'string' }, 'breach-at': { type: 'string' }, 'mean-ms': { type: 'string' } } });
  const config = configs.load(v.server || '', v.database || '');
  const found = configs.tuningProblems(config);
  if (found.length) throw new Error(`${v.server}/${v.database} isn't ready:\n  - ${found.join('\n  - ')}`);
  const s = config.settings;
  if (command === 'credentials') return console.log([s.clone.source.credentials, s.monitor.credentials, s.delivery.credentials].join('|'));
  if (command !== 'run') throw new Error('Usage: node pipeline/tune.js run|credentials');
  if (!/^-?\d+$/.test(v.fingerprint || '') || Number.isNaN(Date.parse(v['breach-at'] || ''))) throw new Error('--fingerprint and --breach-at are required');
  await run(config, { fingerprint: v.fingerprint, breachAt: new Date(v['breach-at']).toISOString(), meanMs: Number(v['mean-ms']) || null });
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { run, tune };
