# Engine modules

Each module copies what a tuning run needs to know about a slow query from production to its shadow database. A restored backup has the data, but not the query's history, its plan or the server's settings.

| Engine     | Module                           | Versions       | Fingerprint                        | Status                              |
|------------|----------------------------------|----------------|------------------------------------|-------------------------------------|
| PostgreSQL | [postgres](postgres/README.md)   | 14 or later    | `queryid` in `pg_stat_statements`  | Tested on 19                        |
| MySQL      | [mysql](mysql/README.md)         | 8.0.31 or later | `DIGEST` in Performance Schema    | Tested on 8.4                       |
| Oracle     | [oracle](oracle/README.md)       | 19c or later   | `SQL_ID`                           | Not yet run against a real database |
| SQL Server | [sqlserver](sqlserver/README.md) | 2019 or later  | `query_hash` in Query Store        | Not yet run against a real database |

## What is captured

| Item                       | Why the shadow needs it                                     | In the backup? |
|----------------------------|-------------------------------------------------------------|----------------|
| SQL text and run times     | Shows what is slow, and by how much                         | SQL Server only |
| Execution plan             | Proves the shadow reproduces the problem                    | SQL Server only |
| Optimizer settings         | Different settings give different plans                     | Partly         |
| Table and index statistics | The optimizer chooses plans from these                      | Yes            |
| Tables and indexes         | Tells the AI what exists already                            | Yes            |
| Top 200 queries            | The replay checks that a fix doesn't slow these down        | SQL Server only |

## Use

Run these from the repo root:

```powershell
cd module; npm ci; cd ..

# On a breach: production, read only
$env:DB_USER = '...'; $env:DB_PASSWORD = '...'
node module/cli.js capture --server patlpsqldemo --database psqldb --fingerprint 123456 --out C:\captures\run1

# Once the backup is restored: shadow server
node module/cli.js apply --server patlpsqldemo --database psqldb --in C:\captures\run1 --host 192.168.4.50
```

The address comes from the host's file in `targets/hosts`. The engine and port come from the database's file in `targets/database`. Set `monitor.ssl: true` there to connect with TLS.

`apply` copies the settings, then compares plans. `planMatches` is `true`, `false` or `null` when it can't tell, with the reason in `planNote`. `false` also ends the command with an error, so a pipeline can stop there.

## Statistics

A physical restore already includes statistics, so `apply` leaves them alone. Add `--statistics` if they were lost, for example because masking ran `ANALYZE`. List masked columns, so production's values aren't put back:

```powershell
node module/cli.js apply ... --statistics --masked shop.customers.email,shop.customers.full_name
```

Loaded statistics don't replace data. Tables on the shadow must be about the same size as production's, or plans will still differ.

## Customer data

| File                | Contents                                                          | Where it can go       |
|---------------------|-------------------------------------------------------------------|-----------------------|
| `capture.json`      | Everything, including bind values, sample queries and histograms  | The shadow server only |
| `capture.safe.json` | The same, without those values                                    | The scrubber, then the AI |

Still scrub `capture.safe.json`. Names, comments and definitions, such as a column default, can contain real data. Delete both files when the run ends.

## Safety

- `capture` only reads. Where the engine supports it, the session is read only and has time limits.
- `apply` refuses any server whose own name doesn't start with `shadow-`.
- Memory sizes are never applied, because the shadow server may be smaller.

## Add an engine

Create `<engine>/index.js` that exports `connect`, `close`, `capture`, `apply` and `plan`, then add its name to `ENGINES` in [cli.js](cli.js). Put anything that may hold real values under `sensitive`.
