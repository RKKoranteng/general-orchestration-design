# Repo structure

What each folder and file in this repo is for.

```text
general-orchestration-design/
├── assets/                          # Diagrams, logos and the browser tab's icon
│   ├── architecture.svg             # The whole system
│   └── shadow-tuning-data-flow.svg  # How data moves through a tuning run
├── docs/                            # Design and setup guides
│   ├── about.md                     # Overview and main parts
│   ├── data-flow-diagram.md         # Data flow and its design rules
│   ├── query-slo.md                 # How SLOs are set, and how to onboard a database
│   ├── releases.md                  # How versions are numbered and released
│   ├── repo-structure.md            # This page
│   └── shadow-pipeline.md           # Setup, safety, test status and limits
├── jenkins/                         # The Jenkins jobs
│   ├── golden-copy.Jenkinsfile      # Daily: refreshes each masked golden copy
│   ├── shadow-env.Jenkinsfile       # By hand: rehearses, builds or removes a shadow server
│   ├── slo-monitor.Jenkinsfile      # Every 5 minutes: finds breaches and follows approved fixes
│   └── tune.Jenkinsfile             # On a breach: runs one tuning run
├── module/                          # Reads queries, plans and statistics from each database engine
│   ├── cli.js                       # Runs a module by hand
│   ├── lib/
│   │   ├── common.js                # Shared checks, such as refusing to change a non-shadow server
│   │   └── targets.js              # Loads targets, and merges lifecycle and database SLOs
│   ├── mysql/                       # MySQL capture
│   ├── oracle/                      # Oracle capture; not yet run on a real database
│   ├── postgres/
│   │   ├── index.js                 # PostgreSQL capture, and applying its settings to a copy
│   │   └── tuning.js                # Replays the workload and builds test indexes
│   ├── sqlserver/                   # SQL Server capture; not yet run on a real database
│   └── test/                        # Unit tests
├── pipeline/                        # Monitoring, shadow copies, testing and delivery
│   ├── deliver.js                   # Follows a fix after its pull request: deploy, check, roll back
│   ├── monitor.js                   # Checks queries against their SLOs
│   ├── shadow.js                    # Builds and removes shadow servers and golden copies
│   ├── tune.js                      # Runs a tuning run, from capture to pull request
│   ├── lib/
│   │   ├── advisor.js               # Asks Claude for index designs
│   │   ├── config.js                # Checks the settings before anything is built
│   │   ├── delivery.js              # Writes the fix package and opens the pull request
│   │   ├── environments.js          # Provides a thin clone or a full restore
│   │   ├── evaluate.js              # Decides which breaches start a run
│   │   ├── gate.js                  # Decides whether a fix passes
│   │   ├── guardrails.js            # Checks each design and writes its SQL
│   │   ├── production.js            # The monitor's read-only production queries
│   │   ├── runs.js                  # Keeps track of runs and their files
│   │   ├── scrub.js                 # Removes literal values before anything reaches the AI
│   │   ├── ssh.js                   # Connects to shadow servers
│   │   ├── vbox.js                  # Snapshots, clones and removes VirtualBox servers
│   │   └── workspace.js             # Prepares the infra repo and Terraform for a run
│   ├── steps/                       # Scripts that Terraform calls
│   │   ├── engine.js                # Installs the database engine
│   │   ├── restore.js               # Copies the restore script to the server and runs it
│   │   └── restore-postgres.sh      # Isolates the server, then restores and masks the backup
│   ├── terraform/                   # Builds the shadow server, engine and database
│   └── test/                        # Unit tests
├── targets/                        # What to watch: environments, hosts and databases
│   ├── database/                   # One file per database, linked to its host
│   ├── hosts/                      # One file per host, linked to its lifecycle
│   ├── lifecycle/                  # One file per environment, with its starting SLOs
│   └── template/                   # Copy this to onboard a database
├── ui/                             # Web pages: breached queries and inventory
│   ├── server.js                   # Serves the pages and the inventory
│   ├── docs.js                     # Turns the Markdown files into pages
│   ├── insight.js                  # Lists breached queries and how far each fix has got
│   ├── pipelines.js                # Lists the Jenkins jobs from their scripts
│   ├── jenkins.js                  # Asks Jenkins which jobs need attention
│   ├── sample.js                   # Made-up results, shown until real ones exist
│   ├── public/                     # The page, its styles and its script
│   └── test/                       # Unit tests
├── .gitignore                       # Files that Git leaves out
├── CHANGELOG.md                     # What changed in each version
├── CONTRIBUTING.md                  # Development standards
├── LICENSE.txt                      # What others may do with this project
├── README.md                        # Start here
└── ROADMAP.md                       # Current status and what's planned
```

Not shown: `module` and each of its engine folders have a `README.md`. `module`, `pipeline` and `ui` are separate Node.js packages, so each has its own `package.json` and lock file.

Files created by a run aren't kept in this repo. They go to `C:\ProgramData\shadow-pipeline`, or to `SHADOW_HOME` if you set it.
