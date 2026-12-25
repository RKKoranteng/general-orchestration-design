// SQL Server 2019 or later, with Query Store on. The fingerprint is the query_hash,
// written as 0x followed by 16 hexadecimal digits.
const { assertShadow, applyEach } = require('../lib/common');

// Server settings that change plans. They aren't part of a database backup, unlike
// Query Store, statistics, the compatibility level and database scoped settings.
const SETTINGS = `
  SELECT name, CAST(value_in_use AS bigint) AS value FROM sys.configurations
  WHERE name IN ('max degree of parallelism', 'cost threshold for parallelism', 'optimize for ad hoc workloads', 'min memory per query (KB)', 'max server memory (MB)')
  ORDER BY name`;
// Captured to compare, never applied: the shadow server may have less memory.
const NEVER_APPLY = ['max server memory (MB)'];

async function connect(o) {
  const sql = require('mssql');
  const pool = new sql.ConnectionPool({ server: o.host, port: o.port || 1433, database: o.database, user: o.user, password: o.password, pool: { max: 1, min: 0 }, requestTimeout: 60000,
    options: { encrypt: true, trustServerCertificate: o.ssl !== true, appName: 'shadow-capture', useUTC: true } });
  await pool.connect();
  return pool;
}
const close = db => db.close();
async function rows(db, text, input = {}) {
  const request = db.request();
  for (const [name, value] of Object.entries(input)) request.input(name, value);
  return (await request.query(text)).recordset || [];
}

const HASH = "CONVERT(varchar(18), q.query_hash, 1)";
const runtime = where => `
  SELECT ${HASH} AS fingerprint, CONVERT(varchar(18), p.query_plan_hash, 1) AS planHash, p.plan_id AS planId, p.is_forced_plan AS forced, SUM(r.count_executions) AS calls,
         SUM(r.avg_duration * r.count_executions) / 1000 AS totalMs, SUM(r.avg_duration * r.count_executions) / SUM(r.count_executions) / 1000 AS meanMs, MAX(r.max_duration) / 1000.0 AS maxMs,
         SUM(r.avg_cpu_time * r.count_executions) / 1000 AS cpuMs, SUM(r.avg_logical_io_reads * r.count_executions) AS logicalReads, SUM(r.avg_physical_io_reads * r.count_executions) AS physicalReads, MAX(r.last_execution_time) AS lastRun
  FROM sys.query_store_query q JOIN sys.query_store_plan p ON p.query_id = q.query_id JOIN sys.query_store_runtime_stats r ON r.plan_id = p.plan_id
  WHERE r.last_execution_time > DATEADD(day, -1, SYSUTCDATETIME()) ${where}
  GROUP BY q.query_hash, p.query_plan_hash, p.plan_id, p.is_forced_plan`;

// SQL Server can't show a plan for a parameterized query without running it, so this
// reads the shadow's own Query Store. It has an answer only after the first replay,
// and ignores plans that came with the backup.
async function plan(db, capture) {
  const found = await rows(db, `
    SELECT TOP 1 CONVERT(varchar(18), p.query_plan_hash, 1) AS planHash, TRY_CAST(p.query_plan AS nvarchar(max)) AS xml
    FROM sys.query_store_query q JOIN sys.query_store_plan p ON p.query_id = q.query_id
    WHERE q.query_hash = CONVERT(binary(8), @hash, 1) AND p.last_execution_time > CAST(@since AS datetimeoffset)
    ORDER BY p.last_execution_time DESC`, { hash: capture.fingerprint, since: capture.capturedAt });
  return found.length ? { shape: found[0].planHash, full: found[0].xml } : { shape: null, reason: 'Run the query on the shadow server first, then compare again' };
}

