# Shadow pipeline

Watches each database's SLOs. When a breach is confirmed, it copies production, has Claude propose indexes, tests them on the copy and opens a pull request with the proof. Once you approve, it deploys the index, checks production and rolls back if it didn't help.

- [How it works](#how-it-works)
- [Set up](#set-up)
- [Rehearse without a backup](#rehearse-without-a-backup)
- [Safety](#safety)
- [What has been tested](#what-has-been-tested)
- [Limits](#limits)

## How it works

| Diagram box                      | What it does                                                                                              | Code                                                                                                          |
|----------------------------------|-----------------------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------------------------------|
| Target files                     | List the databases to watch, and set their SLOs and limits                                                | [targets](query-slo.md#target-files)                                                                          |
| SLO monitor                      | Checks every database each 5 minutes and starts a run after `consecutive_breaches` slow windows in a row | [monitor.js](../pipeline/monitor.js)                                                                          |
| Golden copy                      | Restores and masks the latest backup daily, then snapshots the server                                     | [shadow.js](../pipeline/shadow.js), [Terraform](../pipeline/terraform/main.tf)                                 |
| Workload capture                 | Reads the slow query, its plan, statistics, settings and the top 200 queries                              | [module/postgres](../module/postgres/README.md)                                                               |
| Shadow database                  | Makes a new thin clone for each fix. If a clone doesn't show the slow plan, restores to before the breach | [environments.js](../pipeline/lib/environments.js)                                                            |
| Scrubber                         | Removes literal values and passes on only an approved list of fields                                      | [scrub.js](../pipeline/lib/scrub.js)                                                                          |
| AI tuning engine                 | Asks Claude for index designs, as data rather than SQL                                                    | [advisor.js](../pipeline/lib/advisor.js)                                                                      |
| Guardrails                       | Checks each design against the real schema, then writes the SQL                                           | [guardrails.js](../pipeline/lib/guardrails.js)                                                                |
| Replay                           | Times the workload before and after each fix                                                              | [tuning.js](../module/postgres/tuning.js)                                                                     |
| Regression gate                  | Applies your `regression_gate` limits. A failed fix goes back to Claude with the reason                  | [gate.js](../pipeline/lib/gate.js)                                                                            |
| Fix package, DBA approval        | Opens a pull request with the index, its rollback, a unit test and the results                            | [delivery.js](../pipeline/lib/delivery.js)                                                                    |
| CI/CD: deploy, check, roll back  | Starts the infra repo's schema deploy job, measures production, and removes an index that didn't help     | [deliver.js](../pipeline/deliver.js)                                                                          |
| Web pages                        | Show each breached query, the status of its fix, failed Jenkins jobs and the inventory                    | [ui](../ui/README.md)                                                                                         |

[tune.js](../pipeline/tune.js) runs everything from capture to pull request.

There are two approvals: merging the pull request, and the infra repo's own approval step before a production deployment. A rollback is automatic, and is followed by a pull request so the repo matches.

A fix is kept if production shows at least half of `min_target_improvement_pct`, because production timings are noisier than a replay.

## Set up

Use a Windows Jenkins agent with Git, Node.js 20 or later, Terraform, OpenSSH, Liquibase and VirtualBox. All jobs must run on the same agent, because they share its files. Create these *Pipeline* jobs from this repo. Set each job's branch to `release`, so unfinished work on `main` never runs:

| Job name             | Script path                       | Started by       |
|----------------------|-----------------------------------|------------------|
| `SLO Monitor`        | `jenkins/slo-monitor.Jenkinsfile` | Every 5 minutes  |
| `Golden Copy`        | `jenkins/golden-copy.Jenkinsfile` | Daily            |
| `Query Tuning`       | `jenkins/tune.Jenkinsfile`        | SLO Monitor      |
| `Shadow Environment` | `jenkins/shadow-env.Jenkinsfile`  | You, to rehearse |

You also need the infra repo's `Deploy PostgreSQL Schema` job.

Run each job once by hand so that Jenkins picks up its schedule and parameters. Then add these credentials:

| ID                                    | Kind                          | Purpose                                               |
|---------------------------------------|-------------------------------|-------------------------------------------------------|
| `vm-ssh-key`                          | SSH Username with private key | Logs in to new servers                                |
| `shadow-db-owner-password`            | Secret text                   | Passwords on shadow databases only                    |
| `anthropic-api-key`                   | Secret text                   | Calls Claude                                          |
| Your `monitor.credentials` value      | Username with password        | Reads production's statistics                         |
| Your `clone.source.credentials` value | SSH Username with private key | Reads the backup server                               |
| Your `delivery.credentials` value     | Secret text                   | GitHub token: contents and pull requests, read and write |
| `postgres-prod-owner-password`        | Secret text                   | Already used by the infra repo. Used here to roll back |

In the [host and database files](query-slo.md#target-files), replace every `CHANGE_ME`. The host's `os` must be `linux`: shadow servers run Linux, and can't open a backup taken on Windows. The masking file is SQL that sits in `targets/database`, beside the database's file. End it with `ANALYZE` on each table it changes, because statistics can hold real values.

The monitored database needs the `pg_stat_statements` extension, and the monitoring login needs the `pg_monitor` and `pg_read_all_data` roles. It never writes. An override's `fingerprint` is the `queryid` from `pg_stat_statements`.

Environments, tuning results and fix packages are kept in `C:\ProgramData\shadow-pipeline`. Set `SHADOW_HOME` to change that. Don't delete the folder while an environment is running.

## Rehearse without a backup

Run `Shadow Environment` with the action `rehearse`. It builds the server and engine with an empty database, so you can test everything except the restore. To only preview the plan, from the repo root:

```powershell
node pipeline/shadow.js plan --server patlpsqldemo --database psqldb
```

## Safety

- Each run has its own Terraform state and a unique `shadow-` name. The infra repo's backend settings are ignored, so a run can't open another environment's state.
- A plan that would change or delete anything is refused.
- The restore script refuses to run on a server whose name doesn't start with `shadow-`.
- Archiving is off on the copy, so it can't write to production's backups.
- Test replays run in transactions that are always undone.
- The pipeline only pushes to branches named `shadow-tuning/...`.
- Shadow databases accept the test login only through SSH, from the server itself.
- Nothing starts while `mode` is `observe`.

## What has been tested

- **Run for real:** the monitor, capture, scrubber, guardrails, replay, gate, pull request branch, Liquibase deployment, production check and rollback, on temporary PostgreSQL 19 servers with the infra repo's own schema and lint rules.
- **Run against stand-ins:** the calls to Claude and GitHub.
- **Planned only:** the Terraform server build.
- **Not run yet:** the restore from a real backup, golden copies and thin clones on VirtualBox, the SSH tunnel, and the Jenkins jobs.

Run the unit tests with `npm ci` then `npm test`, in `pipeline`, `module` and `ui`.

## Limits

- **PostgreSQL 16 or later only.** Oracle, MySQL and SQL Server have [capture modules](../module/README.md), but no backup restore, replay or fix delivery.
- **Indexes only.** Claude can propose B-tree, GIN and BRIN indexes, not query rewrites or settings.
- **Replayed values are samples.** PostgreSQL's statistics don't keep the real values, so they're taken from masked rows. Queries whose values can't be worked out are skipped, and the fix fails if less than `min_workload_coverage_pct` is covered.
- **Queries run one at a time,** so locking and concurrency problems don't show.
- **Percentiles and baselines:** PostgreSQL's statistics have averages only, so a breach means the average exceeded the p95 target. Targets relative to a query's usual speed, or to a finish time, aren't judged yet.
- **Rules on service, module or schema:** PostgreSQL's statistics record only the user, so use `match: { user: [...] }` or an override.
- **Notifications:** add your email or chat step to each job's `post` section.
- **Data retention:** Claude Opus 5.6 needs 30-day retention. Under zero data retention, set `tuning.model` to `claude-opus-5-5`.
