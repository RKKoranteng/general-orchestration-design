// Replays production's workload on a shadow PostgreSQL, and builds test indexes there.
//
// pg_stat_statements keeps queries without their values, so values are taken from
// the shadow's own masked rows. All values for a table come from the same row, which
// keeps combinations realistic. Every statement runs in a transaction that is undone.
const { assertShadow, isExplainable } = require('../lib/common');

const quote = n => `"${n.replace(/"/g, '""')}"`;
const NAME = '(?:"[^"]+"|[A-Za-z_][\\w$]*)';
const plain = n => (n.startsWith('"') ? n.slice(1, -1) : n.toLowerCase());
const median = list => { const s = [...list].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

async function guard(db) { assertShadow((await db.query('SHOW cluster_name')).rows[0].cluster_name); }

// Finds which column each $n is compared with or written to.
function parameters(text, columns, searchPath = ['public']) {
  const sql = text.replace(/\s+/g, ' ');
  const count = Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1])));
  const tables = new Map(), order = [];
  const reserved = /^(where|on|set|join|left|right|inner|outer|full|cross|group|order|limit|values|using|natural|returning|as|select|for|having|union|offset|default)$/i;
  // A lookahead, so the comma in "SELECT a, b FROM t" doesn't use up the FROM.
  for (const m of sql.matchAll(new RegExp(`(?:\\b(?:from|join|update|into)\\s|,)(?=\\s*(?:only\\s+)?(?:(${NAME})\\.)?(${NAME})(?:\\s+(?:as\\s+)?(${NAME}))?)`, 'gi'))) {
    const name = plain(m[2]);
    const schemas = m[1] ? [plain(m[1])] : searchPath;
    const schema = schemas.find(s => columns.some(c => c.schema === s && c.table === name));
    if (!schema) continue;
    const table = { schema, table: name };
    order.push(table);
    tables.set(name, table);
    if (m[3] && !reserved.test(m[3])) tables.set(plain(m[3]), table);
  }
  const resolve = (alias, column) => {
    const name = plain(column), options = alias ? [tables.get(plain(alias))] : order;
    const table = options.find(t => t && columns.some(c => c.schema === t.schema && c.table === t.table && c.name === name));
    return table && { ...table, column: name };
  };
  const found = new Array(count).fill(null);
  const put = (n, value) => { if (value && !found[n - 1]) found[n - 1] = value; };
  const col = `(?:(${NAME})\\.)?(${NAME})(?:::[\\w ]+)?`;
  for (const m of sql.matchAll(/\blimit \$(\d+)/gi)) put(m[1], { value: 100 });
  for (const m of sql.matchAll(/\boffset \$(\d+)/gi)) put(m[1], { value: 0 });
  for (const m of sql.matchAll(new RegExp(`${col}\\s+between (?:symmetric )?\\$(\\d+)(?:::[\\w ]+)? and \\$(\\d+)`, 'gi'))) { put(m[3], resolve(m[1], m[2])); put(m[4], resolve(m[1], m[2])); }
  for (const m of sql.matchAll(new RegExp(`${col}\\s*(?:=|<>|!=)\\s*(?:any|all)\\s*\\(\\s*\\$(\\d+)`, 'gi'))) { const c = resolve(m[1], m[2]); put(m[3], c && { ...c, array: true }); }
  for (const m of sql.matchAll(new RegExp(`${col}\\s+(?:not )?in \\(([^()]*)\\)`, 'gi'))) for (const p of m[3].matchAll(/\$(\d+)/g)) put(p[1], resolve(m[1], m[2]));
  for (const m of sql.matchAll(new RegExp(`${col}\\s*(?:=|<>|!=|<=|>=|<|>|(?:not )?i?like)\\s*\\$(\\d+)`, 'gi'))) put(m[3], resolve(m[1], m[2]));
  for (const m of sql.matchAll(new RegExp(`\\$(\\d+)(?:::[\\w ]+)?\\s*(?:=|<>|!=|<=|>=|<|>)\\s*${col}`, 'gi'))) put(m[1], resolve(m[2], m[3]));
  const insert = new RegExp(`^\\s*insert into (?:${NAME}\\.)?${NAME}(?: as ${NAME})?\\s*\\(([^()]*)\\)\\s*(?:overriding \\w+ value )?values\\s*(.*)$`, 'i').exec(sql);
  if (insert) {
    const names = insert[1].split(',').map(s => s.trim());
    for (const row of insert[2].matchAll(/\(((?:[^()]|\([^()]*\))*)\)/g)) {
      row[1].split(/,(?![^(]*\))/).forEach((v, k) => { const p = /^\s*\$(\d+)(?:::[\w ]+)?\s*$/.exec(v); if (p && names[k]) { const c = resolve(null, names[k]); put(p[1], c && { ...c, insert: true }); } });
    }
  }
  return found;
}

