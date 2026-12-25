# Changelog

All notable changes to this project are documented here. Versions follow [SemVer](https://semver.org).

## 0.1.0 (unreleased)

First version, for PostgreSQL 16 or later and index changes only.

### Added

- SLO monitoring that starts a tuning run on a confirmed breach
- Masked shadow copies of production, as a thin clone or a full restore
- Index suggestions from Claude, tested by replaying the workload
- Pull requests with test results and a rollback
- Deployment of approved indexes, with a production check and automatic rollback
- Capture modules for PostgreSQL, MySQL, Oracle and SQL Server
- Jenkins jobs, setup guide and a config template

### Fixed

- Rollbacks failed because Liquibase saw the original change as edited
- Replay skipped some common queries and inserts
- Normal timing variation could fail a good index
- A lost database connection could leave a shadow server running

### Removed

- The shared `slo.yml`. Each database now has its own complete config file
