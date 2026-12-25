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
- Target files for environments, hosts and databases, with SLOs set per environment
- Web UI in light and dark, with these pages:
  - Insight: each query over its SLO, how far its fix has got, and Jenkins jobs that need attention
  - Inventory: lifecycles, hosts and databases
  - About: the documentation, by category
- Jenkins jobs, setup guide and a database template
- Development standards and the Pronoia License

### Changed

- Renamed the project from General Orchestration Design to Pronoia, with a logo and browser icon
- Diagrams now show the target files and web pages

### Fixed

- Rollbacks failed because Liquibase saw the original change as edited
- Replay skipped some common queries and inserts
- Normal timing variation could fail a good index
- A lost database connection could leave a shadow server running

### Removed

- The `config` folder, replaced by linked files in `targets`
