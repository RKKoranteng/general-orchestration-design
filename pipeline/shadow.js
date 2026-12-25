// Builds and removes temporary shadow environments. Called by shadow-env.Jenkinsfile.
//
//   node pipeline/shadow.js build --server S --database D --breach-at ISO [--fingerprint F]
//   node pipeline/shadow.js build --server S --database D --rehearse   (no backup needed)
//   node pipeline/shadow.js plan  --server S --database D              (creates nothing)
//   node pipeline/shadow.js golden --server S --database D             (refreshes the golden copy)
//   node pipeline/shadow.js destroy --id RUN_ID
//   node pipeline/shadow.js cleanup     removes runs older than destroy_after_hours
//   node pipeline/shadow.js list
//   node pipeline/shadow.js credentials --server S --database D
//   node pipeline/shadow.js goldens     databases that need a golden copy
//
// Needs git, terraform, ssh and VirtualBox. Secrets come from the environment:
// SSH_USER, SSH_KEY, DB_OWNER_PASSWORD, and BACKUP_KEY unless rehearsing.
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { spawnSync } = require('child_process');
const configs = require('./lib/config');
const runs = require('./lib/runs');
const vbox = require('./lib/vbox');
const { prepare } = require('./lib/workspace');

const vboxDir = vbox.DIR;
const env = { ...process.env, VBOX_INSTALL_PATH: vboxDir, TF_INPUT: '0', TF_IN_AUTOMATION: '1', CHECKPOINT_DISABLE: '1' };
const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
env[pathKey] = `${vboxDir}${path.delimiter}${env[pathKey] || ''}`;

