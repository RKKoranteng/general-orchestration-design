# About

- [Overview](#overview)
- [The name](#the-name)
- [Architecture](#architecture)
- [How it works](#how-it-works)
- [Modules](#modules)
- [Safety](#safety)

## Overview

Pronoia is a database tuning workflow that finds slow queries, tests fixes on a shadow copy, and prepares the proven ones for production.

The AI proposes fixes, a shadow copy proves them, and a DBA approves them.

Tuning starts when a query repeatedly misses its service level objective (SLO), so problems are addressed before they breach an SLA. Each fix is replayed against the captured workload, and any fix that causes a regression is rejected. Fixes that pass are packaged with a script, test results and a rollback plan.

Only the CI/CD pipeline changes production, and the AI never receives table rows.

The design is database-agnostic: each engine plugs in its own capture, clone, replay and deploy steps.

## The name

**Pronoia** (pro-NOY-ah) is Greek for "foresight" or "taking care of something ahead of time". It fits because every fix is proven on a copy before it reaches production.

## Architecture

![Architecture diagram](../assets/architecture.svg)

## How it works

1. **Detect:** a monitor checks each database's queries against their SLOs every 5 minutes.
2. **Copy:** a confirmed breach creates a temporary, masked copy of production from its backup.
3. **Propose:** Claude suggests indexes from the query, its plan and statistics.
4. **Prove:** the real workload's queries are replayed on the copy before and after each fix. A fix must speed up the slow query without slowing the others.
5. **Approve:** a DBA reviews a pull request with the test results and rollback.
6. **Deploy:** the pipeline applies the index, checks production, and removes it if it didn't help.

The [web pages](../ui/README.md) show each breached query, how far its fix has got, and every environment, host and database that has been added.

## Modules

| Module  | What it does                                           |
|---------|--------------------------------------------------------|
| Capture | Export top queries, plans and statistics               |
| Clone   | Keep a masked golden copy, and thin clone it on breach |
| Replay  | Run the saved queries and report time, reads and plans |
| Deploy  | Apply the change with little locking, and undo it      |

## Safety

- The AI never receives table rows, and literal values are removed from the SQL it sees.
- The AI suggests index designs, not SQL. The pipeline checks each design and writes the SQL itself.
- Test results decide whether a fix passes, not the AI.
- Nothing is deployed without a DBA's approval. Only rollbacks are automatic.
- Each database starts in `observe` mode, which logs breaches and changes nothing.