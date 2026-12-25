// Fix package: turns a proven fix into a pull request for the schema repo, in the
// Liquibase format its deploy job already lints, tests, previews and applies.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { scrubSql } = require('./scrub');

const API = () => process.env.GITHUB_API_URL || 'https://api.github.com';
const slug = repo => repo.replace(/\.git$/, '').split(/[\\/]/).slice(-2).join('/');

function git(args, cwd) {
  // The token travels in the environment, so it's never on a command line or on disk.
  const auth = Buffer.from(`x-access-token:${process.env.GITHUB_TOKEN}`).toString('base64');
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`, GIT_CONFIG_KEY_1: 'core.autocrlf', GIT_CONFIG_VALUE_1: 'false' } });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.error ? r.error.message : r.stderr.trim()}`);
  return r.stdout.trim();
}
async function github(method, url, body) {
  const r = await fetch(`${API()}${url}`, { method, headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'shadow-pipeline' }, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`GitHub ${method} ${url} returned ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

// Adds the include after the last index, because the changelog is in dependency order.
function addInclude(changelog, file) {
  if (changelog.includes(`file: ${file}`)) throw new Error(`${file} is already in the changelog`);
  const eol = changelog.includes('\r\n') ? '\r\n' : '\n', lines = changelog.split(/\r?\n/);
  const files = lines.map((l, i) => ({ i, m: /^\s*file:\s*(\S+)/.exec(l) })).filter(x => x.m);
  const last = files.filter(x => x.m[1].startsWith('indexes/')).pop() || files.filter(x => x.m[1].startsWith('tables/')).pop();
  if (!last) throw new Error("Can't tell where indexes go in the changelog");
  let end = last.i;
  while (/^\s{6,}\S/.test(lines[end + 1] || '')) end++;
  lines.splice(end + 1, 0, '  - include:', `      file: ${file}`, '      relativeToChangelogFile: true');
  return lines.join(eol);
}

function writeFix(schemaDir, fix) {
  const file = `indexes/${fix.name}.sql`, target = path.join(schemaDir, file);
  if (fs.existsSync(target)) throw new Error(`${file} already exists in the schema repo`);
  const changelog = path.join(schemaDir, 'changelog.yaml');
  const updated = addInclude(fs.readFileSync(changelog, 'utf8'), file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `--liquibase formatted sql

-- CONCURRENTLY builds the index without blocking writes, and cannot run inside a transaction.
--changeset shadow-tuning:create-${fix.name.replace(/_/g, '-')} runInTransaction:false
--comment: Proposed and tested by the shadow tuning pipeline
${fix.deploy};
--rollback ${fix.rollback};
`);
  fs.writeFileSync(changelog, updated);
  const test = path.join(schemaDir, 'unit-test', 'indexes', `${fix.name}_test.sql`);
  fs.mkdirSync(path.dirname(test), { recursive: true });
  fs.writeFileSync(test, `-- Tests for index ${fix.name}.
-- Runs in a transaction that is rolled back afterwards. The test fails if any statement errors.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = '${fix.name}' AND i.indisvalid
    ) THEN
        RAISE EXCEPTION '${fix.name} is missing or invalid';
    END IF;
END $$;
`);
}

// A new changeset, because one that has run must never be edited. The unit test goes
// too: it checks for an index that is no longer meant to exist. Nothing may be added
// above the --changeset line, or it counts as an edit to the changeset before it.
function writeRollback(schemaDir, fix) {
  const file = path.join(schemaDir, 'indexes', `${fix.name}.sql`);
  if (!fs.existsSync(file)) throw new Error(`indexes/${fix.name}.sql isn't in the schema repo`);
  fs.appendFileSync(file, `
--changeset shadow-tuning:drop-${fix.name.replace(/_/g, '-')} runInTransaction:false
--comment: Removed automatically, because the index didn't help production as it did in testing
${fix.rollback.replace('CONCURRENTLY', 'CONCURRENTLY IF EXISTS')};
--rollback ${fix.deploy};
`);
  fs.rmSync(path.join(schemaDir, 'unit-test', 'indexes', `${fix.name}_test.sql`), { force: true });
}

