# General orchestration design

General Orchestration Design is a database tuning workflow that finds slow queries, tests fixes on a shadow copy, and prepares the proven ones for production.

When a query repeatedly misses its service level objective (SLO), the pipeline tests fixes suggested by Claude and opens a pull request with the results. The aim is to fix problems before they breach an SLA, without letting AI near production.

> **Status:** early version, not ready for production. See the [roadmap](ROADMAP.md).

![Architecture diagram](assets/architecture.svg)

## Documentation

- [About](docs/about.md)
- [Get started](#get-started)
- [Changelog](CHANGELOG.md)
- [Data flow diagram](docs/data-flow-diagram.md)
- [Releases](docs/releases.md)
- [Repository structure](docs/repo-structure.md)
- [ROADMAP](ROADMAP.md)
- [Shadow pipeline](docs/shadow-pipeline.md)
- [Engine modules](module/README.md)
- [Query service level objective](docs/query-slo.md)

## Get started

1. Copy the [template](config/template/templatedb_slo.yml) to `config/<server>/<database>_slo.yml` and set your targets. Each database has one file, with nothing shared between them.
1. Follow the [setup guide](docs/shadow-pipeline.md#set-up) to create the Jenkins jobs and credentials.
1. Leave `mode` as `observe` until the breaches it logs look right, then change it to `active`.