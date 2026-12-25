// Scrubber: builds what the AI is allowed to see. Works from an allow list, so a
// field added to a capture later stays private until it's added here too.

// Removes comments and replaces every literal. Identifiers and $1 parameters stay.
function scrubSql(sql) {
  let out = '', i = 0;
  const s = String(sql);
  while (i < s.length) {
    const rest = s.slice(i);
    let m;
    if ((m = /^--[^\n]*/.exec(rest)) || (m = /^\/\*[\s\S]*?(\*\/|$)/.exec(rest))) out += ' ';
    else if ((m = /^"(?:[^"]|"")*"/.exec(rest)) || (m = /^\$\d+/.exec(rest)) || (m = /^[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/.exec(rest)) && !/^[eEbBxXnN]'|^[uU]&'/.test(rest)) out += m[0];
    else if ((m = /^[eE]'(?:[^'\\]|\\[\s\S]|'')*('|$)/.exec(rest)) || (m = /^(?:[bBxXnN]|[uU]&)?'(?:[^']|'')*('|$)/.exec(rest)) || (m = /^\$([A-Za-z_]\w*)?\$[\s\S]*?(\$\1\$|$)/.exec(rest))) out += "'?'";
    else if ((m = /^(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest))) out += '?';
    else { m = [rest[0]]; out += rest[0]; }
    i += m[0].length;
  }
  return out.replace(/[ \t]+/g, ' ').trim();
}

const NODE_FIELDS = ['Node Type', 'Relation Name', 'Schema', 'Alias', 'Index Name', 'Join Type', 'Strategy', 'Operation', 'Scan Direction', 'Startup Cost', 'Total Cost', 'Plan Rows', 'Plan Width', 'Workers Planned'];
const SQL_FIELDS = ['Filter', 'Index Cond', 'Recheck Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Sort Key', 'Group Key', 'Presorted Key'];
function scrubPlan(node) {
  const out = {};
  for (const f of NODE_FIELDS) if (node[f] !== undefined) out[f] = node[f];
  for (const f of SQL_FIELDS) if (node[f] !== undefined) out[f] = [].concat(node[f]).map(scrubSql);
  if (node.Plans) out.Plans = node.Plans.map(scrubPlan);
  return out;
}
const tablesIn = node => [...(node['Relation Name'] ? [`${node.Schema}.${node['Relation Name']}`] : []), ...(node.Plans || []).flatMap(tablesIn)];
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

function forAI(capture) {
  if (capture.engine !== 'postgres') throw new Error(`The scrubber doesn't support ${capture.engine} yet`);
  const plan = capture.plan.full && capture.plan.full.Plan;
  if (!plan) throw new Error('There is no plan to analyse');
  const names = new Set(tablesIn(plan)), here = o => names.has(`${o.schema}.${o.table}`);
  const bare = [...names].map(n => n.split('.')[1]);
  const run = q => pick(q, ['fingerprint', 'calls', 'totalMs', 'meanMs', 'maxMs', 'rows', 'blocksHit', 'blocksRead', 'tempBlocksWritten']);
  const result = {
    engine: 'postgres', version: capture.version,
    slowQuery: { text: scrubSql(capture.query.text), ...run(capture.query) },
    plan: scrubPlan(plan),
    settings: capture.settings.map(s => pick(s, ['name', 'setting', 'unit'])),
    tables: capture.tables.filter(t => t.kind !== 'i' && names.has(`${t.schema}.${t.name}`)).map(t => pick(t, ['schema', 'name', 'pages', 'tuples', 'bytes', 'seqScans', 'indexScans', 'deadTuples'])),
    columns: capture.columns.filter(here).map(c => pick(c, ['schema', 'table', 'name', 'type', 'notNull'])),
    indexes: capture.indexes.filter(here).map(i => ({ ...pick(i, ['schema', 'table', 'name', 'valid', 'scans']), definition: scrubSql(i.definition) })),
    columnStatistics: capture.columnStatistics.filter(here).map(c => pick(c, ['schema', 'table', 'column', 'null_frac', 'avg_width', 'n_distinct', 'correlation'])),
    otherQueries: capture.workload.filter(q => q.fingerprint !== capture.fingerprint && bare.some(t => new RegExp(`\\b${t.replace(/[^\w]/g, '\\$&')}\\b`, 'i').test(q.text)))
      .slice(0, 40).map(q => ({ text: scrubSql(q.text), ...run(q) })),
  };
  assertClean(result);
  return result;
}

// Last check before anything leaves: no quoted value may remain in any SQL.
function assertClean(value) {
  if (typeof value === 'string') {
    const withoutNames = value.replace(/"(?:[^"]|"")*"/g, '').replace(/'\?'/g, '');
    if (withoutNames.includes("'")) throw new Error('The scrubber left a literal value behind. Nothing was sent');
  } else if (value && typeof value === 'object') Object.values(value).forEach(assertClean);
}

module.exports = { scrubSql, scrubPlan, forAI, assertClean, tablesIn };
