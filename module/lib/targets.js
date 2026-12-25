// Loads a database's settings from targets/. Used by the modules and the pipeline.
//
//   database/<name>.yml   names its host. Its slo settings win over the lifecycle's
//   hosts/<name>.yml      names its lifecycle, and how to rebuild the server
//   lifecycle/<name>.yml  dev, test or prod, with the SLOs its databases start from
//
// Takes the YAML parser as an argument, because each package installs its own.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', 'targets');
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const DATABASE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// Settings inside a group are merged one by one. Lists and single values are replaced.
function merge(base, over) {
  if (over === undefined || over === null) return base;
  if (!isObject(base) || !isObject(over)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v);
  return out;
}

module.exports = (yaml, root = ROOT) => {
  function read(kind, name, from) {
    if (typeof name !== 'string' || !NAME.test(name)) throw new Error(`${from}: ${kind === 'hosts' ? 'host' : kind} is not set`);
    const file = path.join(root, kind, `${name}.yml`);
    if (!fs.existsSync(file)) throw new Error(`${from}: there is no targets/${kind}/${name}.yml`);
    const settings = yaml.load(fs.readFileSync(file, 'utf8'));
    if (!isObject(settings)) throw new Error(`targets/${kind}/${name}.yml is empty`);
    return settings;
  }

  function loadFile(name) {
    const label = `targets/database/${name}.yml`;
    const { slo, ...own } = read('database', name, label);
    if (typeof own.database !== 'string' || !DATABASE.test(own.database)) throw new Error(`${label}: database is not set`);
    const host = read('hosts', own.host, label);
    const lifecycle = read('lifecycle', host.lifecycle, `targets/hosts/${own.host}.yml`);
    if (lifecycle.name !== host.lifecycle) throw new Error(`targets/lifecycle/${host.lifecycle}.yml: name must be ${host.lifecycle}`);
    const settings = {
      ...own, ...merge(lifecycle.slo || {}, slo), lifecycle: lifecycle.name, os: host.os, infrastructure: host.infrastructure,
      monitor: { ...own.monitor, host: host.address },
      delivery: own.delivery && { ...own.delivery, environment: lifecycle.name },
    };
    return { server: own.host, database: own.database, file: path.join(root, 'database', `${name}.yml`), settings };
  }

  // One bad file must not stop the others, so problems are reported and skipped.
  function list(report = message => console.error(message)) {
    const found = [];
    for (const f of fs.readdirSync(path.join(root, 'database')).filter(x => x.endsWith('.yml')).sort()) {
      try {
        const target = loadFile(f.slice(0, -4));
        const same = found.find(t => t.server === target.server && t.database === target.database);
        if (same) throw new Error(`targets/database/${f} is the same database as ${path.basename(same.file)}`);
        found.push(target);
      } catch (e) { report(e.message); }
    }
    return found;
  }

  function load(server, database) {
    const reports = [], target = list(m => reports.push(m)).find(t => t.server === server && t.database === database);
    if (!target) throw new Error([`No file in targets/database has host ${server || '?'} and database ${database || '?'}`, ...reports].join('\n  - '));
    return target;
  }
  // Everything onboarded, for the UI. Includes environments and hosts with no databases.
  function inventory() {
    const problems = [], report = m => problems.push(m);
    const each = (kind, make) => fs.readdirSync(path.join(root, kind)).filter(f => f.endsWith('.yml')).sort().flatMap(f => {
      const name = f.slice(0, -4);
      try { return [make(name, read(kind, name, `targets/${kind}/${f}`))]; } catch (e) { report(e.message); return []; }
    });
    const lifecycles = each('lifecycle', (name, s) => ({ name, description: s.description || '', order: s.order ?? Infinity }))
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)).map(({ name, description }) => ({ name, description }));
    const hosts = each('hosts', (name, s) => {
      if (!lifecycles.some(l => l.name === s.lifecycle)) throw new Error(`targets/hosts/${name}.yml: there is no lifecycle named ${s.lifecycle || '(not set)'}`);
      return { name, lifecycle: s.lifecycle, os: s.os || '' };
    });
    const databases = list(report).map(t => ({ name: t.database, host: t.server, lifecycle: t.settings.lifecycle, engine: t.settings.engine || '', mode: t.settings.mode || '' }));
    return { lifecycles, hosts, databases, problems: [...new Set(problems)] };
  }
  return { list, load, inventory };
};
module.exports.merge = merge;
