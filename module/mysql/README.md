# MySQL

## Before you start

Performance Schema is on by default. On production, run:

```sql
CREATE USER shadow_capture IDENTIFIED BY '...' REQUIRE SSL;
GRANT SELECT, SHOW VIEW ON app.* TO shadow_capture;
GRANT SELECT ON performance_schema.* TO shadow_capture;
GRANT SELECT ON mysql.innodb_table_stats TO shadow_capture;
GRANT SELECT ON mysql.innodb_index_stats TO shadow_capture;
GRANT SELECT ON mysql.server_cost TO shadow_capture;
GRANT SELECT ON mysql.engine_cost TO shadow_capture;
```

Replace `app` with your database. To explain an `UPDATE`, `INSERT` or `DELETE`, the user also needs that permission on the table. The query is never run.

MySQL's default login method needs TLS, so set `monitor.ssl: true` in the database's file. If the server uses its own self-signed certificate, use `ssl: { rejectUnauthorized: false }`. That encrypts the connection but doesn't prove which server you reached.

On the shadow server, connect as an administrator. Its host name must start with `shadow-`.

## Where each item comes from

| Item               | Source                                                    | Applied with                                |
|--------------------|-----------------------------------------------------------|---------------------------------------------|
| SQL and run times  | `events_statements_summary_by_digest`, including p95 and p99 |                                          |
| Plan               | `EXPLAIN` on the sample query MySQL keeps                 | Compared, ignoring row estimates            |
| Settings           | `global_variables`                                        | `SET PERSIST`                               |
| Cost settings      | `mysql.server_cost`, `mysql.engine_cost`                  | `UPDATE`, then `FLUSH OPTIMIZER_COSTS`      |
| Table and index statistics | `mysql.innodb_table_stats`, `mysql.innodb_index_stats` | `UPDATE`, then `FLUSH TABLE`           |
| Histograms         | `information_schema.COLUMN_STATISTICS`                    | `ANALYZE TABLE ... USING DATA`              |
| Tables and indexes | `SHOW CREATE TABLE`                                       |                                             |

## Limits

- **Long queries:** MySQL cuts the sample at 1024 bytes by default, and a cut query can't be explained. Raise `performance_schema_max_sql_text_length` and restart.
- **One sample:** the plan is for the sample's values. Other values may get a different plan.
- **Statistics:** `--statistics` turns off automatic recalculation on each table, so InnoDB doesn't replace the loaded values.
- **Index estimates:** for small `IN` lists and ranges, MySQL reads the index itself instead of using statistics, so the shadow's data must be similar to production's.