async function sampleRows(db, cache, t, count) {
  const key = `${t.schema}.${t.table}`;
  if (!cache.has(key)) {
    const from = `${quote(t.schema)}.${quote(t.table)}`;
    const cols = (await db.query('SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped', [from])).rows.map(r => `${quote(r.attname)}::text`);
    const pages = Number((await db.query("SELECT pg_relation_size($1::regclass) / current_setting('block_size')::int AS n", [from])).rows[0].n);
    const sample = pages > 1000 ? `TABLESAMPLE SYSTEM (${Math.min(100, Math.max(0.0001, 20000 / pages)).toFixed(4)})` : '';
    let rows = (await db.query(`SELECT ${cols.join(', ')} FROM (SELECT * FROM ${from} ${sample} LIMIT 20000) s ORDER BY random() LIMIT ${count}`)).rows;
    if (!rows.length) rows = (await db.query(`SELECT ${cols.join(', ')} FROM ${from} LIMIT ${count}`)).rows;
    const unique = (await db.query('SELECT DISTINCT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = $1::regclass AND i.indisunique', [from])).rows.map(r => r.attname);
    cache.set(key, { rows, unique });
  }
  return cache.get(key);
}

const BY_TYPE = { boolean: 'true', interval: '1 day', date: 'today', 'timestamp with time zone': 'now', 'timestamp without time zone': 'now' };
function fresh(type) {
  if (/int|numeric/.test(type)) return String(type === 'smallint' ? 30000 + Math.floor(Math.random() * 2700) : 2000000000 + Math.floor(Math.random() * 147000000));
  if (type === 'uuid') return require('crypto').randomUUID();
  if (/char|text/.test(type)) return `r${require('crypto').randomBytes(5).toString('hex')}`;
  return null;
}

