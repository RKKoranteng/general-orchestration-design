// MySQL 8.0.31 or later. The fingerprint is the DIGEST in
// performance_schema.events_statements_summary_by_digest.
const { assertShadow, applyEach, isExplainable } = require('../lib/common');

// Settings that change plans. innodb_buffer_pool_size is captured to compare but
// never applied, because the shadow server may have less memory.
const SETTINGS = `
  SELECT VARIABLE_NAME AS name, VARIABLE_VALUE AS value FROM performance_schema.global_variables
  WHERE VARIABLE_NAME LIKE 'optimizer\\_%' OR VARIABLE_NAME LIKE 'innodb\\_stats\\_%' OR VARIABLE_NAME IN (
    'eq_range_index_dive_limit', 'range_optimizer_max_mem_size', 'join_buffer_size', 'sort_buffer_size', 'read_rnd_buffer_size', 'tmp_table_size',
    'max_heap_table_size', 'internal_tmp_mem_storage_engine', 'histogram_generation_max_mem_size', 'sql_mode', 'innodb_buffer_pool_size')
  ORDER BY 1`;
const NEVER_APPLY = ['innodb_buffer_pool_size', 'optimizer_trace', 'optimizer_trace_features', 'optimizer_trace_limit', 'optimizer_trace_max_mem_size', 'optimizer_trace_offset'];
const id = name => `\`${String(name).replace(/`/g, '``')}\``;

async function connect(o) {
  const mysql = require('mysql2/promise');
  return mysql.createConnection({ host: o.host, port: o.port || 3306, database: o.database, user: o.user, password: o.password, ssl: o.ssl === true ? {} : o.ssl || undefined, connectTimeout: 10000, decimalNumbers: true });
}
const close = db => db.end();
const rows = async (db, sql, args) => (await db.query(sql, args))[0];

const DIGESTS = `
  SELECT DIGEST AS fingerprint, DIGEST_TEXT AS text, COUNT_STAR AS calls, SUM_TIMER_WAIT / 1e9 AS totalMs, AVG_TIMER_WAIT / 1e9 AS meanMs, MAX_TIMER_WAIT / 1e9 AS maxMs,
         QUANTILE_95 / 1e9 AS p95Ms, QUANTILE_99 / 1e9 AS p99Ms, SUM_ROWS_EXAMINED AS rowsExamined, SUM_ROWS_SENT AS rowsSent, SUM_CREATED_TMP_DISK_TABLES AS diskTempTables, SUM_NO_INDEX_USED AS noIndexUsed
  FROM performance_schema.events_statements_summary_by_digest WHERE SCHEMA_NAME = DATABASE()`;

// A digest has no values, so the plan comes from the sample query MySQL keeps.
async function plan(db, capture) {
  const sample = capture.sensitive.sampleSql;
  if (!isExplainable(sample)) return { shape: null, reason: 'This kind of statement has no plan' };
  if (capture.sampleTruncated) return { shape: null, reason: 'The sample query is cut off. Raise performance_schema_max_sql_text_length on production' };
  try {
    const table = await rows(db, `EXPLAIN FORMAT=TRADITIONAL ${sample}`);
    return { shape: JSON.stringify(table.map(r => [r.id, r.select_type, r.table, r.partitions, r.type, r.key, r.key_len, r.ref, r.Extra])), full: table };
  } catch (e) { return { shape: null, reason: `EXPLAIN failed: ${e.message}` }; }
}

