// VirtualBox: golden copies and thin clones. A linked clone shares its parent's disk
// and stores only what changes, so it takes seconds however large the database is.
// Every function that changes a server accepts only shadow names.
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = process.env.VBOX_MSI_INSTALL_PATH || 'C:\\Program Files\\Oracle\\VirtualBox\\';
const RUN_ID = /^shadow-[a-z0-9-]+-\d{14}$/;
const SNAPSHOT = 'golden';
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function vbox(args, { allowFailure = false } = {}) {
  const r = spawnSync(path.join(DIR, 'VBoxManage.exe'), args, { encoding: 'utf8', timeout: 600000 });
  if (r.error) throw new Error(`VBoxManage ${args[0]}: ${r.error.message}`);
  if (r.status !== 0 && !allowFailure) throw new Error(`VBoxManage ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout || '';
}
function own(id) { if (!RUN_ID.test(id)) throw new Error(`${id} isn't a shadow server`); return id; }
const exists = id => vbox(['list', 'vms']).split('\n').some(l => l.startsWith(`"${id}" `));
const running = id => vbox(['list', 'runningvms']).split('\n').some(l => l.startsWith(`"${id}" `));

function waitUntil(test, seconds, what) {
  for (let i = 0; i < seconds; i += 2) { const v = test(); if (v) return v; pause(2000); }
  throw new Error(`Timed out waiting for ${what}`);
}

// Shuts the server down cleanly first, so the database files in the snapshot are complete.
function seal(id) {
  own(id);
  if (running(id)) {
    vbox(['controlvm', id, 'acpipowerbutton']);
    waitUntil(() => !running(id), 300, `${id} to shut down`);
    pause(3000);
  }
  vbox(['snapshot', id, 'take', SNAPSHOT]);
}
function thinClone(from, id) {
  vbox(['clonevm', own(from), '--snapshot', SNAPSHOT, '--options', 'link', '--name', own(id), '--register']);
}
function start(id) {
  // The address reported before the shutdown would otherwise look current.
  vbox(['guestproperty', 'delete', own(id), '/VirtualBox/GuestInfo/Net/0/V4/IP'], { allowFailure: true });
  vbox(['startvm', id, '--type', 'headless']);
  return waitUntil(() => (/^Value:\s*(\d+\.\d+\.\d+\.\d+)/.exec(vbox(['guestproperty', 'get', id, '/VirtualBox/GuestInfo/Net/0/V4/IP'], { allowFailure: true })) || [])[1], 300, `${id} to get an address`);
}
function remove(id) {
  if (!exists(own(id))) return;
  if (running(id)) { vbox(['controlvm', id, 'poweroff'], { allowFailure: true }); pause(3000); }
  vbox(['unregistervm', id, '--delete'], { allowFailure: true });
  if (exists(id)) throw new Error(`Can't remove ${id}. A golden copy can't be removed while a clone uses it`);
}

module.exports = { DIR, exists, seal, thinClone, start, remove };
