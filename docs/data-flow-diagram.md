# Data flow diagram

Production sends out two things: scheduled backups and workload history. Only an approved change comes back in, through the pipeline.

Backups are restored and masked on a schedule to make a golden copy. When a query repeatedly misses its SLO, a thin clone of that copy is created for testing, then destroyed.

![data-flow-diagram](../assets/shadow-tuning-data-flow.svg)

Three design rules:

- The AI never sees customer rows. It gets SQL text, plans, object definitions and statistics. Literals in SQL, bind values and histogram endpoints can still contain real data, so scrub those too.
- The AI never touches production. Fixes reach prod only through your review and pipeline.
- The replay decides, not the AI. A fix must help its target query without slowing the rest of the workload, writes included.