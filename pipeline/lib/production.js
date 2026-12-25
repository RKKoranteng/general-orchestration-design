// The only queries the pipeline itself runs on production. All of them only read.
const STATEMENTS = `
  SELECT s.queryid::text AS fingerprint, r.rolname AS "user", sum(s.calls)::float8 AS calls, sum(s.total_exec_time)::float8 AS "totalMs"
  FROM pg_stat_statements(false) s
  JOIN pg_roles r ON r.oid = s.userid
  JOIN pg_database d ON d.oid = s.dbid
  WHERE d.datname = current_database() AND s.queryid IS NOT NULL
  GROUP BY 1, 2`;
const TEXTS = `SELECT DISTINCT ON (s.queryid) s.queryid::text AS fingerprint, s.query AS text FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid WHERE d.datname = current_database() AND s.queryid = ANY($1::bigint[])`;
const BLOCKED = `SELECT DISTINCT query_id::text AS fingerprint FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query_id IS NOT NULL`;
const INDEX = `
  SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relname = $2`;

async function withProduction(config, work) {
  const { Client } = require('pg');
  const { monitor } = config.settings;
  const client = new Client({
    host: monitor.host, port: monitor.port || 5432, database: config.database, user: process.env.DB_USER, password: process.env.DB_PASSWORD, ssl: monitor.ssl || false,
    connectionTimeoutMillis: 10000, statement_timeout: 30000, application_name: 'slo-monitor', options: '-c default_transaction_read_only=on',
  });
  client.on('error', () => {}); // the next query reports it
  await client.connect();
  const rows = async (sql, args) => (await client.query(sql, args)).rows;
  try {
    return await work({
      statements: () => rows(STATEMENTS),
      texts: fingerprints => rows(TEXTS, [fingerprints]),
      blocked: async () => (await rows(BLOCKED)).map(r => r.fingerprint),
      indexState: async (schema, name) => { const [r] = await rows(INDEX, [schema, name]); return r ? (r.valid ? 'valid' : 'invalid') : 'missing'; },
    });
  } finally { await client.end(); }
}

module.exports = { withProduction };
