# Development standards

How to change Pronoia without weakening what keeps production safe.

- [Safety rules](#safety-rules)
- [Code](#code)
- [Tests](#tests)
- [Index changes](#index-changes)
- [Docs](#docs)
- [Web pages](#web-pages)
- [Git and releases](#git-and-releases)

## Safety rules

A change must never break these:

- **Production is read only.** Only the deployment pipeline changes it, after a DBA approves the pull request. Rollbacks are the one exception: they run automatically.
- **Changes to a copy check where they are first.** Code that restores, masks or applies settings refuses a server whose name doesn't start with `shadow-`.
- **No real data reaches the AI.** Table rows are never sent, and SQL goes through `pipeline/lib/scrub.js` first. In a capture, anything that may hold real values goes under `sensitive`.
- **The AI never writes SQL.** It suggests a design. `pipeline/lib/guardrails.js` checks it and writes the statement.
- **Test results decide.** `pipeline/lib/gate.js` passes or rejects a fix, not the AI.
- **`observe` changes nothing.** In that mode, breaches are only recorded.
- **No secrets in the repo.** Target files hold the name of a Jenkins credential, never its value. Local settings go in `.env`, which Git ignores.

## Code

- Use Node.js 20 or later and plain JavaScript with `require`. There is no build step.
- Use what Node.js provides before adding a package. Commit the lock file with any package change.
- Start each file with a comment that says what it does and, if it's a command, how to run it. Comment on why, not what.
- Write errors that say what's wrong and, where possible, how to fix it.
- Put code where it belongs:

| Folder     | For                                                |
|------------|----------------------------------------------------|
| `module`   | Anything specific to one database engine's capture |
| `pipeline` | Monitoring, shadow copies, testing and delivery    |
| `ui`       | The web pages, which only read                     |
| `jenkins`  | When jobs run and with which credentials           |

[Repo structure](docs/repo-structure.md) describes each file. To support another database, see [add an engine](module/README.md#add-an-engine).

## Tests

`module`, `pipeline` and `ui` each have their own tests. Run them in each folder you changed:

```powershell
npm ci
npm test
```

- Tests use Node's own test runner and live in each folder's `test` folder.
- Add a test when you change a decision, such as what counts as a breach or whether a fix passes.
- When you fix a bug, add a test that fails without the fix.
- Unit tests don't need a database, Jenkins or the internet. If a change needs a real one to prove it works, say what you ran it on.
- Keep [what has been tested](docs/shadow-pipeline.md#what-has-been-tested) true.

## Index changes

The pipeline writes these itself. Follow the same rules if you change how it does, or write one by hand:

- Name an index `idx_<table>_<columns>`, in lowercase, with at most 63 characters.
- Create and drop indexes with `CONCURRENTLY`, so writes aren't blocked.
- Give every change a rollback.
- Never edit a change that has been deployed. Add a new one instead.

## Docs

- Update the docs in the same change as the code.
- Add anything a user would notice to the [changelog](CHANGELOG.md).
- To show a new doc on the About page, link it under a heading in the Documentation section of the [README](README.md#documentation).
- Use plain words and short sentences.

## Web pages

- The pages never change a file, and the server only accepts connections from the computer it runs on.
- Start each page with `panel` and show items with `box`, both in `ui/public/app.js`, so every page looks the same.
- Use the colors at the top of `ui/public/styles.css`. Check light mode, dark mode and a phone's width.
- Add text as text, never as HTML.

## Git and releases

- Work goes into `main`. Jenkins runs the `release` branch, so nothing on `main` runs until it's released.
- Don't push to branches that start with `shadow-tuning/`. The pipeline uses them for its fixes.
- Keep each commit to one change, and start its message with a verb, such as "add terraform scripts".
- To publish a version, follow [releases](docs/releases.md).
