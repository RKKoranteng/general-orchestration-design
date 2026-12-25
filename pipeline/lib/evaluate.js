// Decides which queries breached their SLO and which breaches start a run.
// No I/O here, so every rule can be tested without a database.

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MIN = 60000, HOUR = 3600000;

// What pg_stat_statements knows about a query. It has no service, module or
// schema, so rules that use those can't match here.
const AVAILABLE = ['user'];

function tierFor(settings, query) {
  const override = (settings.overrides || []).find(o => String(o.fingerprint) === query.fingerprint);
  let name = override && override.tier;
  if (!name) {
    const rule = (settings.rules || []).find(r => {
      const keys = Object.keys(r.match || {});
      return keys.length > 0 && keys.every(k => AVAILABLE.includes(k) && [].concat(r.match[k]).includes(query[k]));
    });
    name = rule ? rule.tier : settings.default_tier;
  }
  const tier = (settings.tiers || {})[name];
  if (!tier) throw new Error(`Tier '${name}' is not defined`);
  return {
    ...settings.defaults, ...tier, ...override, name,
    target: { ...tier.target, ...(override && override.target) },
  };
}

const unmatchableRules = settings => (settings.rules || [])
  .filter(r => Object.keys(r.match || {}).some(k => !AVAILABLE.includes(k))).map(r => r.name);

function inMaintenance(windows, now) {
  return (windows || []).some(w => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: w.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(now).map(p => [p.type, p.value]));
    const time = `${parts.hour}:${parts.minute}`;
    if (w.start <= w.end) return w.days.includes(parts.weekday) && time >= w.start && time < w.end;
    // Runs past midnight: the early hours belong to the day before.
    const yesterday = DAYS[(DAYS.indexOf(parts.weekday) + 6) % 7];
    return (w.days.includes(parts.weekday) && time >= w.start) || (w.days.includes(yesterday) && time < w.end);
  });
}

// rows:  [{ fingerprint, user, calls, totalMs }], counters since the last stats reset
// state: what this function returned last time ({} the first time)
function evaluate({ settings, rows, state = {}, now = new Date(), activeRuns = 0, blocked = [] }) {
  const t = now.getTime(), trigger = settings.trigger || {};
  const queries = {}, breaches = [], log = [];
  let judged = 0, breachedNow = 0, noTarget = 0;

  for (const row of rows) {
    const key = `${row.fingerprint}|${row.user}`;
    const tier = tierFor(settings, row);
    if (tier.target.type !== 'latency') { if (tier.target.type !== 'none') noTarget++; continue; }

    const fresh = { t, calls: row.calls, totalMs: row.totalMs };
    const prev = (state.queries || {})[key];
    const windowMs = tier.window_min * MIN;
    const elapsed = prev ? t - prev.start.t : 0;
    // First sight, statistics reset, or a gap in monitoring: begin a new window.
    if (!prev || row.calls < prev.start.calls || elapsed > 2 * windowMs) {
      queries[key] = { start: fresh, count: 0 };
      continue;
    }
    if (elapsed < windowMs) { queries[key] = prev; continue; }

    const calls = row.calls - prev.start.calls;
    if (calls < tier.min_executions) { queries[key] = { start: fresh, count: 0 }; continue; }
    judged++;
    const totalMs = row.totalMs - prev.start.totalMs;
    const meanMs = totalMs / calls;
    // Averages only: a mean above the p95 target is a clear breach, but a slow
    // tail with a healthy mean is missed.
    if (meanMs <= tier.target.p95_ms) { queries[key] = { start: fresh, count: 0 }; continue; }
    breachedNow++;
    const count = prev.count + 1, since = prev.count ? prev.since : prev.start.t;
    queries[key] = { start: fresh, count, since };
    log.push(`${row.fingerprint} (${tier.name}): mean ${meanMs.toFixed(1)} ms, target ${tier.target.p95_ms} ms, window ${count}`);
    if (count >= (trigger.consecutive_breaches || 1)) {
      breaches.push({ fingerprint: row.fingerprint, tier: tier.name, targetMs: tier.target.p95_ms, priority: tier.priority ?? 99, totalMs, meanMs, since, cooldown: tier.cooldown_hours, startTuning: tier.start_tuning !== false });
    }
  }
  if (noTarget) log.push(`${noTarget} queries not judged: baseline and deadline targets aren't supported yet`);

  const recent = (state.triggers || []).filter(x => t - x.t < Math.max(24, ...breaches.map(b => b.cooldown || 0)) * HOUR);
  const skip = trigger.skip_when || [];
  const start = [];
  let blocker = null;
  if (settings.mode !== 'active') blocker = 'mode is observe';
  else if (skip.includes('maintenance_window') && inMaintenance(trigger.maintenance_windows, now)) blocker = 'maintenance window';
  else if (skip.includes('system_wide_slowdown') && judged >= 5 && breachedNow / judged > 0.5) blocker = 'most queries are slow, look at the host';

  // What the Insight page shows. Kept after a query recovers, because its fix may still be waiting.
  const breached = Object.fromEntries(Object.entries(state.breached || {}).filter(([, b]) => t - b.judged < 30 * 24 * HOUR));
  const note = (b, more) => {
    if ((breached[b.fingerprint] || {}).judged === t) return; // the same query from another user, already noted
    breached[b.fingerprint] = { ...breached[b.fingerprint], tier: b.tier, targetMs: b.targetMs, meanMs: b.meanMs, since: b.since, judged: t, ...more };
  };

  breaches.sort((a, b) => a.priority - b.priority || b.totalMs - a.totalMs);
  for (const b of breaches) {
    const today = recent.filter(x => t - x.t < 24 * HOUR).length;
    let why = blocker;
    if (!why && !b.startTuning) why = 'start_tuning is false';
    if (!why && skip.includes('query_blocked_by_lock') && blocked.includes(b.fingerprint)) why = 'blocked by a lock';
    if (!why && recent.some(x => x.fingerprint === b.fingerprint && t - x.t < b.cooldown * HOUR)) why = 'in cooldown';
    if (!why && activeRuns + start.length >= trigger.max_concurrent_runs) why = 'max_concurrent_runs reached';
    if (!why && today >= trigger.max_runs_per_day) why = 'max_runs_per_day reached';
    note(b, why ? { why } : { why: '', started: t });
    if (why) { log.push(`${b.fingerprint}: breach, no run started (${why})`); continue; }
    recent.push({ fingerprint: b.fingerprint, t });
    start.push({ fingerprint: b.fingerprint, tier: b.tier, breachAt: new Date(b.since).toISOString(), meanMs: Number(b.meanMs.toFixed(3)) });
    log.push(`${b.fingerprint}: breach, starting a run`);
  }
  const slow = new Set(Object.entries(queries).filter(([, q]) => q.count >= (trigger.consecutive_breaches || 1)).map(([key]) => key.split('|')[0]));
  for (const [fingerprint, b] of Object.entries(breached)) b.active = slow.has(fingerprint);
  return { state: { checked: t, queries, triggers: recent, breached }, start, log };
}

module.exports = { evaluate, tierFor, inMaintenance, unmatchableRules };