const signed = n => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
function report({ config, capture, fix, verdict, size, model }) {
  const ms = n => `${n.toFixed(2)} ms`, texts = new Map([capture.query, ...capture.workload].map(q => [q.fingerprint, scrubSql(q.text).replace(/\s+/g, ' ')]));
  const cell = s => (s.length > 90 ? `${s.slice(0, 90)}...` : s).replace(/\|/g, '\\|').replace(/`/g, "'");
  const slow = verdict.queries.find(q => q.fingerprint === capture.fingerprint);
  return `## Add index \`${fix.name}\`

A query on **${config.server}/${config.database}** repeatedly missed its response time target. This index made it **${(-verdict.targetPct).toFixed(0)}% faster** on a masked copy of the database.

\`\`\`sql
${fix.deploy};
\`\`\`

**Slow query** (\`${capture.fingerprint}\`)

\`\`\`sql
${texts.get(capture.fingerprint)}
\`\`\`

**Why this index:** ${fix.reason.replace(/[\r\n]+/g, ' ')}

### Test results

| Check | Result |
|---|---|
| Slow query | ${ms(slow.beforeMs)} to ${ms(slow.afterMs)} (${signed(verdict.targetPct)}) |
| Whole workload | ${signed(verdict.totalPct)} |
| Writes | ${signed(verdict.writePct)} |
| Workload replayed | ${verdict.coverage.toFixed(0)}% of database time |
| Index size | ${(size.bytes / 1048576).toFixed(1)} MB |
| Build time on the copy | ${(size.buildMs / 1000).toFixed(1)} s |

<details><summary>Every query replayed</summary>

| Query | Before | After | Change |
|---|---|---|---|
${verdict.queries.map(q => `| \`${cell(texts.get(q.fingerprint) || q.fingerprint)}\` | ${ms(q.beforeMs)} | ${ms(q.afterMs)} | ${signed(q.changePct)} |`).join('\n')}

</details>

### Before you approve

- The values used in testing were sampled from masked data, so production timings will differ.
- Check that there is disk space for the index, and that building it now suits the workload.
- After it's deployed, the pipeline compares production's timings and removes the index if it doesn't help.

**To undo it by hand:** \`${fix.rollback};\`

Proposed by ${model}, tested and packaged by the shadow tuning pipeline.
`;
}

async function pullRequest({ delivery, workDir, branch, title, body, change }) {
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  git(['clone', '--quiet', '--depth', '1', '--branch', delivery.base, delivery.repo, workDir]);
  try {
    git(['checkout', '--quiet', '-b', branch], workDir);
    await change(path.join(workDir, delivery.schema_path));
    git(['add', '--all', '--', delivery.schema_path], workDir);
    git(['-c', 'user.name=Shadow tuning', '-c', 'user.email=shadow-tuning@users.noreply.github.com', 'commit', '--quiet', '-m', title], workDir);
    // Forced so a run that failed after pushing can be repeated. Only these branches.
    if (!branch.startsWith('shadow-tuning/')) throw new Error(`Refusing to push to ${branch}`);
    git(['push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${branch}`], workDir);
    const pr = await github('POST', `/repos/${slug(delivery.repo)}/pulls`, { title, body, head: branch, base: delivery.base });
    return { number: pr.number, url: pr.html_url };
  } finally { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); }
}
async function pullRequestState(delivery, number) {
  const pr = await github('GET', `/repos/${slug(delivery.repo)}/pulls/${number}`);
  return pr.merged ? 'merged' : pr.state;
}

module.exports = { addInclude, writeFix, writeRollback, report, pullRequest, pullRequestState };
