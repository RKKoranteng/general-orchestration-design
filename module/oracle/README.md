# Oracle

> **Status:** written for 19c, not yet run against a real database.

## Licensing

This module reads only views that need no Diagnostics Pack or Tuning Pack. It doesn't use AWR, ASH or `DBMS_SQLTUNE`. A query must therefore still be in the shared pool, so capture it soon after the breach.

## Before you start

On production, connected to the pluggable database, run:

```sql
CREATE USER shadow_capture IDENTIFIED BY "...";
GRANT CREATE SESSION, SELECT_CATALOG_ROLE TO shadow_capture;
GRANT SELECT ON sys.aux_stats$ TO shadow_capture;
```

On the shadow server, use a DBA account that also has `ANALYZE ANY` and `GATHER_SYSTEM_STATISTICS`. The host name must start with `shadow-`. `database` in the connection is the service name.

## Where each item comes from

| Item                       | Source                                              | Applied with                                      |
|----------------------------|-----------------------------------------------------|---------------------------------------------------|
| SQL and run times          | `V$SQLSTATS`, `V$SQL`                               |                                                   |
| Plan                       | `V$SQL_PLAN`, the plan that really ran              | Compared by plan hash value                       |
| Bind values                | `V$SQL_BIND_CAPTURE`                                | Used by the replay                                |
| Settings                   | `V$SYSTEM_PARAMETER`, `V$SQL_OPTIMIZER_ENV`         | `ALTER SYSTEM`                                    |
| System statistics          | `SYS.AUX_STATS$`                                    | `DBMS_STATS.SET_SYSTEM_STATS`                     |
| Table and index statistics | `DBA_TAB_STATISTICS`, `DBA_IND_STATISTICS`          | `DBMS_STATS.SET_TABLE_STATS`, `SET_INDEX_STATS`   |
| Tables and indexes         | `DBMS_METADATA`                                     |                                                   |

SQL profiles and plan baselines are stored in the database, so an RMAN restore includes them.

## Histograms

An RMAN restore includes these too. If they were lost, move the complete statistics with Data Pump. The file holds real column values, so treat it like a backup:

```sql
-- Production, as a user who can write to a staging schema
EXEC DBMS_STATS.CREATE_STAT_TABLE('STAGING', 'SHADOW_STATS');
EXEC DBMS_STATS.EXPORT_SCHEMA_STATS('APP', 'SHADOW_STATS', statown => 'STAGING');
-- Then expdp and impdp STAGING.SHADOW_STATS, and on the shadow:
EXEC DBMS_STATS.IMPORT_SCHEMA_STATS('APP', 'SHADOW_STATS', statown => 'STAGING', force => TRUE);
```

Afterwards, gather statistics again on the masked columns.

## Limits

- **Plan check:** on the shadow it uses `EXPLAIN PLAN`, which doesn't see bind values. If the plans differ, run the query with the captured binds and check `V$SQL` before deciding the shadow is wrong.
- **Bind values:** Oracle samples these every 15 minutes at most, and not for every type, so they may not be from the slow run.
- **Workload:** to move many queries with their binds, use a SQL tuning set. From 18c, `DBMS_SQLSET` does this without the Tuning Pack.
