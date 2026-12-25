// Regression gate: compares the replay before and after a fix. The numbers decide,
// not the AI.
//
// before, after: [{ fingerprint, write, calls, ms, noise }], noise being how far off ms
// could be by chance
const pct = (from, to) => (from > 0 ? ((to - from) / from) * 100 : 0);

function judge({ before, after, target, coverage, rules }) {
  const floor = rules.noise_floor_ms ?? 0.05, minCoverage = rules.min_workload_coverage_pct ?? 80;
  const later = new Map(after.map(q => [q.fingerprint, q]));
  const rows = before.map(b => {
    const a = later.get(b.fingerprint);
    return { fingerprint: b.fingerprint, write: b.write, calls: b.calls, beforeMs: b.ms, afterMs: a && a.ms, noiseMs: Math.max(floor, Math.hypot(b.noise || 0, (a && a.noise) || 0)), changePct: a ? pct(b.ms, a.ms) : null };
  });
  const reasons = [];
  if (rows.some(r => r.afterMs === undefined)) reasons.push('Some queries failed after the change');
  const complete = rows.filter(r => r.afterMs !== undefined);
  const slow = complete.find(r => r.fingerprint === target);
  if (!slow) reasons.push('The slow query could not be replayed');
  else if (-slow.changePct < rules.min_target_improvement_pct) reasons.push(`The slow query improved by ${(-slow.changePct).toFixed(1)}%, and needs ${rules.min_target_improvement_pct}%`);

  // A change smaller than the noise can't be told apart from chance. But if the noise
  // could hide a slowdown past the limit, the test proved nothing about that query.
  const settle = r => (Math.abs(r.afterMs - r.beforeMs) < r.noiseMs ? r.beforeMs : r.afterMs);
  for (const r of complete) {
    if (r.noiseMs > floor && r.noiseMs > r.beforeMs * 0.5) reasons.push(`Query ${r.fingerprint} varied too much to judge`);
  }
  for (const r of complete) {
    if (settle(r) !== r.beforeMs && r.changePct > rules.max_query_regression_pct) reasons.push(`Query ${r.fingerprint} got ${r.changePct.toFixed(1)}% slower, the limit is ${rules.max_query_regression_pct}%`);
  }
  const total = (list, ms) => list.reduce((sum, r) => sum + r.calls * ms(r), 0);
  const totalPct = pct(total(complete, r => r.beforeMs), total(complete, settle));
  if (totalPct > rules.max_total_workload_regression_pct) reasons.push(`The whole workload got ${totalPct.toFixed(1)}% slower, the limit is ${rules.max_total_workload_regression_pct}%`);
  const writes = complete.filter(r => r.write);
  const writePct = pct(total(writes, r => r.beforeMs), total(writes, settle));
  if (writePct > rules.max_write_slowdown_pct) reasons.push(`Writes got ${writePct.toFixed(1)}% slower, the limit is ${rules.max_write_slowdown_pct}%`);
  if (coverage < minCoverage) reasons.push(`Only ${coverage.toFixed(0)}% of the workload could be replayed, and ${minCoverage}% is needed`);
  return { pass: reasons.length === 0, reasons, targetPct: slow ? slow.changePct : null, totalPct, writePct, coverage, queries: rows };
}

module.exports = { judge };
