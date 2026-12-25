# SQL Server

> **Status:** written for 2019 and later, not yet run against a real server.

## Before you start

Query Store must be on in production. It's stored inside the database, so the backup brings its queries, plans and run times along:

```sql
ALTER DATABASE app SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE);

CREATE LOGIN shadow_capture WITH PASSWORD = '...';
GRANT VIEW SERVER STATE TO shadow_capture;
USE app;
CREATE USER shadow_capture FOR LOGIN shadow_capture;
GRANT VIEW DATABASE STATE, VIEW DEFINITION TO shadow_capture;
GRANT SELECT TO shadow_capture;   -- needed to read statistics properties
```

On the shadow server, use a `sysadmin` login. The machine name must start with `shadow-`.

Connections are always encrypted. Set `monitor.ssl: true` in the database's file to check the server's certificate as well.

## Where each item comes from

| Item                      | Source                                         | Applied with              |
|---------------------------|------------------------------------------------|---------------------------|
| SQL, run times and waits  | Query Store, last 24 hours                     | In the backup             |
| Plan                      | Query Store                                    | Compared by plan hash     |
| Server settings           | `sys.configurations`                           | `sp_configure`            |
| Trace flags               | `DBCC TRACESTATUS`                             | `DBCC TRACEON`            |
| Database settings         | `sys.databases`, `sys.database_scoped_configurations` | In the backup, compatibility level checked |
| Statistics                | `sys.dm_db_stats_properties`                   | In the backup             |
| Missing index suggestions | `sys.dm_db_missing_index_details`              | Passed to the AI, lost in a backup |
| Tables and indexes        | `sys.columns`, `sys.indexes`                   | In the backup             |

## Limits

- **Plan check:** `planMatches` is `null` until the query has run on the shadow server, because a parameterized query can't be explained without running it. Replay it once, then run `apply` again.
- **Statistics:** SQL Server has no supported way to load them separately, so `--statistics` does nothing. To move them without data, use `DBCC CLONEDATABASE`, which copies the schema, statistics and Query Store. Statistics hold real column values.
- **Parameter values:** the plan XML has the values each plan was compiled for. It doesn't have the values from every run.
- **Trace flags:** these last until the shadow server restarts.
