// Called by Terraform once the server exists. Runs the infra repo's provision.ps1.
const path = require('path');
const { spawnSync } = require('child_process');

const run = require(path.resolve(process.argv[2], 'run.json'));
const { VM_IP, SSH_USER, SSH_KEY } = process.env;
if (!VM_IP) { console.error('Terraform reported no IP address for the server'); process.exit(1); }

const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(run.engineDir, 'provision.ps1'),
  '-Environment', 'shadow', '-VmName', run.id, '-VmIp', VM_IP, '-SshUser', SSH_USER, '-SshKey', SSH_KEY], { stdio: 'inherit' });
if (r.error) console.error(r.error.message);
process.exit(r.status ?? 1);
