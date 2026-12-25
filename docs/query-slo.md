# Query SLOs

Tuning starts when a query repeatedly misses its service level objective (SLO). Targets are set by tier, so queries don't have to be configured one by one.

## Table of contents

- [How it works](#how-it-works)
- [Tiers](#tiers)
- [Target files](#target-files)
- [How a query gets its SLO](#how-a-query-gets-its-slo)
- [What happens after a breach](#what-happens-after-a-breach)
- [Add a lifecycle](#add-a-lifecycle)
- [Onboard a database](#onboard-a-database)

## How it works

- Discover: Collect 2–4 weeks of query history, including a month-end or other peak. Group queries by fingerprint, so the same SQL with different values counts as one.
- Rank: Sort by total database time (runs × average time). A small share of queries usually accounts for most of the load, so start with the top 20–50.
- Assign a tier: Use the service, user, module or schema that runs the query, so new queries are classified automatically.
- Set targets: Apply the tier default, then let app owners override it for their critical queries.
- Run in observe-only mode: Log breaches for two weeks without starting any tuning. If alerts are noisy, loosen the targets before you switch it on.

> Don't set SLOs query by query. Start from the lifecycle defaults, group queries into a few tiers, and hand-write SLOs only for the critical ones.

## Tiers

Targets are average response times, set for each environment:

| Tier        | Used for                            | dev    | test  | prod   | Breach window |
|-------------|-------------------------------------|--------|-------|--------|---------------|
| `critical`  | Checkout, login                     | 400 ms | 300 ms | 200 ms | 10 min        |
| `high`      | Search, catalog                     | 1 s    | 750 ms | 500 ms | 15 min        |
| `standard`  | Everything without a rule           | 4 s    | 3 s   | 2 s    | 30 min        |
| `reporting` | Dashboards, ad hoc reports          | 60 s   | 45 s  | 30 s   | 60 min        |
| `excluded`  | Monitoring, backups                 | None   | None  | None   | None          |

These values are starting points. Adjust them to your own query history.

## Target files

Settings live in `targets/`, in three linked parts:

```text
targets/
  lifecycle/
    dev.yml               # environment name, order, description and starting SLOs
    test.yml
    prod.yml
  hosts/
    datlpsqldemo.yml      # lifecycle: dev, plus address and infrastructure
  database/
    psql-dev-demo.yml     # host: datlpsqldemo, plus everything about the database
  template/
    templatedb_slo.yml    # template to copy, not read by the orchestrator
```

Each database names its host, and each host names its lifecycle. That's how a database gets its environment and SLOs. The name is the linked file's name, without `.yml`.

A database can change any SLO under `slo` in its own file. List only what's different, because the rest still comes from the lifecycle:

```yaml
host: datlpsqldemo
database: psqldb
engine: postgres          # oracle, postgres, sqlserver or mysql
mode: observe             # observe = log only, active = start tuning

slo:
  tiers:
    critical:
      target: { p95_ms: 150 }   # everything else about critical is unchanged
```

Changing a lifecycle file changes every database in that environment, unless the database sets its own value.

See the [prod lifecycle](../targets/lifecycle/prod.yml), a [host](../targets/hosts/datlpsqldemo.yml) and a [database](../targets/database/psql-dev-demo.yml).

## How a query gets its SLO

The first match wins:

1. **Override:** a target for one query, matched by fingerprint
2. **Rule:** a match on service, module, user or schema (PostgreSQL can only match on user)
3. **Default tier:** `slo.default_tier`, which is `standard` unless you change it

Rules and overrides go in the database's file:

```yaml
rules:
  - name: checkout
    match: { user: [checkout_app] }
    tier: critical

overrides:
  - fingerprint: "a1b2c3d4"
    owner: payments-team
    tier: critical
    target: { p95_ms: 150 }
```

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

## Add a lifecycle

For an environment that isn't there yet, such as staging:

1. Copy the lifecycle with the closest SLOs, such as `targets/lifecycle/prod.yml`, to `targets/lifecycle/<name>.yml`. Use lowercase letters, numbers and hyphens.
2. Change the top of the new file:

   ```yaml
   name: staging           # must match the file name
   order: 2.5              # between test (2) and prod (3), so no other file changes
   description: Final check with production-like data
   ```

3. Adjust the values under `slo`. They apply to every database in the environment.
4. Open the [UI](../ui/README.md) and check that the lifecycle is in the right place, with no problems listed.
5. Commit the file and merge it into the branch Jenkins uses. Jenkins can't see it before then.

To use it, set `lifecycle: <name>` in a host's file. The host's databases then start from its SLOs.

## Onboard a database

1. If the host is new, copy an existing file in `targets/hosts` and name it after the host. Set its `lifecycle`, `address`, `os` and `infrastructure`. Point `infrastructure.ref` at a tag or commit, not a branch, so test results stay repeatable.
2. Copy `targets/template/templatedb_slo.yml` to `targets/database/<name>.yml`. Set `host`, `database` and `engine`, then the rules, limits and maintenance windows. Leave `mode` as `observe`.
3. Under `slo`, add only the SLOs that should differ from the lifecycle.
4. Set the backup location, credentials and masking rules under `clone`, then run one golden copy refresh and one thin clone from start to finish as a test.
5. Change `mode` to `active` after about two weeks, once the alerts look right.

Changing the template doesn't affect databases that are already onboarded.

> **Note:** The [shadow pipeline](shadow-pipeline.md) reads most of this format. Its [limits](shadow-pipeline.md#limits) list what it ignores.