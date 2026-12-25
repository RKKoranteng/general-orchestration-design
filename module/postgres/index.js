// PostgreSQL 14 or later. The fingerprint is pg_stat_statements.queryid.
const { assertShadow, applyEach, isExplainable } = require('../lib/common');

const SCHEMAS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`;

// Settings that change plans. shared_buffers is left out: the shadow server may
// have less memory, and the planner uses effective_cache_size instead.
const SETTINGS = `
  SELECT name, setting, unit FROM pg_settings
  WHERE category LIKE 'Query Tuning%'
     OR name IN ('work_mem', 'hash_mem_multiplier', 'effective_io_concurrency', 'default_statistics_target')
  ORDER BY name`;

async function connect(o) {
  const { Client } = require('pg');
  const db = new Client({ host: o.host, port: o.port || 5432, database: o.database, user: o.user, password: o.password, ssl: o.ssl || false, connectionTimeoutMillis: 10000, application_name: 'shadow-capture' });
  // Without this, losing the connection between queries would end the process before
  // it could clean up. The next query still fails as usual.
  db.on('error', () => {});
  await db.connect();
  return db;
}
const close = db => db.end();
const rows = async (db, sql, args) => (await db.query(sql, args)).rows;

// The parts of a plan that define it, without costs or row estimates.
const shape = node => ({
  node: node['Node Type'], relation: node['Relation Name'], index: node['Index Name'], join: node['Join Type'],
  strategy: node.Strategy, children: (node.Plans || []).map(shape),
});

async function plan(db, capture) {
  const version = Number((await rows(db, 'SHOW server_version_num'))[0].server_version_num);
  if (version < 160000) return { shape: null, reason: 'Plans for normalized queries need PostgreSQL 16 or later' };
  if (!isExplainable(capture.query.text)) return { shape: null, reason: 'This kind of statement has no plan' };
  // Not ANALYZE, so the query itself never runs.
  await db.query('SAVEPOINT plan').catch(() => {});
  try {
    if (capture.query.searchPath) await db.query(`SELECT set_config('search_path', $1, false)`, [capture.query.searchPath]);
    const full = (await rows(db, `EXPLAIN (GENERIC_PLAN, VERBOSE, SETTINGS, FORMAT JSON) ${capture.query.text}`))[0]['QUERY PLAN'][0];
    return { shape: JSON.stringify(shape(full.Plan)), full };
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT plan').catch(() => {});
    return { shape: null, reason: `EXPLAIN failed: ${e.message}` };
  }
}

async function capture(db, fingerprint) {
  await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await db.query("SET LOCAL statement_timeout = '60s'; SET LOCAL lock_timeout = '2s'");
    const version = Number((await rows(db, 'SHOW server_version_num'))[0].server_version_num);
    const statements = `
      SELECT s.queryid::text AS fingerprint, r.rolname AS "user", s.query AS text, s.calls::float8 AS calls, s.total_exec_time AS "totalMs",
             s.mean_exec_time AS "meanMs", s.max_exec_time AS "maxMs", s.stddev_exec_time AS "stddevMs", s.rows::float8 AS rows,
             s.shared_blks_hit::float8 AS "blocksHit", s.shared_blks_read::float8 AS "blocksRead", s.temp_blks_written::float8 AS "tempBlocksWritten"
      FROM pg_stat_statements s JOIN pg_roles r ON r.oid = s.userid
      WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    const [query] = await rows(db, `${statements} AND s.queryid = $1::bigint ORDER BY s.total_exec_time DESC LIMIT 1`, [fingerprint]);
    if (!query) throw new Error(`${fingerprint} is not in pg_stat_statements`);
    // Settings given to the application's role or database don't show in this session.
    const roleSettings = await rows(db, `
      SELECT coalesce(r.rolname, '') AS role, unnest(s.setconfig) AS setting FROM pg_db_role_setting s
      LEFT JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase
      WHERE (r.rolname IS NULL OR r.rolname = $1) AND (d.datname IS NULL OR d.datname = current_database())
      ORDER BY (s.setrole <> 0)::int + 2 * (s.setdatabase <> 0 AND s.setrole <> 0)::int`, [query.user]);
    const pathSetting = roleSettings.filter(s => s.setting.startsWith('search_path=')).pop();
    query.searchPath = pathSetting && pathSetting.setting.slice('search_path='.length);

    const captured = {
      version, query, warnings: [],
      settings: await rows(db, SETTINGS),
      roleSettings: roleSettings.map(s => s.setting).filter(s => !/^(search_path|application_name)=/.test(s)),
      tables: await rows(db, `
        SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.relpages AS pages, c.reltuples AS tuples, c.relallvisible AS "allVisible",
               pg_total_relation_size(c.oid)::float8 AS bytes, s.n_mod_since_analyze::float8 AS "changedSinceAnalyze", greatest(s.last_analyze, s.last_autoanalyze) AS "lastAnalyze",
               s.seq_scan::float8 AS "seqScans", s.idx_scan::float8 AS "indexScans", s.n_dead_tup::float8 AS "deadTuples"
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
        WHERE c.relkind IN ('r', 'm', 'i') AND ${SCHEMAS} ORDER BY 1, 2`),
      columns: await rows(db, `
        SELECT n.nspname AS schema, c.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull"
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'm') AND a.attnum > 0 AND NOT a.attisdropped AND ${SCHEMAS} ORDER BY 1, 2, a.attnum`),
      indexes: await rows(db, `
        SELECT n.nspname AS schema, t.relname AS "table", c.relname AS name, pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid,
               (SELECT amname FROM pg_am WHERE oid = c.relam) AS method, pg_get_expr(i.indpred, i.indrelid) IS NOT NULL AS predicate,
               ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true) FROM generate_series(1, i.indnkeyatts) k) AS columns,
               ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true) FROM generate_series(i.indnkeyatts + 1, i.indnatts) k) AS include, s.idx_scan::float8 AS scans
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
        LEFT JOIN pg_stat_user_indexes s ON s.indexrelid = i.indexrelid WHERE ${SCHEMAS} ORDER BY 1, 2, 3`),
      columnStatistics: await rows(db, `
        SELECT schemaname AS schema, tablename AS "table", attname AS "column", inherited, null_frac, avg_width, n_distinct, correlation
        FROM pg_stats n WHERE ${SCHEMAS.replace(/n\.nspname/g, 'n.schemaname')} ORDER BY 1, 2, 3`),
      workload: await rows(db, `${statements} ORDER BY s.total_exec_time DESC LIMIT 200`),
      sensitive: {
        // Real column values. Arrays of any type, so they travel as text.
        columnValues: await rows(db, `
          SELECT schemaname AS schema, tablename AS "table", attname AS "column", inherited, most_common_vals::text AS mcv, most_common_freqs::text AS mcf, histogram_bounds::text AS histogram
          FROM pg_stats n WHERE ${SCHEMAS.replace(/n\.nspname/g, 'n.schemaname')} ORDER BY 1, 2, 3`),
      },
    };
    captured.plan = await plan(db, captured);
    if (captured.plan.reason) captured.warnings.push(captured.plan.reason);
    if (!captured.columnStatistics.length) captured.warnings.push('No column statistics are visible. The login needs SELECT on the tables, for example through pg_read_all_data');
    return captured;
  } finally { await db.query('ROLLBACK'); }
}