function terraform(cwd, args, { capture = false, timeoutHours } = {}) {
  const r = spawnSync('terraform', args, {
    cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: timeoutHours ? timeoutHours * 3600000 : undefined,
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  });
  if (r.error) throw new Error(r.error.code === 'ETIMEDOUT' ? `terraform ${args[0]} took longer than ${timeoutHours} hours` : `terraform ${args[0]}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`terraform ${args[0]} failed (exit code ${r.status})`);
  return r.stdout;
}

// A run may only add things. Its state starts empty, so anything else is a fault.
function assertOnlyCreates(plan) {
  const bad = (plan.resource_changes || []).filter(c => !c.change.actions.every(a => ['create', 'read', 'no-op'].includes(a)));
  if (bad.length) throw new Error(`The plan would change existing resources: ${bad.map(c => c.address).join(', ')}`);
}

// Set before anything requires this file in return, as lib/environments.js does.
module.exports = { assertOnlyCreates, cleanup, build, destroy };

function plan(config, options) {
  const { settings } = config, clone = settings.clone || {}, source = clone.source || {};
  const run = {
    id: runs.newId(config.database), kind: options.golden ? 'golden' : 'restore', server: config.server, database: config.database, status: 'building',
    created: new Date().toISOString(), rehearsal: !!options.rehearse, fingerprint: options.fingerprint || null, breachAt: options.golden ? 'latest' : options['breach-at'] || null,
    destroyAfterHours: clone.destroy_after_hours || 24, timeoutHours: clone.timeout_hours || 6,
  };
  if (!run.rehearsal && !options.planOnly) {
    Object.assign(run, {
      stanza: source.stanza, backupLocation: source.backup_location, maxBackupAgeHours: source.max_backup_age_hours,
      maskingFile: path.join(path.dirname(config.file), clone.masking.rules_file),
    });
  }
  runs.save(run);
  const dir = runs.dir(run.id);
  try {
    const infra = prepare(run, config, dir);
    Object.assign(run, { commit: infra.commit, engineDir: infra.engineDir, owner: infra.owner });
    runs.save(run);
    console.log(`Run ${run.id}, infra repo at ${infra.commit}`);
    if (infra.branch) console.log(`Warning: infrastructure.ref '${settings.infrastructure.ref}' is a branch. Use a tag or commit so runs are repeatable.`);
    terraform(dir, ['init', '-no-color']);
    terraform(dir, ['validate', '-no-color']);
    terraform(dir, ['plan', '-no-color', '-out=tfplan']);
    assertOnlyCreates(JSON.parse(terraform(dir, ['show', '-json', 'tfplan'], { capture: true })));
    return run;
  } catch (e) { e.run = run; throw e; }
}

function build(config, options) {
  const { settings } = config;
  const required = ['SSH_USER', 'SSH_KEY', 'DB_OWNER_PASSWORD', ...(options.rehearse ? [] : ['BACKUP_KEY'])];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length) throw new Error(`Not set: ${missing.join(', ')}`);
  const timed = !options.rehearse && !options.golden;
  if (timed && Number.isNaN(Date.parse(options['breach-at'] || ''))) throw new Error('--breach-at must be a date and time');
  if (timed) options['breach-at'] = new Date(options['breach-at']).toISOString();
  const limit = settings.trigger && settings.trigger.max_concurrent_runs;
  const active = runs.list().filter(r => r.kind === 'restore' && r.server === config.server && r.database === config.database).length;
  if (!options.golden && limit && active >= limit) throw new Error(`${active} shadow environments already exist for ${config.server}/${config.database}, the limit is ${limit}`);

  const failure = (settings.clone && settings.clone.on_failure) || {};
  const attempts = 1 + (options.rehearse ? 0 : failure.retries || 0);
  for (let attempt = 1; ; attempt++) {
    let run;
    try {
      run = plan(config, options);
      const dir = runs.dir(run.id);
      terraform(dir, ['apply', '-no-color', 'tfplan'], { timeoutHours: run.timeoutHours });
      const out = JSON.parse(terraform(dir, ['output', '-json'], { capture: true }));
      Object.assign(run, { status: 'ready', ip: out.ip_address.value });
      runs.save(run);
      console.log(`READY ${run.id} ${run.ip}`);
      return run;
    } catch (e) {
      console.error(`Attempt ${attempt} of ${attempts} failed: ${e.message}`);
      if (run || e.run) destroy((run || e.run).id);
      if (attempt >= attempts) throw new Error('The shadow environment was not built');
    }
  }
}

function destroy(id) {
  const dir = runs.dir(id);
  if (!fs.existsSync(dir)) throw new Error(`No run ${id}`);
  let error;
  if (fs.existsSync(path.join(dir, 'terraform.tfstate'))) {
    try { terraform(dir, ['destroy', '-no-color', '-auto-approve']); } catch (e) { error = e; }
  }
  // Clones and golden copies have no Terraform state, and an interrupted apply can
  // leave a server that never reached it. vbox.remove only accepts shadow names.
  if (vbox.exists(id)) {
    vbox.remove(id);
    error = undefined;
  }
  if (error) throw error;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  console.log(`Destroyed ${id}`);
}

function cleanup(now = Date.now()) {
  let failed = 0;
  for (const run of runs.list()) {
    // The refresh job replaces golden copies. One that never finished does expire.
    if (run.status === 'golden') continue;
    if (now - Date.parse(run.created) < run.destroyAfterHours * 3600000) continue;
    try { destroy(run.id); } catch (e) { failed++; console.error(`${run.id}: ${e.message}`); }
  }
  if (failed) throw new Error(`${failed} expired environments could not be removed`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { server: { type: 'string' }, database: { type: 'string' }, fingerprint: { type: 'string' }, 'breach-at': { type: 'string' }, id: { type: 'string' }, rehearse: { type: 'boolean' } },
  });
  const command = positionals[0];
  const config = () => configs.load(values.server || '', values.database || '');
  const checked = lenient => {
    const c = config(), found = configs.problems(c, { rehearsal: lenient });
    if (found.length) throw new Error(`${c.server}/${c.database} isn't ready:\n  - ${found.join('\n  - ')}`);
    return c;
  };
  if (command === 'build') return build(checked(values.rehearse), values);
  if (command === 'plan') {
    let run;
    try { run = plan(checked(true), { ...values, planOnly: true }); } catch (e) { run = e.run; throw e; } finally { if (run) destroy(run.id); }
    return;
  }
  if (command === 'golden') return console.log(`GOLDEN ${await require('./lib/environments').refreshGolden(checked(false))}`);
  if (command === 'goldens') {
    for (const c of configs.list()) {
      if (c.settings.engine !== 'postgres' || (c.settings.clone || {}).strategy !== 'thin_clone') continue;
      const found = configs.problems(c);
      if (found.length) console.error(`${c.server}/${c.database}: no golden copy, ${found.join('; ')}`);
      else console.log(`${c.server}|${c.database}|${c.settings.clone.source.credentials}`);
    }
    return;
  }
  if (command === 'destroy') return destroy(values.id || '');
  if (command === 'cleanup') return cleanup();
  if (command === 'list') return runs.list().forEach(r => console.log(`${r.id} ${r.status} ${r.ip || '-'} ${r.created}`));
  if (command === 'credentials') return console.log(checked(false).settings.clone.source.credentials);
  throw new Error('Usage: node pipeline/shadow.js build|plan|golden|goldens|destroy|cleanup|list|credentials');
}

if (require.main === module) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
