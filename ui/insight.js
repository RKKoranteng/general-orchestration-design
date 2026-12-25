// Lists the queries that breached their SLO and how far each fix has got. It only reads
// what the pipeline saves on this computer: monitor/, tuning/ and deliveries/.
const fs = require('fs');
const path = require('path');
const runs = require('../pipeline/lib/runs');
const sample = require('./sample');

const HOUR = 3600000, KEEP_MS = 7 * 24 * HOUR; // finished ones stay for a week
const OPEN = { review: 'review', merged: 'deploying', deploying: 'deploying', checking: 'checking', rolling_back: 'rolling_back' };
// Why the monitor didn't start a run, in evaluate.js, and what the page says.
const WHY = {
  'mode is observe': 'This database is in observe mode, so breaches are only recorded',
  'maintenance window': 'Not tuned during a maintenance window',
  'most queries are slow, look at the host': 'Most queries are slow, so check the host first',
  'start_tuning is false': 'Tuning is turned off for this query',
  'blocked by a lock': 'It was waiting for a lock, so an index would not help',
  'in cooldown': 'It was tuned recently, so the next try has to wait',
  'max_concurrent_runs reached': 'Waiting for another tuning run to finish',
  'max_runs_per_day reached': "Today's limit on tuning runs was reached",
};

function readAll(folder) {
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter(f => f.endsWith('.json')).flatMap(f => {
    // One damaged file must not hide the others.
    try { return [runs.readJson(path.join(folder, f), null)].filter(Boolean); } catch (e) { console.error(`${f}: ${e.message}`); return []; }
  });
}
const latest = (list, field) => list.reduce((a, b) => (!a || b[field] > a[field] ? b : a), null);
const ms = iso => Date.parse(iso) || 0;

// Where a query stands. breach is what the monitor saved, run the last tuning run, and fix the last pull request.
function stand(breach, run, fix, now) {
  if (fix && (!run || run.pr || ms(fix.created) >= ms(run.started))) {
    const at = ms(fix.changed || fix.created), index = `Index ${fix.fix.name} on ${fix.fix.table}`;
    if (OPEN[fix.status]) {
      const detail = { review: `${index}${fix.testedPct ? `, ${Math.round(fix.testedPct)}% faster in testing` : ''}`, deploying: `${index}. The deploy job may ask for approval in Jenkins`, checking: `${index} is in place and being measured` }[OPEN[fix.status]] || `${index} didn't help enough`;
      return { status: OPEN[fix.status], at, detail, open: true };
    }
    const stillSlow = fix.status === 'done' && breach?.active && breach.judged > at;
    return { status: stillSlow ? 'improved' : fix.status, at, detail: fix.after ? `${index}. Now ${fix.after.gainPct >= 0 ? `${Math.round(fix.after.gainPct)}% faster` : `${Math.round(-fix.after.gainPct)}% slower`} in production` : index };
  }
  if (!run) return null;
  if (run.status === 'running' && now - ms(run.started) < 24 * HOUR) return { status: run.stage || 'building', at: ms(run.started), open: true };
  if (run.status === 'no_fix') return { status: 'no_fix', at: ms(run.finished), detail: run.reason };
  // The reason can quote a database error, so it stays in Jenkins.
  return { status: 'failed', at: ms(run.finished || run.started), detail: 'See the Query Tuning job in Jenkins' };
}

const ORDER = ['review', 'failed', 'rolled_back', 'rolling_back', 'removed', 'no_fix', 'improved', 'breached', 'rejected', 'queued', 'building', 'optimizing', 'deploying', 'checking', 'done'];

module.exports = (inventory, settings = process.env, now = Date.now()) => {
  const home = runs.homeFor(settings), tuning = readAll(path.join(home, 'tuning')), fixes = readAll(path.join(home, 'deliveries'));
  const found = new Map(), unchecked = [];
  let checked = 0;
  const entry = (host, database, fingerprint) => {
    const key = JSON.stringify([host, database, fingerprint]);
    if (!found.has(key)) found.set(key, { host, database, fingerprint, runs: [], fixes: [] });
    return found.get(key);
  };
  for (const d of inventory.databases) {
    let state = null;
    try { state = runs.readJson(path.join(home, 'monitor', `${d.host}_${d.name}.json`), null); } catch (e) { console.error(`${d.name} on ${d.host}: ${e.message}`); }
    checked = Math.max(checked, state?.checked || 0);
    if (now - (state?.checked || 0) > 15 * 60000) unchecked.push({ name: d.name, host: d.host });
    for (const [fingerprint, b] of Object.entries(state?.breached || {})) entry(d.host, d.name, fingerprint).breach = b;
  }
  for (const r of tuning) entry(r.server, r.database, r.fingerprint).runs.push(r);
  for (const f of fixes) entry(f.server, f.database, f.fingerprint).fixes.push(f);

  if (!checked && !found.size) return sample.insight();

  const queries = [...found.values()].flatMap(q => {
    const { breach } = q, run = latest(q.runs, 'started'), fix = latest(q.fixes, 'created');
    let at = stand(breach, run, fix, now);
    // A run asked for since the last one ended, or a new breach after it, matters more.
    if (breach?.active && !at?.open) {
      if (breach.started && breach.started > Math.max(run ? ms(run.started) : 0, fix ? ms(fix.created) : 0)) {
        at = { status: 'queued', at: breach.started, open: true, detail: now - breach.started > HOUR ? "It hasn't started after an hour. Check the Query Tuning job in Jenkins" : undefined };
      } else if (!at || breach.since > at.at) at = { status: 'breached', detail: WHY[breach.why] };
    }
    if (!at || !(breach?.active || at.open || now - at.at < KEEP_MS)) return [];
    const { open, ...where } = at, pr = fix && !['breached', 'queued', 'building', 'optimizing', 'no_fix', 'failed'].includes(at.status) ? (at.status === 'rolled_back' && fix.rollbackPr) || fix.pr : null;
    return [{
      host: q.host, database: q.database, fingerprint: q.fingerprint, lifecycle: inventory.databases.find(d => d.host === q.host && d.name === q.database)?.lifecycle || '',
      sql: breach?.sql || run?.sql || fix?.sql || '', targetMs: breach?.targetMs,
      meanMs: at.status === 'done' && fix.after ? fix.after.meanMs : breach?.meanMs ?? run?.meanMs ?? fix?.before?.meanMs,
      since: breach?.since || ms(run?.breachAt || fix?.breachAt) || undefined, ...where,
      pr: pr && /^https:\/\//.test(pr.url) ? { url: pr.url, number: pr.number } : undefined,
    }];
  });
  queries.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || (b.since || 0) - (a.since || 0));
  return { checked, unchecked, queries };
};