async function apply(db, capture, { statistics = false, masked = [] } = {}) {
  // PostgreSQL can't report its host name, so the restore step sets cluster_name.
  assertShadow((await rows(db, 'SHOW cluster_name'))[0].cluster_name);
  const version = Number((await rows(db, 'SHOW server_version_num'))[0].server_version_num);
  const result = { warnings: [] };
  if (Math.floor(version / 10000) !== Math.floor(capture.version / 10000)) result.warnings.push(`Production is version ${capture.version}, this server is ${version}`);

  const current = Object.fromEntries((await rows(db, SETTINGS)).map(s => [s.name, s.setting]));
  const wanted = Object.fromEntries(capture.settings.map(s => [s.name, s.setting]));
  for (const s of capture.roleSettings) {
    const at = s.indexOf('=');
    if (s.slice(0, at) in wanted) wanted[s.slice(0, at)] = s.slice(at + 1);
  }
  const changes = Object.entries(wanted).filter(([name, value]) => /^[a-z_]+$/.test(name) && current[name] !== value);
  result.settings = await applyEach(changes, ([name]) => name, ([name, value]) => db.query(`ALTER SYSTEM SET ${name} = ${db.escapeLiteral(value)}`));
  await db.query('SELECT pg_reload_conf()');

  if (!statistics) return result;
  if (version < 180000) {
    result.warnings.push('Statistics can only be loaded into PostgreSQL 18 or later. On older versions, rely on the ones in the restored backup');
    return result;
  }
  const restored = async (sql, args) => { if (!(await rows(db, sql, args))[0].ok) throw new Error('rejected, see the server log'); };
  result.tableStatistics = await applyEach(capture.tables, t => `${t.schema}.${t.name}`, t => restored(`
    SELECT pg_restore_relation_stats('schemaname', $1::text, 'relname', $2::text, 'version', $3::int, 'relpages', $4::int, 'reltuples', $5::real, 'relallvisible', $6::int) AS ok`,
  [t.schema, t.name, capture.version, t.pages, t.tuples, t.allVisible]));
  // Masked columns keep the shadow's own statistics. Production's hold real values.
  const values = Object.fromEntries(capture.sensitive.columnValues.map(c => [`${c.schema}.${c.table}.${c.column}.${c.inherited}`, c]));
  const usable = capture.columnStatistics.filter(c => !masked.includes(`${c.schema}.${c.table}.${c.column}`));
  result.columnStatistics = await applyEach(usable, c => `${c.schema}.${c.table}.${c.column}`, c => {
    const v = values[`${c.schema}.${c.table}.${c.column}.${c.inherited}`] || {};
    const args = [c.schema, c.table, c.column, c.inherited, capture.version, c.null_frac, c.avg_width, c.n_distinct];
    let extra = '';
    const add = (name, type, value) => { if (value !== null && value !== undefined) { args.push(value); extra += `, '${name}', $${args.length}::${type}`; } };
    if (v.mcv && v.mcf) { add('most_common_vals', 'text', v.mcv); add('most_common_freqs', 'real[]', v.mcf); }
    add('histogram_bounds', 'text', v.histogram);
    add('correlation', 'real', c.correlation);
    return restored(`
      SELECT pg_restore_attribute_stats('schemaname', $1::text, 'relname', $2::text, 'attname', $3::text, 'inherited', $4::boolean, 'version', $5::int,
        'null_frac', $6::real, 'avg_width', $7::int, 'n_distinct', $8::real${extra}) AS ok`, args);
  });
  return result;
}

module.exports = { connect, close, capture, apply, plan };
