// Loads a database's SLO file and checks it before anything is built.
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const CONFIG_ROOT = path.resolve(__dirname, '..', '..', 'config');
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function load(server, database, root = CONFIG_ROOT) {
  if (!NAME.test(server) || !NAME.test(database)) throw new Error('Invalid server or database name');
  const file = path.join(root, server, `${database}_slo.yml`);
  if (!fs.existsSync(file)) throw new Error(`No config file: ${file}`);
  return { server, database, file, settings: yaml.load(fs.readFileSync(file, 'utf8')) };
}

// Every onboarded database. The template folder isn't a server.
function list(root = CONFIG_ROOT) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name !== 'template')
    .flatMap(d => fs.readdirSync(path.join(root, d.name))
      .filter(f => f.endsWith('_slo.yml'))
      .map(f => load(d.name, f.slice(0, -'_slo.yml'.length), root)));
}

const isSet = v => v !== undefined && v !== null && v !== '' && v !== 'CHANGE_ME';
const isRelative = p => typeof p === 'string' && /^[A-Za-z0-9._/-]+$/.test(p) && !p.startsWith('/') && !p.split('/').includes('..');

// sftp://user@host[:port]/path/to/pgbackrest/repo
function parseBackupLocation(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'sftp:' || !url.username || url.password || !url.hostname || url.pathname.length < 2) return null;
  const parts = { user: decodeURIComponent(url.username), host: url.hostname, port: url.port || '22', path: decodeURIComponent(url.pathname) };
  const safe = /^[A-Za-z0-9._-]+$/.test(parts.user) && /^[A-Za-z0-9.-]+$/.test(parts.host) && /^\/[A-Za-z0-9._/-]+$/.test(parts.path);
  return safe ? parts : null;
}

// Problems that would stop a build. A rehearsal builds an empty database, so it
// doesn't need the backup or masking settings.
function problems(config, { rehearsal = false } = {}) {
  const s = config.settings, out = [];
  const infra = s.infrastructure || {}, clone = s.clone || {}, source = clone.source || {};
  if (s.engine !== 'postgres') out.push(`engine '${s.engine}' isn't supported yet, only postgres`);
  if (!isSet(infra.repo) || !/^https:\/\/[^@\s]+$/.test(infra.repo)) out.push('infrastructure.repo must be an https URL without credentials');
  if (!isSet(infra.ref) || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(infra.ref)) out.push('infrastructure.ref must be a tag, commit or branch');
  for (const key of ['path', 'engine_path']) {
    if (!isSet(infra[key]) || !isRelative(infra[key])) out.push(`infrastructure.${key} must be a folder inside the infra repo`);
  }
  if (!isSet(infra.engine_settings) || !NAME.test(infra.engine_settings)) out.push('infrastructure.engine_settings must name an inventory in the infra repo');
  if (rehearsal) return out;

  if (!['full_restore', 'thin_clone'].includes(clone.strategy)) out.push('clone.strategy must be thin_clone or full_restore');
  if (clone.strategy === 'thin_clone' && !((clone.golden_copy || {}).max_age_hours > 0)) out.push('clone.golden_copy.max_age_hours is not set');
  if (source.method !== 'pgbackrest') out.push('clone.source.method must be pgbackrest');
  if (!isSet(source.stanza) || !NAME.test(source.stanza)) out.push('clone.source.stanza is not set');
  if (!isSet(source.backup_location) || !parseBackupLocation(source.backup_location)) out.push('clone.source.backup_location must look like sftp://user@host/path');
  if (!isSet(source.credentials)) out.push('clone.source.credentials is not set');
  if (!(source.max_backup_age_hours > 0)) out.push('clone.source.max_backup_age_hours is not set');
  const rules = clone.masking && clone.masking.rules_file;
  if (!isSet(rules)) out.push('clone.masking.rules_file is not set');
  else if (!isRelative(rules) || !fs.existsSync(path.join(path.dirname(config.file), rules))) out.push(`masking file not found beside the config file: ${rules}`);
  return out;
}

// Everything a whole tuning run needs on top of the shadow environment.
function tuningProblems(config) {
  const s = config.settings, out = problems(config), m = s.monitor || {}, d = s.delivery || {}, g = s.regression_gate || {};
  if (s.engine !== 'postgres') out.push(`tuning isn't built for ${s.engine} yet`);
  if (!isSet(m.host) || !isSet(m.credentials)) out.push('monitor.host or monitor.credentials is not set');
  for (const k of ['min_target_improvement_pct', 'max_query_regression_pct', 'max_total_workload_regression_pct', 'max_write_slowdown_pct', 'replay_runs']) if (typeof g[k] !== 'number') out.push(`regression_gate.${k} is not set`);
  if (!isSet(d.repo) || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(d.repo)) out.push('delivery.repo must look like https://github.com/owner/repo');
  if (!isSet(d.credentials)) out.push('delivery.credentials is not set');
  for (const k of ['base', 'environment']) if (!isSet(d[k]) || !/^[A-Za-z0-9][\w./-]*$/.test(d[k])) out.push(`delivery.${k} is not set`);
  if (!isSet(d.schema_path) || !isRelative(d.schema_path)) out.push('delivery.schema_path must be a folder inside the delivery repo');
  return out;
}

module.exports = { tuningProblems, load, list, problems, parseBackupLocation, isSet, NAME, CONFIG_ROOT };
