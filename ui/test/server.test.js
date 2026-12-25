const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create } = require('../server');

test('serves the inventory live, only the listed files, and no settings', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-'));
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
  put('lifecycle/dev.yml', 'name: dev\n');
  put('hosts/h1.yml', 'lifecycle: dev\naddress: 10.0.0.1\n');
  put('database/a.yml', 'host: h1\ndatabase: app\nengine: postgres\nmonitor: { credentials: secret-id }\n');
  const server = create(root);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const get = (p, o) => fetch(`http://127.0.0.1:${server.address().port}${p}`, o);
  try {
    const text = await (await get('/api/inventory')).text(), first = JSON.parse(text);
    assert.deepEqual([first.lifecycles.length, first.hosts.length, first.databases.length, first.problems.length], [1, 1, 1, 0]);
    assert(!text.includes('secret-id') && !text.includes('10.0.0.1'));
    put('hosts/h2.yml', 'lifecycle: dev\n');
    put('database/b.yml', 'database: x\n');
    const second = await (await get('/api/inventory')).json();
    assert.deepEqual([second.hosts.length, second.databases.length, second.problems.length], [2, 1, 1]);
    for (const p of ['/', '/app.js', '/theme.js', '/styles.css', '/logo-light.png', '/logo-dark.png', '/favicon.ico', '/favicon-32x32.png']) assert.equal((await get(p)).status, 200);
    for (const p of ['/server.js', '/..%2fserver.js', '/constructor', '/..%2fpackage.json']) assert.equal((await get(p)).status, 404);
    assert.equal((await get('/', { method: 'POST' })).status, 405);
    const outside = await new Promise((done, no) => require('http').get({ port: server.address().port, host: '127.0.0.1', path: '/api/inventory', headers: { host: 'evil.example' } }, r => { r.resume(); done(r.statusCode); }).on('error', no));
    assert.equal(outside, 403);
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal((await get('/api/inventory')).status, 500);
  } finally { server.close(); server.closeAllConnections(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('lists every Jenkins job from its script', () => {
  const jobs = require('../pipelines')(), guide = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'shadow-pipeline.md'), 'utf8');
  assert.deepEqual(jobs.map(j => [j.name, j.everyMinutes]), [['Deploy PostgreSQL Schema', 0], ['Golden Copy', 1440], ['Query Tuning', 0], ['Shadow Environment', 0], ['SLO Monitor', 5]]);
  for (const j of jobs) assert(guide.includes(j.name), `${j.name} is not in the setup guide`);
});

test('reports only the jobs that need attention, and never the login', async () => {
  const jenkins = require('../jenkins'), http = require('http'), now = Date.now(), run = (result, minutes, more) => ({ number: 1, url: 'http://j/job/x/1/', result, building: false, timestamp: now - minutes * 60000, ...more });
  const jobs = [['ok', 5], ['late', 5], ['daily', 1440], ['bad', 5], ['partly', 0], ['busy', 5], ['new', 0], ['off', 0], ['gone', 0], ['link', 0], ['first', 0], ['again', 0]].map(([name, everyMinutes]) => ({ name, everyMinutes }));
  const reply = { jobs: [
    { name: 'ok', buildable: true, lastBuild: run('SUCCESS', 4) }, { name: 'late', buildable: true, lastBuild: run('SUCCESS', 60) }, { name: 'daily', buildable: true, lastBuild: run('SUCCESS', 1500) },
    { name: 'bad', buildable: true, lastBuild: run('FAILURE', 60) }, { name: 'partly', buildable: true, lastBuild: run('UNSTABLE', 1) },
    { name: 'busy', buildable: true, lastBuild: run(null, 1, { building: true }), lastCompletedBuild: run('FAILURE', 9) }, { name: 'new', buildable: true, lastBuild: null },
    { name: 'off', buildable: false, lastBuild: run('SUCCESS', 9) }, { name: 'link', buildable: true, lastBuild: run('FAILURE', 1, { url: 'javascript:alert(1)' }) },
    { name: 'first', buildable: true, lastBuild: run(null, 1, { building: true }) }, { name: 'again', buildable: true, lastBuild: run(null, 1, { building: true }), lastCompletedBuild: run('SUCCESS', 9) },
  ] };
  let answer = [200, JSON.stringify(reply)], asked = 0;
  const fake = http.createServer((q, r) => {
    asked++;
    const allowed = q.headers.authorization === `Basic ${Buffer.from('viewer:s3cret').toString('base64')}` && q.method === 'GET' && q.url.startsWith('/job/db/api/json?tree=');
    r.writeHead(allowed ? answer[0] : 403, { location: 'http://elsewhere.example/' });
    r.end(allowed ? answer[1] : '');
  });
  await new Promise(done => fake.listen(0, '127.0.0.1', done));
  const settings = { JENKINS_URL: `http://127.0.0.1:${fake.address().port}/job/db/`, JENKINS_USER: 'viewer', JENKINS_TOKEN: 's3cret' };
  const quiet = console.error;
  console.error = () => {};
  try {
    const read = jenkins(settings), found = await read(jobs);
    const alert = name => found.alerts.find(a => a.name === name);
    assert.deepEqual(found.alerts.map(a => [a.name, a.state]), [['bad', 'failed'], ['busy', 'failed'], ['link', 'failed'], ['late', 'late'], ['partly', 'unstable'], ['off', 'off'], ['gone', 'missing']]);
    assert.deepEqual([alert('busy').again, alert('busy').at, alert('link').url, alert('bad').url], [true, now - 9 * 60000, '', 'http://j/job/x/1/']);
    await read(jobs);
    assert.equal(asked, 1);
    assert(!JSON.stringify(found).includes('s3cret'));
    for (const [reply, words] of [[[302, ''], /answered 302/], [[500, ''], /answered 500/], [[200, '<html>'], /can't be read/], [[200, '{}'], /can't be read/]]) { answer = reply; assert.match((await jenkins(settings)(jobs)).message, words); }
    assert.match((await jenkins({ ...settings, JENKINS_TOKEN: 'wrong' })(jobs)).message, /refused the login/);
    assert.match((await jenkins({ JENKINS_URL: 'jenkins' })(jobs)).message, /valid address/);
    assert.match((await jenkins({ JENKINS_URL: 'http://127.0.0.1:1' })(jobs)).message, /Can't reach/);
    assert.deepEqual(await jenkins({ JENKINS_URL: '' })(jobs), { state: 'unset' });
  } finally { console.error = quiet; fake.close(); fake.closeAllConnections(); }
});