async function capture(db, fingerprint) {
  if (!/^0x[0-9A-Fa-f]{16}$/.test(fingerprint)) throw new Error('The fingerprint must be a query_hash, like 0x1234567890ABCDEF');
  const hash = { hash: fingerprint };
  const mine = 'AND q.query_hash = CONVERT(binary(8), @hash, 1)';
  const [store] = await rows(db, 'SELECT actual_state_desc AS state, query_capture_mode_desc AS mode FROM sys.database_query_store_options');
  if (!store || store.state === 'OFF') throw new Error('Query Store is off for this database');
  const plans = await rows(db, `${runtime(mine)} ORDER BY totalMs DESC`, hash);
  if (!plans.length) throw new Error(`${fingerprint} has not run in the last day, according to Query Store`);
  const main = plans[0];
  const [text] = await rows(db, `SELECT TOP 1 t.query_sql_text AS sql, CAST(p.query_plan AS nvarchar(max)) AS xml, OBJECT_NAME(q.object_id) AS module
    FROM sys.query_store_query q JOIN sys.query_store_query_text t ON t.query_text_id = q.query_text_id JOIN sys.query_store_plan p ON p.query_id = q.query_id WHERE p.plan_id = @plan`, { plan: main.planId });

  const captured = {
    version: (await rows(db, "SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(30)) AS v"))[0].v,
    query: { ...main, module: text.module }, queryStore: store, warnings: [],
    plan: { shape: main.planHash, others: plans.slice(1) },
    settings: await rows(db, SETTINGS),
    traceFlags: (await rows(db, 'DBCC TRACESTATUS(-1) WITH NO_INFOMSGS')).filter(f => f.Global === 1).map(f => f.TraceFlag),
    // These are inside the backup. Captured so the shadow can be checked against them.
    databaseSettings: (await rows(db, `SELECT compatibility_level, collation_name, is_auto_create_stats_on, is_auto_update_stats_on, is_auto_update_stats_async_on, is_parameterization_forced, snapshot_isolation_state, is_read_committed_snapshot_on FROM sys.databases WHERE database_id = DB_ID()`))[0],
    scopedSettings: await rows(db, 'SELECT name, CAST(value AS nvarchar(100)) AS value FROM sys.database_scoped_configurations'),
    waits: await rows(db, `SELECT w.wait_category_desc AS category, SUM(w.total_query_wait_time_ms) AS ms FROM sys.query_store_wait_stats w JOIN sys.query_store_plan p ON p.plan_id = w.plan_id JOIN sys.query_store_query q ON q.query_id = p.query_id WHERE 1 = 1 ${mine} GROUP BY w.wait_category_desc ORDER BY ms DESC`, hash),
    columns: await rows(db, `SELECT s.name AS [schema], t.name AS [table], c.name AS name, ty.name AS type, c.max_length AS maxLength, c.precision, c.scale, c.is_nullable AS nullable
      FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.columns c ON c.object_id = t.object_id JOIN sys.types ty ON ty.user_type_id = c.user_type_id ORDER BY 1, 2, c.column_id`),
    indexes: await rows(db, `SELECT s.name AS [schema], t.name AS [table], i.name AS name, i.type_desc AS type, i.is_unique AS isUnique, i.is_primary_key AS isPrimaryKey, i.has_filter AS filtered, c.name AS [column], ic.key_ordinal AS position, ic.is_descending_key AS descending, ic.is_included_column AS included,
        u.user_seeks AS seeks, u.user_scans AS scans, u.user_lookups AS lookups, u.user_updates AS updates
      FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      LEFT JOIN sys.dm_db_index_usage_stats u ON u.database_id = DB_ID() AND u.object_id = i.object_id AND u.index_id = i.index_id ORDER BY 1, 2, 3, ic.is_included_column, ic.key_ordinal`),
    statistics: await rows(db, `SELECT s.name AS [schema], t.name AS [table], st.name AS name, st.auto_created AS autoCreated, st.no_recompute AS noRecompute, p.last_updated AS lastUpdated, p.rows, p.rows_sampled AS sampled, p.steps, p.modification_counter AS changedSince
      FROM sys.stats st JOIN sys.tables t ON t.object_id = st.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id OUTER APPLY sys.dm_db_stats_properties(st.object_id, st.stats_id) p ORDER BY 1, 2, 3`),
    // Kept in memory only, so a backup never has these.
    missingIndexes: await rows(db, `SELECT d.statement AS [table], d.equality_columns AS equality, d.inequality_columns AS inequality, d.included_columns AS included, g.user_seeks AS seeks, g.avg_total_user_cost AS cost, g.avg_user_impact AS impact
      FROM sys.dm_db_missing_index_details d JOIN sys.dm_db_missing_index_groups x ON x.index_handle = d.index_handle JOIN sys.dm_db_missing_index_group_stats g ON g.group_handle = x.index_group_handle WHERE d.database_id = DB_ID()`),
    workload: await rows(db, `SELECT TOP 200 * FROM (${runtime('')}) w ORDER BY totalMs DESC`),
    // Query text can hold literals. The plan XML also holds parameter values.
    sensitive: { sqlText: text.sql, planXml: text.xml },
  };
  if (!text.xml) captured.warnings.push('Query Store has no plan XML for this query');
  if (plans.length > 1) captured.warnings.push(`This query used ${plans.length} plans in the last day. Parameter values may decide which one it gets`);
  return captured;
}

async function apply(db, capture, { statistics = false } = {}) {
  assertShadow((await rows(db, "SELECT CAST(SERVERPROPERTY('MachineName') AS varchar(128)) AS host"))[0].host);
  const result = { warnings: [] };
  const [{ v: version }] = await rows(db, "SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(30)) AS v");
  if (version !== capture.version) result.warnings.push(`Production is version ${capture.version}, this server is ${version}`);

  const current = Object.fromEntries((await rows(db, SETTINGS)).map(s => [s.name, String(s.value)]));
  const changes = capture.settings.filter(s => !NEVER_APPLY.includes(s.name) && current[s.name] !== String(s.value));
  if (changes.length) await rows(db, "EXEC sys.sp_configure 'show advanced options', 1; RECONFIGURE");
  result.settings = await applyEach(changes, s => s.name, s => rows(db, 'DECLARE @v int = CAST(@value AS int); EXEC sys.sp_configure @name, @v; RECONFIGURE', { name: s.name, value: String(s.value) }));
  result.traceFlags = await applyEach(capture.traceFlags.filter(Number.isInteger), f => String(f), f => rows(db, `DBCC TRACEON(${f}, -1) WITH NO_INFOMSGS`));

  const [now] = await rows(db, 'SELECT compatibility_level FROM sys.databases WHERE database_id = DB_ID()');
  if (now.compatibility_level !== capture.databaseSettings.compatibility_level) result.warnings.push(`Compatibility level is ${now.compatibility_level}, production has ${capture.databaseSettings.compatibility_level}`);
  // A fresh start, so the first replay compiles plans with these settings.
  await rows(db, 'ALTER DATABASE SCOPED CONFIGURATION CLEAR PROCEDURE_CACHE');
  if (statistics) result.warnings.push('SQL Server has no supported way to load statistics on their own. They come with the restored backup, or with DBCC CLONEDATABASE as described in the README');
  return result;
}

module.exports = { connect, close, capture, apply, plan };
