// Guardrails: the only path from an AI idea to SQL. Each idea is checked against the
// captured schema, and the statement is written here from the checked parts.
const crypto = require('crypto');

const quote = name => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`);
const key = c => JSON.stringify([c.schema, c.table, c.method, c.columns.map(x => [x.name, !!x.descending]), [...c.include].sort(), [...c.not_null].sort()]);

function check(candidate, capture, { tried = [], maxColumns = 5 } = {}) {
  const c = candidate || {}, no = reason => ({ ok: false, reason });
  if (typeof c.schema !== 'string' || typeof c.table !== 'string' || !Array.isArray(c.columns) || !Array.isArray(c.include) || !Array.isArray(c.not_null)) return no('The idea is incomplete');
  if (!['btree', 'gin', 'brin'].includes(c.method)) return no(`Index type ${c.method} isn't allowed`);
  const table = capture.tables.find(t => t.schema === c.schema && t.name === c.table && ['r', 'm'].includes(t.kind));
  if (!table) return no(`${c.schema}.${c.table} isn't an ordinary table in this database`);
  const known = new Set(capture.columns.filter(x => x.schema === c.schema && x.table === c.table).map(x => x.name));
  const names = c.columns.map(x => x && x.name), all = [...names, ...c.include, ...c.not_null];
  const unknown = all.find(n => !known.has(n));
  if (unknown !== undefined) return no(`${c.table} has no column ${unknown}`);
  if (!names.length) return no('The index has no columns');
  if (new Set([...names, ...c.include]).size !== names.length + c.include.length) return no('A column is listed twice');
  if (names.length + c.include.length > maxColumns) return no(`The index has more than ${maxColumns} columns`);
  if (c.method !== 'btree' && (c.include.length || c.columns.some(x => x.descending))) return no(`${c.method} indexes can't have included or descending columns`);
  if (tried.includes(key(c))) return no('This index was already tried');

  // An index that starts with the same columns already does this job, unless the new
  // one adds stored columns.
  const covered = capture.indexes.find(i => i.schema === c.schema && i.table === c.table && i.valid && i.method === c.method && !i.predicate
    && names.every((n, k) => i.columns[k] === quote(n)) && c.include.every(n => [...i.columns, ...(i.include || [])].includes(quote(n)))
    && !c.columns.some(x => x.descending));
  if (covered) return no(`The existing index ${covered.name} already covers this`);

  const taken = new Set(capture.indexes.map(i => i.name));
  const hash = crypto.createHash('sha256').update(key(c)).digest('hex').slice(0, 6);
  let name = ['idx', c.table, ...names].join('_').toLowerCase().replace(/[^a-z0-9_]+/g, '_');
  if (name.length > 63 || taken.has(name)) name = `${name.slice(0, 56)}_${hash}`;
  const body = `ON ${quote(c.schema)}.${quote(c.table)} USING ${c.method} (${c.columns.map(x => quote(x.name) + (x.descending ? ' DESC' : '')).join(', ')})`
    + (c.include.length ? ` INCLUDE (${c.include.map(quote).join(', ')})` : '')
    + (c.not_null.length ? ` WHERE ${c.not_null.map(n => `${quote(n)} IS NOT NULL`).join(' AND ')}` : '');
  return {
    ok: true,
    fix: {
      key: key(c), name, schema: c.schema, table: c.table, reason: String(c.reason || ''),
      test: `CREATE INDEX ${name} ${body}`,
      deploy: `CREATE INDEX CONCURRENTLY ${name} ${body}`,
      rollback: `DROP INDEX CONCURRENTLY ${quote(c.schema)}.${name}`,
    },
  };
}

module.exports = { check, quote };
