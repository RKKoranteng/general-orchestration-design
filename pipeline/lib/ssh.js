// SSH to shadow servers. The database accepts its administrator only from the server
// itself, so the pipeline reaches it through a tunnel.
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

let keyChecked = false;
function options(runDir) {
  const key = process.env.SSH_KEY;
  if (process.platform === 'win32' && !keyChecked) {
    // Windows OpenSSH refuses a private key that other users can read.
    // The account is named by its id, because a service's USERNAME isn't its account.
    const sid = /S-1-[\d-]+/.exec(spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).stdout || '');
    if (!sid) throw new Error("Can't tell which account this is, to protect the SSH key");
    spawnSync('icacls', [key, '/inheritance:r', '/grant:r', `*${sid[0]}:F`], { stdio: 'ignore' });
    keyChecked = true;
  }
  return ['-i', key, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${path.join(runDir, 'known_hosts').replace(/\\/g, '/')}`,
    '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30'];
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function command(run, runDir, script) {
  const r = spawnSync('ssh', [...options(runDir), `${process.env.SSH_USER}@${run.ip}`, script], { encoding: 'utf8', timeout: 120000 });
  if (r.error || r.status !== 0) throw new Error(`A command on ${run.id} failed: ${r.error ? r.error.message : r.stderr.trim()}`);
  return r.stdout;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const accepts = port => new Promise(resolve => {
  const s = net.connect(port, '127.0.0.1').once('connect', () => { s.destroy(); resolve(true); }).once('error', () => resolve(false));
});

// Retries, because a clone answers SSH some seconds after it has an address.
async function tunnel(run, runDir, remotePort = 5432) {
  for (let attempt = 0; attempt < 24; attempt++) {
    const port = await freePort();
    const child = spawn('ssh', [...options(runDir), '-o', 'ExitOnForwardFailure=yes', '-N', '-L', `127.0.0.1:${port}:127.0.0.1:${remotePort}`, `${process.env.SSH_USER}@${run.ip}`], { stdio: 'ignore' });
    let ended = false;
    child.once('exit', () => { ended = true; }).once('error', () => { ended = true; });
    for (let i = 0; i < 24 && !ended; i++) {
      if (await accepts(port)) return { port, close: () => child.kill() };
      await sleep(500);
    }
    child.kill();
    await sleep(5000);
  }
  throw new Error(`Can't reach ${run.id} over SSH`);
}

module.exports = { command, tunnel, options };
