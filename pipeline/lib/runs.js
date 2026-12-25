// Where runs and monitor state live. Kept outside the Jenkins workspace, because
// losing a run's Terraform state means losing track of its server.
const fs = require('fs');
const path = require('path');

const HOME = path.resolve(process.env.SHADOW_HOME || path.join(process.env.ProgramData || require('os').homedir(), 'shadow-pipeline'));
const RUNS = path.join(HOME, 'runs');
const RUN_ID = /^shadow-[a-z0-9-]+-\d{14}$/;

function dir(id) {
  if (!RUN_ID.test(id)) throw new Error(`Invalid run id: ${id}`);
  return path.join(RUNS, id);
}
function newId(database, now = new Date()) {
  const name = database.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30).replace(/-$/, '');
  for (let t = now.getTime(); ; t += 1000) {
    const id = `shadow-${name}-${new Date(t).toISOString().replace(/\D/g, '').slice(0, 14)}`;
    if (!fs.existsSync(path.join(RUNS, id))) return id;
  }
}
const save = run => writeJson(path.join(dir(run.id), 'run.json'), run);
const load = id => JSON.parse(fs.readFileSync(path.join(dir(id), 'run.json'), 'utf8'));
const list = () => (fs.existsSync(RUNS) ? fs.readdirSync(RUNS) : [])
  .filter(id => RUN_ID.test(id) && fs.existsSync(path.join(RUNS, id, 'run.json'))).map(load);

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}
function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

// Tuning runs in progress, for the limit on how many run at once. One that never
// finished, because the agent stopped, no longer counts after a day.
const tuning = () => {
  const folder = path.join(HOME, 'tuning');
  return (fs.existsSync(folder) ? fs.readdirSync(folder) : []).filter(f => f.endsWith('.json')).map(f => readJson(path.join(folder, f)))
    .filter(r => r.status === 'running' && Date.now() - Date.parse(r.started) < 24 * 3600000);
};

module.exports = { tuning, HOME, dir, newId, save, load, list, writeJson, readJson };
