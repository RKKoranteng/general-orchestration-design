# ROADMAP

Planned work for this repo, roughly in priority order. When something is done, I'll remove it off here and add a line for it to [CHANGELOG.md](CHANGELOG.md).

> **Status:** the first version covers PostgreSQL 16 or later, and index changes only. It passes its tests on temporary databases but hasn't run in Jenkins or on real shadow servers yet. See [what has been tested](docs/shadow-pipeline.md#what-has-been-tested).

Each stage depends on the one before it. There are no dates yet.

## Next: prove it works (0.1.0)

- Rehearse the server build and thin clones on VirtualBox
- Restore a real pgBackRest backup, with masking
- Run the Jenkins jobs, with real Claude and GitHub calls
- Complete one full run, from breach to rollback, on a test database

## Then: make it useful day to day (0.2.0)

- Judge queries against their own normal speed, so they don't each need a rule
- Send alerts by email, chat or ticket
- Produce the weekly report of the slowest queries
- Run the unit tests automatically on every change

## Before production (1.0.0)

- Pin the infra repo to a tag
- Run in `observe` mode on a production database for a few weeks
- Refresh golden copies of very large databases without a full restore every day
- Test how it recovers when a run is interrupted or the Jenkins agent fails
- Freeze the target file format

## Later

- Support Oracle from start to finish, then SQL Server and MySQL
- Suggest query rewrites and statistics changes, not only indexes
- Suggest removing unused or duplicate indexes
- Replay queries at the same time, to catch locking problems
- Support shadow servers beyond VirtualBox, such as cloud or storage snapshots

## Not planned

These limits are deliberate:

- Letting the AI change production directly
- Deploying a fix without a DBA's approval
