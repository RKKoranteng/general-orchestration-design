# PostgreSQL

## Before you start

On production, add `pg_stat_statements` to `shared_preload_libraries`, restart, then run:

```sql
CREATE EXTENSION pg_stat_statements;
CREATE ROLE shadow_capture LOGIN PASSWORD '...';
GRANT pg_monitor, pg_read_all_data TO shadow_capture;
```

`pg_read_all_data` is needed because `EXPLAIN` and column statistics require `SELECT` on the tables. To explain an `UPDATE`, `INSERT` or `DELETE`, the role also needs that permission on the table. The query is never run.

On the shadow server, connect as a superuser. PostgreSQL can't report its host name, so `cluster_name` must start with `shadow-`. The shadow pipeline sets this when it restores a backup.

## Where each item comes from

| Item                | Source                                                           | Applied with                       |
|---------------------|------------------------------------------------------------------|------------------------------------|
| SQL and run times   | `pg_stat_statements`                                             |                                    |
| Plan                | `EXPLAIN (GENERIC_PLAN)`, PostgreSQL 16 or later                 | Compared                           |
| Settings            | `pg_settings`, `pg_db_role_setting`                              | `ALTER SYSTEM`                     |
| Table statistics    | `pg_class`                                                       | `pg_restore_relation_stats`, 18 or later |
| Column statistics   | `pg_stats`                                                       | `pg_restore_attribute_stats`, 18 or later |
| Tables and indexes  | `pg_attribute`, `pg_index`                                       |                                    |

## Limits

- **Plans:** PostgreSQL doesn't keep past plans. This captures the generic plan, which ignores parameter values. To see the plans that really ran, turn on `auto_explain` with `log_min_duration`.
- **Parameter values:** these aren't recorded. To collect them for replay, set `log_min_duration_statement`. The log then holds customer data.
- **Percentiles:** only the average, maximum and standard deviation are available.
- **Extended statistics:** objects made with `CREATE STATISTICS` come with the backup, but `--statistics` doesn't load their values.
