// Called by Terraform once the engine is installed. Copies the restore script to
// the server and runs it there. Secrets go over SSH's stdin, never a command line.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseBackupLocation } = require('../lib/config');

const runDir = path.resolve(process.argv[2]);
const run = require(path.join(runDir, 'run.json'));
const { VM_IP, SSH_USER, SSH_KEY, BACKUP_KEY, DB_OWNER_PASSWORD } = process.env;
const remote = '/tmp/shadow-restore';
const options = ['-i', SSH_KEY, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
  '-o', `UserKnownHostsFile=${path.join(runDir, 'known_hosts').replace(/\\/g, '/')}`, '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30'];

function check(what, command, args, input) {
  const r = spawnSync(command, args, { input, stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'] });
  if (r.error) throw r.error;
  if (r.status !== 0) { console.error(`${what} failed (exit code ${r.status})`); process.exit(1); }
}

const target = `${SSH_USER}@${VM_IP}`;
const staging = path.join(runDir, 'restore');
fs.mkdirSync(staging, { recursive: true });
// Windows checkouts may have CRLF line endings, which bash can't run.
const copy = (from, to) => fs.writeFileSync(path.join(staging, to), fs.readFileSync(from, 'utf8').replace(/\r\n/g, '\n'));
copy(path.join(__dirname, 'restore-postgres.sh'), 'restore-postgres.sh');
copy(run.maskingFile, 'masking.sql');

const backup = parseBackupLocation(run.backupLocation);
const values = {
  STANZA: run.stanza, REPO_HOST: backup.host, REPO_PORT: backup.port, REPO_USER: backup.user, REPO_PATH: backup.path,
  REPO_KEY: fs.readFileSync(BACKUP_KEY, 'utf8').replace(/\r\n/g, '\n').trimEnd(),
  TARGET_TIME: run.breachAt === 'latest' ? 'latest' : run.breachAt.replace('T', ' ').replace(/\.\d+Z$|Z$/, '+00'),
  MAX_AGE_HOURS: String(run.maxBackupAgeHours), TIMEOUT_MIN: String(run.timeoutHours * 60),
  DB_NAME: run.database, DB_OWNER: run.owner, DB_OWNER_PASSWORD,
};
const input = Object.entries(values).map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}\n`).join('') + 'END -\n';

check('Preparing the server', 'ssh', [...options, target, `rm -rf ${remote} && mkdir -m 700 ${remote}`]);
check('Copying the restore script', 'scp', [...options, '-q', path.join(staging, 'restore-postgres.sh'), path.join(staging, 'masking.sql'), `${target}:${remote}/`]);
check('The restore', 'ssh', [...options, target, `sudo bash ${remote}/restore-postgres.sh`], input);
