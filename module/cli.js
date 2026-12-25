// Captures a slow query's context from production, and applies it to a shadow database.
//
//   node module/cli.js capture --server S --database D --fingerprint F --out FOLDER
//   node module/cli.js apply   --server S --database D --in FOLDER --host SHADOW_HOST
//        [--statistics] [--masked schema.table.column,...]
//
// The engine and production address come from config/S/D_slo.yml. The login comes
// from DB_USER and DB_PASSWORD. Each engine's README lists the permissions it needs.
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const yaml = require('js-yaml');

const ENGINES = ['oracle', 'mysql', 'postgres', 'sqlserver'];
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function loadConfig(server, database) {
  if (!NAME.test(server || '') || !NAME.test(database || '')) throw new Error('--server and --database are required');
  const settings = yaml.load(fs.readFileSync(path.join(__dirname, '..', 'config', server, `${database}_slo.yml`), 'utf8'));
  if (!ENGINES.includes(settings.engine)) throw new Error(`Unknown engine: ${settings.engine}`);
  return settings;
}

async function using(engine, options, work) {
  const db = await engine.connect(options);
  try { return await work(db); } finally { await engine.close(db); }
}

// capture.json may hold customer values and goes only to the shadow server.
// capture.safe.json leaves those out, and is the one to send to the scrubber.
function write(folder, capture) {
  fs.mkdirSync(folder, { recursive: true });
  const { sensitive, ...safe } = capture;
  fs.writeFileSync(path.join(folder, 'capture.json'), JSON.stringify(capture, null, 2), { mode: 0o600 });
  fs.writeFileSync(path.join(folder, 'capture.safe.json'), JSON.stringify(safe, null, 2));
}

async function main() {
  const { values: v, positionals: [command] } = parseArgs({
    allowPositionals: true,
    options: {
      server: { type: 'string' }, database: { type: 'string' }, fingerprint: { type: 'string' }, out: { type: 'string' }, in: { type: 'string' },
      host: { type: 'string' }, port: { type: 'string' }, statistics: { type: 'boolean' }, masked: { type: 'string' },
    },
  });
  if (!['capture', 'apply'].includes(command)) throw new Error('Usage: node module/cli.js capture|apply');
  const settings = loadConfig(v.server, v.database), monitor = settings.monitor || {};
  const engine = require(`./${settings.engine}`);
  const host = command === 'capture' ? monitor.host : v.host;
  if (!host || host === 'CHANGE_ME') throw new Error(command === 'capture' ? 'monitor.host is not set in the SLO file' : '--host is required');
  const options = { host, port: Number(v.port || monitor.port) || undefined, database: v.database, user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: monitor.ssl };

  if (command === 'capture') {
    if (!v.fingerprint || !v.out) throw new Error('--fingerprint and --out are required');
    const capture = await using(engine, options, db => engine.capture(db, v.fingerprint));
    write(v.out, { engine: settings.engine, server: v.server, database: v.database, fingerprint: v.fingerprint, capturedAt: new Date().toISOString(), ...capture });
    (capture.warnings || []).forEach(w => console.error(`Warning: ${w}`));
    console.log(`Captured ${v.fingerprint} to ${v.out}`);
    return;
  }
  if (!v.in) throw new Error('--in is required');
  const capture = JSON.parse(fs.readFileSync(path.join(v.in, 'capture.json'), 'utf8'));
  if (capture.engine !== settings.engine || capture.database !== v.database) throw new Error('That capture is for a different engine or database');
  const masked = (v.masked || '').split(',').map(s => s.trim()).filter(Boolean);
  const result = await using(engine, options, db => engine.apply(db, capture, { statistics: !!v.statistics, masked }));
  // A new connection, so the plan uses the settings just applied.
  const plan = await using(engine, options, db => engine.plan(db, capture));
  result.planMatches = plan.shape && capture.plan.shape ? plan.shape === capture.plan.shape : null;
  if (result.planMatches === null) result.planNote = plan.reason || capture.plan.reason;
  fs.writeFileSync(path.join(v.in, 'apply.json'), JSON.stringify({ ...result, plan }, null, 2));
  console.log(JSON.stringify(result, null, 2));
  if (result.planMatches === false) throw new Error("The shadow database doesn't reproduce production's plan");
}

if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
