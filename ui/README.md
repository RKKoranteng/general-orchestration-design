# UI

Web pages that show the queries that breached their SLO and what is onboarded in `targets/`. They never change a file. To add something, see [add a lifecycle](../docs/query-slo.md#add-a-lifecycle) or [onboard a database](../docs/query-slo.md#onboard-a-database).

```powershell
cd ui
npm ci
npm start
```

Then open http://localhost:3000. It starts on the Insight page, and so does the logo. Set `PORT` to use another port.

| Page                 | Shows                                                         |
|----------------------|---------------------------------------------------------------|
| Lifecycles           | Each environment in release order, with its hosts and databases |
| One lifecycle        | Its description, hosts and databases                          |
| Hosts, Databases     | Everything onboarded                                          |
| One host             | Its lifecycle, operating system and databases                 |
| One database         | Its host, lifecycle, engine and mode                          |
| Insight              | Each query that breached its SLO, its status, environment, host and database |
| About                | What Pronoia is, and the project's documentation              |
| One doc              | A Markdown file from this repo                                |

- **Data:** the pages read `targets/` each time, so edits appear within 30 seconds without a restart. `order` in each lifecycle file sets its position.
- **Sample data:** Insight shows made-up results until the pipeline saves its first record on this computer. They're labelled, and go away by themselves. They're in `sample.js`.
- **Documentation:** About shows a box for each `###` heading under `## Documentation` in the main `README.md`, described by the sentence below the heading. It opens a page with a box for each link under that heading. Text after a link describes it, as in `- [Name](file.md): what it covers`. Without any, the box uses the doc's opening sentence. Each Markdown file that README links to, directly or through another one, gets a page. So does `LICENSE.txt`, which the footer links to. They're read each time, so there's nothing to rebuild: edit the files and the pages follow within 30 seconds. Links to other files open on GitHub.
- **Version:** the one on About is the first version heading in `CHANGELOG.md`.
- **Problems:** a file that can't be read, or that links to something missing, is listed at the top of the page and left out of the counts.
- **Finding your way:** Inventory and About have the same side menu. Click a group to open its page and list what's in it, and click it again to hide the list. The links above each title lead back up.
- **Light and dark:** the pages match the computer's setting. The button at the top right switches between the two, and the browser remembers it. Switching back to the computer's setting follows it again.
- **Look:** the colours, fonts and shapes come from [rkkoranteng.com](https://rkkoranteng.com). They are at the top of `public/styles.css`, under the names the site uses. Every page uses the same title area (`panel`) and boxes (`box`) from `public/app.js`, so use those for a new page too.
- **Logo:** the header uses `pronoia-logo-dark.png` in light mode and `pronoia-logo-light.png` in dark mode, both from `assets/`. To change one, replace the file and keep its size and margins. The browser tab's icon is `favicon.ico` and `favicon-32x32.png`, also in `assets/`.
- **Access:** there is no sign-in, so the server only accepts connections from the computer it runs on. It never sends addresses or credential names to the browser.

## Insight statuses

| Status                        | Meaning                                                             |
|-------------------------------|---------------------------------------------------------------------|
| Breached                      | Over its SLO, with no run started. The page says why                |
| Waiting to start              | The Query Tuning job was asked for, but hasn't begun                |
| Building environment          | Copying production to a shadow environment                          |
| Optimizing                    | Asking Claude for fixes and testing them on the copy                |
| Waiting for approval          | A fix passed. A DBA needs to review its pull request                |
| Applying the change           | Approved, and being deployed                                        |
| Checking production           | Deployed, and being measured                                        |
| Fixed                         | Faster in production                                                |
| Faster, but still over its SLO | The fix helped, but not enough                                     |
| Rolling back, Fix rolled back | The fix didn't help production, so it's removed                     |
| Fix turned down               | The pull request was closed without merging                         |
| Index removed                 | Someone removed the index by hand                                   |
| No fix found, Run failed      | The run ended without a fix. For a failure, see the job in Jenkins  |

- **Where it comes from:** the files the pipeline saves in `C:\ProgramData\shadow-pipeline`. Run the UI on the same computer as the Jenkins jobs, or the page only shows samples. If the jobs use `SHADOW_HOME`, set it in `.env` too.
- **What counts as a breach:** `trigger.consecutive_breaches` slow windows in a row. A single slow window isn't listed.
- **How long a query stays:** until it recovers and its fix is finished, then a week more if there was a run.
- **SQL:** values are removed before the pipeline saves it.

## Connect Jenkins

Then Insight warns you when a job needs attention, such as a failed golden copy. It shows nothing when all is well. The job names come from the `// Job:` line at the top of each script in `jenkins/`, and must match the names in Jenkins.

1. In Jenkins, create a user that can only read: *Overall/Read* and *Job/Read*. Sign in as that user and create an API token.
2. Copy `.env.example` to `.env` and fill it in. Git ignores `.env`, and the token stays on the server.
3. Restart the UI, then open **Insight**.

| It says                | Meaning                                                                    |
|------------------------|----------------------------------------------------------------------------|
| Finished with problems | Jenkins marked the run unstable, for example because one database couldn't be reached |
| Stopped early          | Someone cancelled the run, or it reached its time limit                   |
| Overdue                | The last run passed, but a scheduled job has missed later runs             |
| Turned off in Jenkins  | The job is disabled, so it won't run                                       |
| Not found in Jenkins   | No job has that exact name, or the user can't see it. If your jobs are in a folder, add it to `JENKINS_URL` |

Use an `https` address where you can, because the token is sent with each request. If Jenkins uses a private certificate, set `NODE_EXTRA_CA_CERTS` to its CA file before starting the UI.
