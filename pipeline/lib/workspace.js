// Prepares one run's folder: the infra repo at the configured ref, plus the
// Terraform that builds the server, engine and database from it.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function git(args, options = {}) {
  const r = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, ...options });
  if (r.error) throw r.error;
  return r;
}

function checkout(repo, ref, target) {
  const clone = git(['clone', '--quiet', '--no-checkout', '-c', 'core.autocrlf=false', repo, target]);
  if (clone.status !== 0) throw new Error(`Can't clone ${repo}: ${clone.stderr.trim()}`);
  for (const candidate of [`refs/remotes/origin/${ref}`, `refs/tags/${ref}`, ref]) {
    const found = git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], { cwd: target });
    if (found.status !== 0) continue;
    const commit = found.stdout.trim();
    const out = git(['checkout', '--quiet', '--detach', commit], { cwd: target });
    if (out.status !== 0) throw new Error(`Can't check out ${ref}: ${out.stderr.trim()}`);
    return { commit, branch: candidate.startsWith('refs/remotes/') };
  }
  throw new Error(`${ref} not found in ${repo}`);
}

// Copies the chosen inventory to one called "shadow", for this server and database.
// The playbook refuses to run if the server name doesn't match its inventory.
function shadowInventory(engineDir, settingsName, vmName, database) {
  const from = path.join(engineDir, 'inventories', settingsName), to = path.join(engineDir, 'inventories', 'shadow');
  if (!fs.existsSync(from)) throw new Error(`No inventory '${settingsName}' in the infra repo`);
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });

  const hostsFile = path.join(to, 'hosts.yml');
  const hosts = fs.readFileSync(hostsFile, 'utf8');
  const names = [...hosts.matchAll(/^\s+([A-Za-z0-9._-]+):\s*$/gm)].map(m => m[1])
    .filter(n => !['postgres', 'hosts', 'children', 'vars'].includes(n));
  if (names.length !== 1) throw new Error(`Expected one host in the '${settingsName}' inventory, found ${names.length}`);
  fs.writeFileSync(hostsFile, hosts.replace(new RegExp(`^(\\s+)${names[0].replace(/\./g, '\\.')}:`, 'm'), `$1${vmName}:`));

  const varsFile = path.join(to, 'group_vars', 'postgres.yml');
  let vars = fs.readFileSync(varsFile, 'utf8');
  for (const [key, value] of [['env_name', 'shadow'], ['postgres_db_name', database]]) {
    const line = new RegExp(`^${key}:.*$`, 'm');
    if (!line.test(vars)) throw new Error(`${key} is not set in the '${settingsName}' inventory`);
    vars = vars.replace(line, `${key}: ${value}`);
  }
  fs.writeFileSync(varsFile, vars);
  return { owner: (vars.match(/^postgres_db_owner:\s*["']?([A-Za-z0-9_]+)/m) || [])[1] };
}

function prepare(run, config, runDir) {
  const infra = config.settings.infrastructure;
  const infraDir = path.join(runDir, 'infra');
  const { commit, branch } = checkout(infra.repo, infra.ref, infraDir);

  const serverDir = path.join(infraDir, infra.path);
  if (!fs.existsSync(serverDir) || !fs.readdirSync(serverDir).some(f => f.endsWith('.tf'))) {
    throw new Error(`No Terraform files in ${infra.path} at ${infra.ref}`);
  }
  const engineDir = path.join(infraDir, infra.engine_path);
  const { owner } = shadowInventory(engineDir, infra.engine_settings, run.id, config.database);
  if (!owner) throw new Error('postgres_db_owner is not set in the inventory');

  for (const f of fs.readdirSync(path.join(__dirname, '..', 'terraform'))) {
    if (f.endsWith('.tf')) fs.copyFileSync(path.join(__dirname, '..', 'terraform', f), path.join(runDir, f));
  }
  // The infra repo's server code runs as a child module. Terraform ignores a
  // module's own backend, so this run can never open or change another
  // environment's state.
  fs.writeFileSync(path.join(runDir, 'server.tf.json'), JSON.stringify({
    module: { server: { source: `./infra/${infra.path}`, vm_name: '${var.vm_name}' } },
  }, null, 2));
  fs.writeFileSync(path.join(runDir, 'terraform.tfvars.json'), JSON.stringify({
    vm_name: run.id, steps_dir: path.join(__dirname, '..', 'steps').replace(/\\/g, '/'), restore_backup: !run.rehearsal,
  }, null, 2));
  const lock = path.join(serverDir, '.terraform.lock.hcl');
  if (fs.existsSync(lock)) fs.copyFileSync(lock, path.join(runDir, '.terraform.lock.hcl'));
  return { commit, branch, engineDir, owner };
}

module.exports = { prepare, shadowInventory, checkout };