async function capture(db, fingerprint) {
  await db.query('SET SESSION TRANSACTION READ ONLY');
  await db.query('SET SESSION max_execution_time = 60000, lock_wait_timeout = 2');
  const [query] = await rows(db, `${DIGESTS} AND DIGEST = ?`, [fingerprint]);
  if (!query) throw new Error(`${fingerprint} is not in events_statements_summary_by_digest`);
  const [sample] = await rows(db, `SELECT QUERY_SAMPLE_TEXT AS text, @@performance_schema_max_sql_text_length AS maxLength FROM performance_schema.events_statements_summary_by_digest WHERE SCHEMA_NAME = DATABASE() AND DIGEST = ?`, [fingerprint]);
  const tables = await rows(db, `
    SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_ROWS AS tableRows, DATA_LENGTH AS dataBytes, INDEX_LENGTH AS indexBytes
    FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY 1`);
  for (const t of tables) t.definition = (await rows(db, `SHOW CREATE TABLE ${id(t.name)}`))[0]['Create Table'].replace(/ AUTO_INCREMENT=\d+/, '');

  const captured = {
    version: (await rows(db, 'SELECT VERSION() AS v'))[0].v, query, tables, warnings: [],
    sampleTruncated: Buffer.byteLength(sample.text || '') >= sample.maxLength,
    settings: await rows(db, SETTINGS),
    // Only costs someone has changed. NULL means the built-in default.
    serverCosts: await rows(db, 'SELECT cost_name AS name, cost_value AS value FROM mysql.server_cost WHERE cost_value IS NOT NULL'),
    engineCosts: await rows(db, 'SELECT engine_name AS engine, device_type AS device, cost_name AS name, cost_value AS value FROM mysql.engine_cost WHERE cost_value IS NOT NULL'),
    tableStatistics: await rows(db, 'SELECT table_name AS name, n_rows, clustered_index_size, sum_of_other_index_sizes FROM mysql.innodb_table_stats WHERE database_name = DATABASE()'),
    indexStatistics: await rows(db, 'SELECT table_name AS `table`, index_name AS `index`, stat_name AS stat, stat_value AS value, sample_size AS sample FROM mysql.innodb_index_stats WHERE database_name = DATABASE()'),
    indexUsage: await rows(db, "SELECT OBJECT_NAME AS `table`, INDEX_NAME AS `index`, COUNT_FETCH AS fetches FROM performance_schema.table_io_waits_summary_by_index_usage WHERE OBJECT_SCHEMA = DATABASE() AND INDEX_NAME IS NOT NULL"),
    workload: await rows(db, `${DIGESTS} ORDER BY SUM_TIMER_WAIT DESC LIMIT 200`),
    sensitive: {
      sampleSql: sample.text,
      histograms: await rows(db, 'SELECT TABLE_NAME AS `table`, COLUMN_NAME AS `column`, CAST(HISTOGRAM AS CHAR) AS histogram FROM information_schema.COLUMN_STATISTICS WHERE SCHEMA_NAME = DATABASE()'),
    },
  };
  captured.plan = await plan(db, captured);
  if (captured.plan.reason) captured.warnings.push(captured.plan.reason);
  return captured;
}

async function apply(db, capture, { statistics = false, masked = [] } = {}) {
  const [server] = await rows(db, 'SELECT @@hostname AS host, VERSION() AS version, DATABASE() AS db');
  assertShadow(server.host);
  const result = { warnings: [] };
  if (server.version.split('.').slice(0, 2).join('.') !== capture.version.split('.').slice(0, 2).join('.')) result.warnings.push(`Production is version ${capture.version}, this server is ${server.version}`);

  const current = Object.fromEntries((await rows(db, SETTINGS)).map(s => [s.name, s.value]));
  const changes = capture.settings.filter(s => /^[a-z0-9_]+$/.test(s.name) && !NEVER_APPLY.includes(s.name) && current[s.name] !== s.value);
  result.settings = await applyEach(changes, s => s.name, s => db.query(`SET PERSIST ${s.name} = ?`, [/^-?\d+(\.\d+)?$/.test(s.value) ? Number(s.value) : s.value]));
  for (const c of capture.serverCosts) await db.query('UPDATE mysql.server_cost SET cost_value = ? WHERE cost_name = ?', [c.value, c.name]);
  for (const c of capture.engineCosts) await db.query('REPLACE INTO mysql.engine_cost (engine_name, device_type, cost_name, cost_value) VALUES (?, ?, ?, ?)', [c.engine, c.device, c.name, c.value]);
  await db.query('FLUSH OPTIMIZER_COSTS');
  if (!statistics) return result;

  result.tableStatistics = await applyEach(capture.tableStatistics, t => t.name, async t => {
    // Stops InnoDB recalculating over the loaded values.
    await db.query(`ALTER TABLE ${id(t.name)} STATS_AUTO_RECALC = 0`);
    await db.query('UPDATE mysql.innodb_table_stats SET n_rows = ?, clustered_index_size = ?, sum_of_other_index_sizes = ? WHERE database_name = DATABASE() AND table_name = ?', [t.n_rows, t.clustered_index_size, t.sum_of_other_index_sizes, t.name]);
    for (const i of capture.indexStatistics.filter(x => x.table === t.name)) {
      await db.query('UPDATE mysql.innodb_index_stats SET stat_value = ?, sample_size = ? WHERE database_name = DATABASE() AND table_name = ? AND index_name = ? AND stat_name = ?', [i.value, i.sample, i.table, i.index, i.stat]);
    }
    await db.query(`FLUSH TABLE ${id(t.name)}`);
  });
  // Masked columns keep the shadow's own histograms. Production's hold real values.
  const usable = capture.sensitive.histograms.filter(h => !masked.includes(`${server.db}.${h.table}.${h.column}`));
  result.histograms = await applyEach(usable, h => `${h.table}.${h.column}`, async h => {
    const reply = await rows(db, `ANALYZE LOCAL TABLE ${id(h.table)} UPDATE HISTOGRAM ON ${id(h.column)} USING DATA ${db.escape(h.histogram)}`);
    const error = reply.find(r => r.Msg_type === 'Error');
    if (error) throw new Error(error.Msg_text);
  });
  return result;
}

module.exports = { connect, close, capture, apply, plan };
