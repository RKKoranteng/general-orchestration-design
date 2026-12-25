// Oracle 19c or later. The fingerprint is the SQL_ID.
// Reads only V$ and DBA_ views that need no Diagnostics or Tuning Pack licence. Keep
// AWR and ASH (DBA_HIST_*, V$ACTIVE_SESSION_HISTORY) and DBMS_SQLTUNE out of this file.
const { assertShadow, applyEach, isExplainable } = require('../lib/common');

// Settings that change plans. Memory targets are captured to compare but never
// applied, because the shadow server may have less memory.
const SETTINGS = `
  SELECT name AS "name", value AS "value", isdefault AS "isDefault", issys_modifiable AS "modifiable" FROM v$system_parameter
  WHERE name LIKE 'optimizer%' OR name LIKE '\\_optimizer%' ESCAPE '\\' OR name IN (
    'cursor_sharing', 'db_file_multiblock_read_count', 'star_transformation_enabled', 'query_rewrite_enabled', 'query_rewrite_integrity', 'statistics_level',
    'workarea_size_policy', 'parallel_degree_policy', 'parallel_degree_limit', 'parallel_max_servers', 'compatible', 'pga_aggregate_target', 'sga_target', 'db_cache_size')
  ORDER BY name`;
const NEVER_APPLY = ['compatible', 'pga_aggregate_target', 'sga_target', 'db_cache_size', 'parallel_max_servers'];

async function connect(o) {
  const oracledb = require('oracledb');
  oracledb.fetchAsString = [oracledb.CLOB];
  oracledb.fetchAsBuffer = [oracledb.BLOB];
  return oracledb.getConnection({ user: o.user, password: o.password, connectString: `${o.host}:${o.port || 1521}/${o.database}` });
}
const close = db => db.close();
const rows = async (db, sql, binds = {}) => (await db.execute(sql, binds, { outFormat: require('oracledb').OUT_FORMAT_OBJECT })).rows;

const STATEMENTS = `
  SELECT sql_id AS "fingerprint", plan_hash_value AS "planHash", executions AS "calls", elapsed_time / 1000 AS "totalMs", cpu_time / 1000 AS "cpuMs",
         elapsed_time / 1000 / greatest(executions, 1) AS "meanMs", buffer_gets AS "bufferGets", disk_reads AS "diskReads", rows_processed AS "rows", user_io_wait_time / 1000 AS "ioWaitMs"
  FROM v$sqlstats`;

// Production's plan hash comes from the plan that ran. On the shadow, EXPLAIN PLAN
// gives one without running the query, but it doesn't see bind values, so a
// mismatch there should be confirmed with a real execution.
async function plan(db, capture) {
  const text = capture.sensitive.sqlText;
  if (!isExplainable(text)) return { shape: null, reason: 'This kind of statement has no plan' };
  try {
    await db.execute(`ALTER SESSION SET CURRENT_SCHEMA = "${capture.query.schema.replace(/"/g, '')}"`);
    await db.execute(`EXPLAIN PLAN SET STATEMENT_ID = 'shadow' FOR ${text}`);
    const lines = (await rows(db, `SELECT plan_table_output AS "line" FROM TABLE(dbms_xplan.display('PLAN_TABLE', 'shadow', 'TYPICAL'))`)).map(r => r.line);
    const hash = /Plan hash value:\s*(\d+)/.exec(lines.join('\n'));
    return { shape: hash && hash[1], full: lines };
  } catch (e) { return { shape: null, reason: `EXPLAIN PLAN failed: ${e.message}` }; } finally { await db.rollback(); }
}

