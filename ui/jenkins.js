// Asks Jenkins which jobs need attention, for the Insight page. It only reads, and the login never leaves this server.
//
// Set JENKINS_URL, JENKINS_USER and JENKINS_TOKEN, here or in ui/.env.
const RESULTS = { SUCCESS: 'passed', FAILURE: 'failed', UNSTABLE: 'unstable', ABORTED: 'stopped', NOT_BUILT: 'stopped' };
const RUN = 'number,url,result,building,timestamp';
const KEEP_MS = 15000; // one request serves every open page

// The state of a job, or null when there is nothing to report.
function problem(job, everyMinutes, now) {
  if (!job) return { state: 'missing' };
  const last = job.lastBuild, done = job.lastCompletedBuild;
  const details = b => (b ? { at: b.timestamp, url: /^https?:\/\//.test(b.url) ? b.url : '' } : {});
  if (job.buildable === false) return { state: 'off' };
  if (!last) return null;
  // A job that's running again counts by how it went last time.
  if (last.building) {
    const before = done ? RESULTS[done.result] || 'stopped' : 'passed';
    return before === 'passed' ? null : { state: before, ...details(done), again: true };
  }
  const state = RESULTS[last.result] || 'stopped';
  // A schedule that stops is easy to miss, because the last run still says it passed.
  const allowed = everyMinutes < 60 ? everyMinutes * 3 : everyMinutes + 120;
  if (state !== 'passed') return { state, ...details(last) };
  return everyMinutes && now - last.timestamp > allowed * 60000 ? { state: 'late', ...details(last) } : null;
}

module.exports = (settings = process.env) => {
  const { JENKINS_URL: url, JENKINS_USER: user, JENKINS_TOKEN: token } = settings;
  let saved, savedAt = 0;

  async function ask(jobs) {
    let r;
    try {
      const address = `${new URL(url).href.replace(/\/+$/, '')}/api/json?tree=${encodeURIComponent(`jobs[name,buildable,lastBuild[${RUN}],lastCompletedBuild[${RUN}]]`)}`;
      const headers = user && token ? { authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` } : {};
      r = await fetch(address, { headers, redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (r.status === 401 || r.status === 403) return { state: 'error', message: 'Jenkins refused the login. Check JENKINS_USER and JENKINS_TOKEN.' };
      if (r.status !== 200) return { state: 'error', message: `Jenkins answered ${r.status}. Check JENKINS_URL.` };
      const found = (await r.json()).jobs;
      const alerts = jobs.map(p => ({ name: p.name, ...problem(found.find(j => j.name === p.name), p.everyMinutes, Date.now()) })).filter(a => a.state);
      return { state: 'ok', alerts: alerts.sort((a, b) => (b.state === 'failed') - (a.state === 'failed')) };
    } catch (e) {
      console.error(`Jenkins: ${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`);
      if (e.code === 'ERR_INVALID_URL') return { state: 'error', message: "JENKINS_URL isn't a valid address." };
      return { state: 'error', message: r ? "Jenkins sent a reply that can't be read. Check JENKINS_URL." : "Can't reach Jenkins. Check JENKINS_URL and that Jenkins is running." };
    }
  }

  return jobs => {
    if (!url) return Promise.resolve({ state: 'unset' });
    if (!saved || Date.now() - savedAt > KEEP_MS) { savedAt = Date.now(); saved = ask(jobs); }
    return saved;
  };
};