// Picks the statements to replay and gives each one several sets of values.
async function prepare(db, capture, { limit = 60, samples = 3 } = {}) {
  await guard(db);
  const path = (capture.query.searchPath || 'public').split(',').map(s => plain(s.trim())).filter(s => s !== '$user');
  await db.query("SELECT set_config('search_path', $1, false)", [path.map(quote).join(', ')]);
  const wanted = [capture.query, ...capture.workload.filter(q => q.fingerprint !== capture.fingerprint)].slice(0, limit)
    .filter(q => q.fingerprint === capture.fingerprint || (isExplainable(q.text) && !/\bpg_(stat|catalog|class|namespace|roles|database|locks|settings)|information_schema/i.test(q.text)));
  const cache = new Map(), statements = [], skipped = [];
  for (const q of wanted) {
    const base = { fingerprint: q.fingerprint, text: q.text, calls: q.calls, totalMs: q.totalMs };
    try {
      if (!isExplainable(q.text)) throw new Error('This kind of statement has no plan');
      await db.query(`PREPARE shadow_types AS ${q.text}`);
      const types = (await db.query("SELECT array(SELECT unnest(parameter_types)::text) AS t FROM pg_prepared_statements WHERE name = 'shadow_types'")).rows[0].t;
      await db.query('DEALLOCATE shadow_types');
      const params = parameters(q.text, capture.columns, path);
      const sets = [];
      for (let k = 0; k < samples; k++) {
        const values = [];
        for (const [i, p] of params.entries()) {
          if (p && 'value' in p) { values.push(p.value); continue; }
          if (!p) {
            if (!(types[i] in BY_TYPE)) throw new Error(`Can't tell what $${i + 1} is compared with`);
            values.push(BY_TYPE[types[i]]); continue;
          }
          const { rows, unique } = await sampleRows(db, cache, p, samples);
          if (!rows.length) throw new Error(`${p.table} is empty`);
          const value = rows[k % rows.length][p.column];
          values.push(p.insert && unique.includes(p.column) ? fresh(types[i]) ?? value : p.array ? [value] : value);
        }
        sets.push(values);
      }
      const distinct = params.length ? sets : sets.slice(0, 1);
      const statement = { ...base, sets: distinct };
      statement.write = (await time(db, statement, distinct[0])).write;
      statements.push(statement);
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      await db.query('DEALLOCATE ALL');
      skipped.push({ ...base, reason: e.message });
    }
  }
  const sum = list => list.reduce((n, q) => n + q.totalMs, 0);
  const all = sum(statements) + sum(skipped);
  return { statements, skipped, coverage: all ? (sum(statements) / all) * 100 : 0 };
}

async function time(db, statement, values) {
  await db.query('BEGIN');
  try {
    await db.query("SET LOCAL statement_timeout = '300s'");
    const plan = (await db.query(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.text}`, values)).rows[0]['QUERY PLAN'][0];
    const modifies = n => n['Node Type'] === 'ModifyTable' || (n.Plans || []).some(modifies);
    return { ms: plan['Execution Time'] + plan['Planning Time'], write: modifies(plan.Plan) };
  } finally { await db.query('ROLLBACK'); }
}

// Whole rounds, so a brief slowdown touches every query a little instead of one a lot.
// Quick queries vary most from run to run, so they are repeated more in each round.
async function replay(db, workload, runs = 5) {
  await guard(db);
  const plan = workload.statements.flatMap(s => s.sets.map(values => ({ s, values, times: [], repeat: 1 })));
  for (const p of plan) p.repeat = (await time(db, p.s, p.values)).ms < 20 ? 8 : 1; // also fills the caches
  for (let round = 0; round < runs; round++) {
    for (const p of plan) for (let k = 0; k < p.repeat; k++) p.times.push((await time(db, p.s, p.values)).ms);
  }
  return workload.statements.map(s => {
    const sets = plan.filter(p => p.s === s).map(p => measure(p.times));
    return { fingerprint: s.fingerprint, write: s.write, calls: s.calls, ms: sets.reduce((n, x) => n + x.ms, 0) / sets.length, noise: Math.hypot(...sets.map(x => x.noise)) / sets.length };
  });
}
// The median, and how far off it could be by chance (two standard errors).
function measure(times) {
  const ms = median(times), spread = 1.4826 * median(times.map(x => Math.abs(x - ms)));
  return { ms, noise: (2 * 1.2533 * spread) / Math.sqrt(times.length) };
}

async function applyFix(db, fix) {
  await guard(db);
  const start = Date.now();
  await db.query(fix.test);
  const { rows } = await db.query('SELECT pg_relation_size($1::regclass)::float8 AS bytes', [`${quote(fix.schema)}.${quote(fix.name)}`]);
  return { buildMs: Date.now() - start, bytes: rows[0].bytes };
}
async function removeFix(db, fix) {
  await guard(db);
  await db.query(`DROP INDEX IF EXISTS ${quote(fix.schema)}.${quote(fix.name)}`);
}

module.exports = { prepare, replay, applyFix, removeFix, parameters };