async function capture(db, fingerprint) {
  await db.execute('SET TRANSACTION READ ONLY');
  const [query] = await rows(db, `${STATEMENTS} WHERE sql_id = :id ORDER BY elapsed_time DESC FETCH FIRST 1 ROW ONLY`, { id: fingerprint });
  // The child cursor that used the most time, since one SQL_ID can have several plans.
  const [cursor] = await rows(db, `
    SELECT sql_fulltext AS "text", parsing_schema_name AS "schema", module AS "module", child_number AS "child", plan_hash_value AS "planHash",
           sql_profile AS "profile", sql_plan_baseline AS "baseline", is_bind_sensitive AS "bindSensitive"
    FROM v$sql WHERE sql_id = :id ORDER BY elapsed_time DESC FETCH FIRST 1 ROW ONLY`, { id: fingerprint });
  if (!query || !cursor) throw new Error(`${fingerprint} is no longer in the shared pool`);
  const { text, ...details } = cursor;
  Object.assign(query, details);

  const child = { id: fingerprint, child: cursor.child };
  const steps = await rows(db, `
    SELECT id AS "id", parent_id AS "parent", operation AS "operation", options AS "options", object_owner AS "owner", object_name AS "object", object_type AS "objectType",
           cost AS "cost", cardinality AS "cardinality" FROM v$sql_plan WHERE sql_id = :id AND child_number = :child ORDER BY id`, child);
  // Predicates can hold literal values, so they stay with the sensitive data.
  const predicates = await rows(db, `
    SELECT id AS "id", access_predicates AS "access", filter_predicates AS "filter" FROM v$sql_plan
    WHERE sql_id = :id AND child_number = :child AND (access_predicates IS NOT NULL OR filter_predicates IS NOT NULL) ORDER BY id`, child);

  // The tables in the plan, including those only reached through an index.
  const inPlan = `(SELECT object_owner, object_name FROM v$sql_plan WHERE sql_id = :id AND object_type LIKE 'TABLE%'
     UNION SELECT i.table_owner, i.table_name FROM dba_indexes i JOIN v$sql_plan p ON p.object_owner = i.owner AND p.object_name = i.index_name WHERE p.sql_id = :id)`;
  const only = { id: fingerprint };
  const captured = {
    version: (await rows(db, 'SELECT version_full AS "v" FROM product_component_version FETCH FIRST 1 ROW ONLY'))[0].v,
    query, warnings: [],
    plan: { shape: String(cursor.planHash), full: steps },
    settings: await rows(db, SETTINGS),
    // What differed from the defaults for this query, including ALTER SESSION.
    queryEnvironment: await rows(db, `SELECT name AS "name", value AS "value" FROM v$sql_optimizer_env WHERE sql_id = :id AND child_number = :child AND isdefault = 'NO'`, child),
    systemStatistics: await rows(db, `SELECT pname AS "name", pval1 AS "value" FROM sys.aux_stats$ WHERE sname = 'SYSSTATS_MAIN' AND pval1 IS NOT NULL`),
    tableStatistics: await rows(db, `
      SELECT owner AS "owner", table_name AS "table", num_rows AS "numRows", blocks AS "blocks", avg_row_len AS "avgRowLength", sample_size AS "sampleSize", last_analyzed AS "lastAnalyzed", stale_stats AS "stale", stattype_locked AS "locked"
      FROM dba_tab_statistics WHERE object_type = 'TABLE' AND (owner, table_name) IN ${inPlan}`, only),
    indexStatistics: await rows(db, `
      SELECT owner AS "owner", index_name AS "index", table_name AS "table", num_rows AS "numRows", leaf_blocks AS "leafBlocks", distinct_keys AS "distinctKeys",
             avg_leaf_blocks_per_key AS "leafPerKey", avg_data_blocks_per_key AS "dataPerKey", clustering_factor AS "clusteringFactor", blevel AS "blevel"
      FROM dba_ind_statistics WHERE object_type = 'INDEX' AND (table_owner, table_name) IN ${inPlan}`, only),
    columnStatistics: await rows(db, `
      SELECT owner AS "owner", table_name AS "table", column_name AS "column", num_distinct AS "distinct", density AS "density", num_nulls AS "nulls", avg_col_len AS "avgLength", histogram AS "histogram", num_buckets AS "buckets"
      FROM dba_tab_col_statistics WHERE (owner, table_name) IN ${inPlan}`, only),
    objects: [],
    workload: await rows(db, `${STATEMENTS} ORDER BY elapsed_time DESC FETCH FIRST 200 ROWS ONLY`),
    sensitive: {
      sqlText: text, predicates,
      binds: await rows(db, `SELECT position AS "position", name AS "name", datatype_string AS "type", value_string AS "value", last_captured AS "capturedAt" FROM v$sql_bind_capture WHERE sql_id = :id AND child_number = :child ORDER BY position`, child),
    },
  };
  for (const t of captured.tableStatistics) {
    try {
      const [ddl] = await rows(db, `SELECT dbms_metadata.get_ddl('TABLE', :name, :owner) AS "ddl" FROM dual`, { name: t.table, owner: t.owner });
      captured.objects.push({ owner: t.owner, name: t.table, definition: ddl.ddl });
    } catch (e) { captured.warnings.push(`No definition for ${t.owner}.${t.table}: ${e.message}`); }
  }
  for (const i of captured.indexStatistics) {
    try {
      const [ddl] = await rows(db, `SELECT dbms_metadata.get_ddl('INDEX', :name, :owner) AS "ddl" FROM dual`, { name: i.index, owner: i.owner });
      captured.objects.push({ owner: i.owner, name: i.index, definition: ddl.ddl });
    } catch (e) { captured.warnings.push(`No definition for ${i.owner}.${i.index}: ${e.message}`); }
  }
  await db.rollback();
  return captured;
}

