# Pronoia

Pronoia is a database tuning workflow that finds slow queries, tests fixes on a shadow copy, and prepares the proven ones for production.

When a query repeatedly misses its service level objective (SLO), the pipeline tests fixes suggested by Claude and opens a pull request with the results. The aim is to fix problems before they breach an SLA, without letting AI near production. Web pages show each slow query and how far its fix has got.

> **Status:** early version, not ready for production. See the [roadmap](ROADMAP.md).

![Architecture diagram](assets/architecture.svg)

## Documentation

### Set up and use

Get Pronoia running and add your databases.

- [Get started](#get-started)
- [Query service level objective](docs/query-slo.md)
- [Shadow pipeline](docs/shadow-pipeline.md)
- [UI](ui/README.md)

### How it works

Learn how it finds, tests and deploys a fix.

- [About](docs/about.md): how it works, what keeps it safe, and where the name comes from.
- [Data flow diagram](docs/data-flow-diagram.md)

### Develop

Change Pronoia safely, and find your way around the code.

- [Development standards](CONTRIBUTING.md)
- [Engine modules](module/README.md)
- [Repository structure](docs/repo-structure.md)
- [Releases](docs/releases.md)

### Project

See what changed and what's planned.

- [Changelog](CHANGELOG.md)
- [License](LICENSE.txt): what you may and may not do with Pronoia.
- [Roadmap](ROADMAP.md)

## Get started

1. [Onboard a database](docs/query-slo.md#onboard-a-database): add its host and database files under `targets`. Its SLOs come from the host's environment (dev, test or prod) unless you set your own.
1. Follow the [setup guide](docs/shadow-pipeline.md#set-up) to create the Jenkins jobs and credentials.
1. Leave `mode` as `observe` until the breaches it logs look right, then change it to `active`.