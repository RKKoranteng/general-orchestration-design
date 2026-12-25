# Query SLOs

Tuning starts when a query repeatedly misses its service level objective (SLO). Targets are set by tier, so queries don't have to be configured one by one.

## Table of contents

- [How it works](#how-it-works)
- [Tiers](#tiers)
- [How a query gets its SLO](#how-a-query-gets-its-slo)
- [What happens after a breach](#what-happens-after-a-breach)
- [Onboard a database](#onboard-a-database)

## How it works

- Discover: Collect 2–4 weeks of query history, including a month-end or other peak. Group queries by fingerprint, so the same SQL with different values counts as one.
- Rank: Sort by total database time (runs × average time). A small share of queries usually accounts for most of the load, so start with the top 20–50.
- Assign a tier: Use the service, user, module or schema that runs the query, so new queries are classified automatically.
- Set targets: Apply the tier default, then let app owners override it for their critical queries.
- Run in observe-only mode: Log breaches for two weeks without starting any tuning. If alerts are noisy, loosen the targets before you switch it on.

> Don't set SLOs query by query. Give every query an automatic baseline, group them into a few tiers, and hand-write SLOs only for the critical ones.

## Tiers

| Tier          | Used for                      | Target                                            | Breach window |
|---------------|-------------------------------|---------------------------------------------------|---------------|
| `critical`    | Checkout, login               | p95 200 ms, p99 500 ms                            | 10 min        |
| `high`        | Search, catalog               | p95 500 ms, p99 1.5 s                             | 15 min        |
| `standard`    | Internal app screens          | p95 2 s, p99 5 s                                  | 30 min        |
| `reporting`   | Dashboards, ad hoc reports    | p95 30 s                                          | 60 min        |
| `batch`       | Scheduled jobs                | Done by 6:00 AM, and under 1.5× normal runtime    | Per run       |
| `default`     | Everything else               | Under 2× its baseline                             | 60 min        |
| `excluded`    | Monitoring, backups           | Not evaluated                                     | None          |

These values are starting points. Adjust them to your own query history.

## How a query gets its SLO

The first match wins:

1. **Override:** a target for one query, matched by fingerprint
2. **Rule:** a match on service, module, user or schema
3. **Default tier:** a comparison with the query's own baseline

Each database has one complete configuration file, in a directory named after its server. Nothing is shared or inherited between files:

```text
config/
  template/
    templatedb_slo.yml    # template to copy, not read by the orchestrator
  patlorcldemo/
    orcldb_slo.yml        # everything for the orcldb database
  patlpsqldemo/
    psqldb_slo.yml        # everything for the psqldb database
```

Excerpt from a database file:

```yaml
engine: oracle            # oracle, postgres, sqlserver or mysql
infrastructure:           # code that builds the shadow copy
  repo: https://github.com/example-org/database-infra.git
  ref: v1.4.0
  path: oracle/orcldb
mode: observe             # observe = log only, active = start tuning
default_tier: default

tiers:
  critical:
    target: { type: latency, p95_ms: 200, p99_ms: 500 }
    window_min: 10
    min_executions: 100

rules:
  - name: checkout-and-login
    match: { service: [checkout, login] }
    tier: critical

overrides:
  - fingerprint: "a1b2c3d4"
    owner: payments-team
    tier: critical
    target: { p95_ms: 150, p99_ms: 300 }
```

See the [template](../config/template/templatedb_slo.yml) and a [complete database file](../config/patlorcldemo/orcldb_slo.yml).

## What happens after a breach

> **Status:** built for PostgreSQL. See the [shadow pipeline](shadow-pipeline.md) for setup, what has been tested and its limits.

Restoring a large backup can take hours, so that work is done ahead of time. On a schedule, the latest backup is restored to a **golden copy**, isolated from the network, masked and snapshotted. If masking fails, the copy is destroyed.

When `mode` is `active`, a breach then starts these steps without anyone's involvement:

1. **Confirm:** the breach repeats for `consecutive_breaches` windows, and no skip condition or run limit applies.
2. **Build:** create the server from the `infrastructure` repo.
3. **Clone:** create a thin clone of the golden copy. It shares the golden copy's storage, so it usually takes minutes at most, whatever the database size.
4. **Verify:** confirm that the slow plan is reproduced. If it isn't, restore the backup to just before the breach, mask it and check again. If the plan still doesn't match, the run stops.
5. **Test:** replay the workload before and after each fix, using a new thin clone for each one.
6. **Clean up:** destroy the thin clones and any fallback restore, whether the run passed or failed. The golden copy stays.

For a small database, set `strategy: full_restore` to restore on each breach and skip the golden copy.

A failed run is retried once, then the copy is destroyed and the team is notified. A DBA still approves any fix before it goes to production.

## Onboard a database

1. Copy `config/template/templatedb_slo.yml` to `config/<server>/<database>_slo.yml`.
2. In the copy, set `engine` to `oracle`, `postgres`, `sqlserver` or `mysql`, then set the targets, rules, limits and maintenance windows for this database. Leave `mode` as `observe`.
3. Set `infrastructure` to the repo, version and folder that build this database, so the shadow copy can be recreated. Use a tag or commit that matches production, not a branch, so test results stay repeatable.
4. Set the backup location, credentials and masking rules under `clone`, then run one golden copy refresh and one thin clone from start to finish as a test.
5. Change `mode` to `active` after about two weeks, once the alerts look right.

Changing the template doesn't affect databases that are already onboarded.

> **Note:** The [shadow pipeline](shadow-pipeline.md) reads most of this format. Its [limits](shadow-pipeline.md#limits) list what it ignores.