async function apply(db, capture, { statistics = false } = {}) {
  assertShadow((await rows(db, 'SELECT host_name AS "host" FROM v$instance'))[0].host);
  const result = { warnings: [] };
  const version = (await rows(db, 'SELECT version_full AS "v" FROM product_component_version FETCH FIRST 1 ROW ONLY'))[0].v;
  if (version !== capture.version) result.warnings.push(`Production is version ${capture.version}, this server is ${version}`);

  const current = Object.fromEntries((await rows(db, SETTINGS)).map(s => [s.name, s.value]));
  const changes = capture.settings.filter(s => /^[a-z0-9_]+$/.test(s.name) && !NEVER_APPLY.includes(s.name) && s.value !== null && current[s.name] !== s.value);
  result.settings = await applyEach(changes, s => s.name, s => {
    const scope = s.modifiable === 'FALSE' ? 'SPFILE' : s.modifiable === 'DEFERRED' ? 'BOTH DEFERRED' : 'BOTH';
    if (s.modifiable === 'FALSE') result.warnings.push(`${s.name} needs a restart`);
    return db.execute(`ALTER SYSTEM SET "${s.name}" = '${s.value.replace(/'/g, "''")}' ${scope === 'BOTH DEFERRED' ? 'DEFERRED SCOPE = BOTH' : `SCOPE = ${scope}`}`);
  });
  if (capture.queryEnvironment.length) result.warnings.push(`Production ran this query with its own optimizer settings: ${capture.queryEnvironment.map(e => `${e.name}=${e.value}`).join(', ')}`);

  // System statistics describe production's CPU and disks, which cost estimates use.
  result.systemStatistics = await applyEach(capture.systemStatistics, s => s.name, s =>
    db.execute('BEGIN dbms_stats.set_system_stats(:name, :value); END;', { name: s.name, value: s.value }));
  if (!statistics) return result;

  // Sizes only. Histograms and column values come with the restored backup, or
  // with DBMS_STATS.EXPORT_SCHEMA_STATS as described in the README.
  result.tableStatistics = await applyEach(capture.tableStatistics.filter(t => t.numRows !== null), t => `${t.owner}.${t.table}`, t => db.execute(
    `BEGIN dbms_stats.set_table_stats(ownname => :owner, tabname => :name, numrows => :r, numblks => :b, avgrlen => :l, no_invalidate => FALSE, force => TRUE); END;`,
    { owner: t.owner, name: t.table, r: t.numRows, b: t.blocks, l: t.avgRowLength }));
  result.indexStatistics = await applyEach(capture.indexStatistics.filter(i => i.numRows !== null), i => `${i.owner}.${i.index}`, i => db.execute(
    `BEGIN dbms_stats.set_index_stats(ownname => :owner, indname => :name, numrows => :r, numlblks => :l, numdist => :d, avglblk => :lk, avgdblk => :dk, clstfct => :c, indlevel => :v, no_invalidate => FALSE, force => TRUE); END;`,
    { owner: i.owner, name: i.index, r: i.numRows, l: i.leafBlocks, d: i.distinctKeys, lk: i.leafPerKey, dk: i.dataPerKey, c: i.clusteringFactor, v: i.blevel }));
  return result;
}

module.exports = { connect, close, capture, apply, plan };
