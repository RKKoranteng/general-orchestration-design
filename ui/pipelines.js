// Lists the Jenkins jobs to check, read from the jenkins/*.Jenkinsfile scripts. It never contacts Jenkins.
// A job's name is on the "// Job:" line at the top of its script.
const fs = require('fs');
const path = require('path');

const JENKINS = path.join(__dirname, '..', 'jenkins');
const everyMinutes = cron => Number((/^H\/(\d+) \* \* \* \*$/.exec(cron) || [])[1]) || (/^(?:H|\d+) \d+ \* \* \*$/.test(cron) ? 1440 : 0);

module.exports = (dir = JENKINS) => {
  const jobs = {};
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.Jenkinsfile'))) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8'), crons = [...text.matchAll(/\bcron\('([^']+)'\)/g)];
    const name = (/^\/\/ Job: *(.+?)\s*$/m.exec(text) || [])[1] || file.replace('.Jenkinsfile', '');
    jobs[name] = crons.length === 1 ? everyMinutes(crons[0][1]) : 0; // 0 when it has no schedule, or one this can't read
    // Jobs it starts, such as the schema deployment, whose script is in another repo.
    for (const [, started] of text.matchAll(/^\s*\w+_JOB\s*=\s*'([^']+)'/gm)) jobs[started] ??= 0;
  }
  return Object.entries(jobs).map(([name, minutes]) => ({ name, everyMinutes: minutes })).sort((a, b) => a.name.localeCompare(b.name));
};
