// Draws the pages from /api/inventory, /api/insight and /api/docs. The part of the address after # picks the page.
let data = null, error = null;

// Text is always set as text, never as HTML, so nothing in a target file can run here.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) node.setAttribute(k, v);
  node.append(...children.flat());
  return node;
}
// Small line icons, drawn on a 24 by 24 grid.
const ICONS = {
  lifecycles: 'M4 7h9M10 3l4 4-4 4M20 17h-9M14 13l-4 4 4 4',
  hosts: 'M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01',
  databases: 'M4 6c0-4 16-4 16 0s-16 4-16 0M4 6v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0',
  guide: 'M6 3h8l4 4v14H6zM14 3v4h4M9 11h6M9 14h6M9 17h4',
  code: 'M5 5h14v10H5zM2.5 19h19M10.5 8l-2 2 2 2M13.5 8l2 2-2 2',
  flow: 'M4 5h7v5H4zM13 14h7v5h-7zM7.5 10v6.5H13',
  flag: 'M6 21V4h11.5l-2.5 4 2.5 4H6M4 21h4',
  chevron: 'M9 6l6 6-6 6',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', name);
  line.setAttribute('d', ICONS[name]);
  svg.append(line);
  return svg;
}
const badge = (text, kind = '') => (text ? el('span', { class: `badge ${kind}` }, text) : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const url = (...parts) => `#/inventory/${parts.map(encodeURIComponent).join('/')}`;
const lifecycleUrl = name => url('lifecycles', name);
const hostUrl = name => url('hosts', name);
const databaseUrl = d => url('databases', d.host, d.name); // two hosts can have a database with the same name
const current = on => (on ? 'page' : undefined);

// Every page starts the same way: where it is, its title, a sentence about it, and sometimes something on the right.
// The trail lists the pages above this one as [text, address].
function panel(trail, title, { intro, aside = '' } = {}, ...body) {
  document.title = title;
  const crumbs = trail.map(([text, href]) => el('li', {}, href && href !== location.hash ? el('a', { href }, text) : text));
  return [
    el('header', { class: 'title' }, el('div', {}, crumbs.length ? el('nav', { class: 'crumbs', 'aria-label': 'Breadcrumb' }, el('ol', {}, crumbs)) : '', el('h1', {}, title), intro ? el('p', { class: 'intro' }, intro) : ''), aside),
    el('div', { class: 'body' }, ...body),
  ];
}
const chip = name => el('span', { class: 'chip' }, icon(name));
// The one box used on every page: a picture, a name, a sentence and a few short facts.
const box = (picture, title, text, href, facts = []) => el('li', {}, el('a', { class: 'card', href }, chip(picture), el('strong', {}, title), text ? el('span', {}, text) : '', facts.length ? el('div', { class: 'meta' }, facts) : ''));
const boxes = (items, empty, kind = '') => (items.length ? el('ul', { class: `cards ${kind}` }, items) : el('p', { class: 'muted' }, empty));
const group = (title, ...inside) => el('section', {}, el('h2', {}, title), ...inside);

const inLifecycle = r => el('a', { href: lifecycleUrl(r.lifecycle) }, r.lifecycle);
const onHost = name => el('a', { href: hostUrl(name) }, name);
const modeBadge = d => badge(d.mode, d.mode === 'active' ? 'on' : 'watch');
const count = (list, key, name) => list.filter(x => x[key] === name).length;
const lifecycleBoxes = () => boxes(data.lifecycles.map(l => box('lifecycles', l.name, l.description, lifecycleUrl(l.name),
  [badge(plural(count(data.hosts, 'lifecycle', l.name), 'host')), badge(plural(count(data.databases, 'lifecycle', l.name), 'database'))])), 'Add a file to targets/lifecycle to see it here.', 'steps');
// The lifecycle is left out on a page that already says it.
const hostBoxes = (hosts, lifecycle = true) => boxes(hosts.map(h => box('hosts', h.name, h.os, hostUrl(h.name),
  [lifecycle ? badge(h.lifecycle) : '', badge(plural(count(data.databases, 'host', h.name), 'database'))])), 'No hosts yet.');
const databaseBoxes = (databases, lifecycle = true, host = true) => boxes(databases.map(d => box('databases', d.name, host ? `on ${d.host}` : '', databaseUrl(d),
  [lifecycle ? badge(d.lifecycle) : '', badge(d.engine), modeBadge(d)])), 'No databases yet.');

function ago(at) {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${plural(minutes, 'minute')} ago`;
  return minutes < 2880 ? `${plural(Math.round(minutes / 60), 'hour')} ago` : `${plural(Math.round(minutes / 1440), 'day')} ago`;
}
// Jobs that need attention, from /api/jenkins.
let jenkins = { state: 'loading' };
const JOBS = { failed: 'failed', unstable: 'finished with problems', stopped: 'was stopped early', late: 'is overdue. It last ran', missing: "wasn't found in Jenkins", off: 'is turned off in Jenkins' };
// Keeps the times current where they stand, so reading isn't interrupted.
function paint() {
  for (const node of document.querySelectorAll('[data-at]')) node.textContent = `${node.dataset.before} ${ago(Number(node.dataset.at))}`.trim();
}

// The Insight page: queries that breached their SLO, and how far each fix has got, from /api/insight.
let insight = null, insightError = null;
const STEPS = {
  breached: ['bad', 'Breached'], queued: ['busy', 'Waiting to start'], building: ['busy', 'Building environment'], optimizing: ['busy', 'Optimizing'],
  review: ['warn', 'Waiting for approval'], deploying: ['busy', 'Applying the change'], checking: ['busy', 'Checking production'], rolling_back: ['warn', 'Rolling back'],
  done: ['good', 'Fixed'], improved: ['warn', 'Faster, but still over its SLO'], rolled_back: ['bad', 'Fix rolled back'], rejected: ['none', 'Fix turned down'],
  removed: ['warn', 'Index removed'], no_fix: ['warn', 'No fix found'], failed: ['bad', 'Run failed'],
};
const jobAlerts = () => {
  const alerts = jenkins.state === 'unset' && insight.sample ? insight.alerts : jenkins.alerts || [];
  if (jenkins.state === 'error') return el('p', { class: 'note', role: 'status' }, jenkins.message);
  if (alerts.length) return el('div', { class: `note ${alerts.some(a => a.state === 'failed') ? 'bad' : ''}`, role: 'status' }, el('strong', {}, alerts.length === 1 ? 'A Jenkins job needs attention' : `${alerts.length} Jenkins jobs need attention`), el('ul', {}, alerts.map(a => el('li', {},
    a.at ? el('span', { 'data-at': String(a.at), 'data-before': `${a.name} ${JOBS[a.state]}` }) : `${a.name} ${JOBS[a.state]}`, a.again ? '. It is running again now' : '', a.url ? [' ', el('a', { class: 'more', href: a.url, target: '_blank', rel: 'noopener' }, 'Open in Jenkins \u2197')] : ''))));
  return jenkins.state === 'unset' ? el('p', { class: 'lead' }, "Jenkins isn't connected, so failed jobs aren't shown here. See ui/README.md.") : '';
};
const sampleNote = (what, until) => el('p', { class: 'note sample' }, el('strong', {}, 'Sample data. '), `${what} made up, to show how this page will look. They disappear once ${until}.`);
const shownSql = new Set();
const since = (at, before = '') => el('small', { 'data-at': String(at), 'data-before': before });
function time(ms) {
  if (typeof ms !== 'number') return '-';
  return ms >= 1000 ? `${(ms / 1000).toLocaleString('en', { maximumFractionDigits: 1 })} s` : `${ms.toLocaleString('en', { maximumFractionDigits: ms < 10 ? 1 : 0 })} ms`;
}
function sqlCell(q) {
  if (!q.sql) return el('span', { class: 'muted' }, `Query ${q.fingerprint}`);
  if (q.sql.length < 140 && !q.sql.includes('\n')) return el('code', {}, q.sql);
  const key = `${q.host}/${q.database}/${q.fingerprint}`, box = el('details', { class: 'sql', open: shownSql.has(key) ? '' : undefined }, el('summary', {}, el('code', {}, q.sql)));
  box.addEventListener('toggle', () => { if (box.open) shownSql.add(key); else shownSql.delete(key); });
  return box;
}
function insightPage() {
  if (!insight) return el('p', { class: 'muted' }, insightError || 'Loading...');
  const { queries, checked, unchecked } = insight, waiting = queries.filter(q => q.status === 'review').length;
  const where = d => `${d.name} on ${d.host}`;
  const top = [insightError ? el('p', { class: 'note', role: 'status' }, `${insightError} Showing the last known results.`) : ''];
  if (insight.sample) top.push(sampleNote('These results are', 'the SLO Monitor job runs on this computer'));
  top.push(jobAlerts());
  top.push(el('p', { class: 'health', 'data-tone': waiting ? 'warn' : queries.some(q => q.status !== 'done') ? 'none' : 'good' },
    !queries.length ? 'No queries have breached their SLO.' : `${plural(queries.length, 'query', 'queries')} breached ${queries.length === 1 ? 'its' : 'their'} SLO.${waiting ? ` ${waiting} waiting for approval.` : ''}`));
  if (checked && unchecked.length) top.push(el('p', { class: 'note' }, el('strong', {}, 'Not checked in the last 15 minutes: '), unchecked.map(where).join(', '), '. Their queries may be missing or out of date.'));
  if (!queries.length) return el('div', {}, top);
  const linked = q => q.lifecycle && !insight.sample; // sample hosts have no page
  const cell = (label, ...inside) => el('td', { 'data-label': label }, ...inside);
  return el('div', {}, top, el('div', { class: 'scroll queries' }, el('table', {},
    el('thead', {}, el('tr', {}, ['SQL', 'Status', 'Environment', 'Host', 'Database', 'Average time'].map(t => el('th', { scope: 'col' }, t)))),
    el('tbody', {}, queries.map(q => {
      const [tone, label] = STEPS[q.status] || ['none', q.status];
      return el('tr', {},
        cell('SQL', sqlCell(q)),
        cell('Status', el('span', { class: 'state', 'data-tone': tone }, label), q.at ? since(q.at, ['building', 'optimizing'].includes(q.status) ? 'Started' : '') : '', q.detail ? el('small', {}, q.detail) : '',
          q.pr ? el(q.pr.url ? 'a' : 'span', q.pr.url ? { class: 'more', href: q.pr.url, target: '_blank', rel: 'noopener' } : { class: 'more' }, `${q.status === 'review' ? 'Review' : 'See'} pull request #${q.pr.number} \u2197`) : ''),
        cell('Environment', linked(q) ? el('a', { href: lifecycleUrl(q.lifecycle) }, q.lifecycle) : q.lifecycle || '-'),
        cell('Host', linked(q) ? onHost(q.host) : q.host),
        cell('Database', linked(q) ? el('a', { href: databaseUrl({ host: q.host, name: q.database }) }, q.database) : q.database),
        cell('Average time', el('span', {}, time(q.meanMs)), q.targetMs ? el('small', {}, `SLO ${time(q.targetMs)}`) : '', q.since ? since(q.since, 'Breached') : ''));
    })))));
}
async function checkInsight() {
  if (!data || !location.hash.startsWith('#/insight')) return;
  const now = () => JSON.stringify([insight && { ...insight, checked: 0 }, insightError, jenkins]);
  let before = now();
  const jobs = fetch('/api/jenkins').then(r => (r.ok ? r.json() : jenkins)).catch(() => jenkins); // Jenkins can be slow, so the queries don't wait for it
  try {
    const r = await fetch('/api/insight');
    if (r.status === 404) throw new Error('The UI server is running an older version. Restart it.');
    const body = await r.json();
    if (!r.ok) throw new Error(`${body.error}.`);
    insight = body;
    insightError = null;
  } catch (e) { insightError = e instanceof TypeError ? "Can't reach the UI server." : e.message; }
  update();
  jenkins = await jobs;
  update();

  function update() {
    if (!location.hash.startsWith('#/insight')) return;
    // Each check changes the time, which is updated in place, so reading isn't interrupted.
    const line = document.querySelector('.title [data-at]');
    if (line && insight?.checked) line.dataset.at = insight.checked;
    if (now() !== before) { before = now(); draw(); } else paint();
  }
}

const facts = rows => el('dl', { class: 'facts sheet' }, rows.map(([label, value]) => el('div', {}, el('dt', {}, label), el('dd', {}, value || '-'))));
const INVENTORY = ['Inventory', '#/inventory/lifecycles'];
const missing = (what, name, view) => panel([INVENTORY], 'Not found', {}, el('p', {}, `There is no ${what} named ${name}. `, el('a', { href: url(view) }, `See all ${view}`)));

const ABOUT = 'Pronoia is a database tuning workflow that finds slow queries, tests fixes on a shadow copy, and prepares the proven ones for production.';
// The About page and one page for each doc, from /api/docs. What follows a second # is a heading on the page.
let doc = { name: null }, menu = [];
const docName = () => {
  const [route, anchor = ''] = location.hash.slice(1).split('#');
  if (!/^\/about(\/|$)/.test(route)) return null;
  try { return { name: decodeURIComponent(route.slice('/about/'.length)), anchor: decodeURIComponent(anchor) }; } catch { return { name: route, anchor: '' }; }
};
// The server sends each element as [tag, attributes, ...children]. Only these can be made.
const TAGS = new Set('a blockquote br code del div em h2 h3 h4 h5 h6 hr img li ol p pre span strong table tbody td th thead tr ul'.split(' '));
const build = node => (typeof node === 'string' ? node : TAGS.has(node[0]) ? el(node[0], node[1], ...node.slice(2).map(build)) : '');
// The picture on a category's box, from the words in its title.
const topicIcon = title => (/develop|code/i.test(title) ? 'code' : /work|architect/i.test(title) ? 'flow' : /project|release|plan/i.test(title) ? 'flag' : 'guide');
function docPage(name) {
  const loaded = doc.name === name, note = loaded && doc.error ? [el('p', { class: 'note', role: 'status' }, doc.error)] : [];
  const body = loaded && doc.body ? doc.body.map(build) : note.length ? [] : [el('p', { class: 'muted' }, 'Loading...')];
  if (name) {
    const trail = [['About', '#/about'], ...(loaded && doc.topic ? [[doc.topic.title, doc.topic.href]] : [])];
    // A category's first sentence goes under its title, as on every other page.
    const intro = loaded && doc.isTopic && doc.body?.[0]?.[0] === 'p' ? [...body.shift().childNodes] : '';
    const inside = el('div', { class: loaded && doc.isTopic ? 'contents' : 'doc sheet' }, ...body);
    for (const card of inside.querySelectorAll('.card')) card.prepend(chip('guide'));
    return panel(trail, (loaded && doc.title) || (loaded ? name : 'Loading...'), { intro }, ...note, ...(body.length ? [inside] : []));
  }
  const version = loaded && doc.version, topics = (loaded && doc.topics) || [];
  const pages = t => menu.find(m => m.href === t.href)?.pages.length;
  if (topics.length) body.push(boxes(topics.map(t => box(topicIcon(t.title), t.title, t.text, t.href, pages(t) ? [badge(plural(pages(t), 'page'))] : []))));
  const inside = el('div', { class: 'contents' }, ...(body.length || note.length ? body : [el('p', { class: 'muted' }, 'Add a "## Documentation" section to README.md to list it here.')]));
  for (const card of inside.querySelectorAll('.card:not(:has(.chip))')) card.prepend(chip('guide'));
  return panel([['About']], 'Pronoia', { intro: ABOUT, aside: version ? el('a', { class: 'version', href: version.href, title: 'See what changed' }, version.text) : '' }, ...note, group('Documentation', inside));
}
function toHeading(behavior) {
  const at = docName();
  if (at) (at.anchor ? document.getElementById(`doc-${at.anchor}`) : null)?.scrollIntoView({ behavior });
}
async function checkDocs(moved) {
  const at = docName();
  if (!at) return;
  let next;
  try {
    const r = await fetch(`/api/docs${at.name ? `?name=${encodeURIComponent(at.name)}` : ''}`), json = /json/.test(r.headers.get('content-type'));
    const body = json ? await r.json() : { error: 'The UI server is running an older version. Restart it' };
    next = r.ok ? { name: at.name, ...body } : { name: at.name, error: `${body.error}.` };
  } catch { next = { ...(doc.name === at.name ? doc : { name: at.name }), error: "Can't reach the UI server." }; }
  if (docName()?.name !== at.name) return; // moved on while waiting
  if (JSON.stringify(next) !== JSON.stringify(doc)) { doc = next; menu = next.menu || menu; draw(); }
  if (moved) toHeading();
}

const INSIGHT = 'Queries that breached their SLO, and how far each fix has got.';
function page(section, view, name, sub) {
  if (section === 'insight') return panel([], 'Insight', { intro: INSIGHT, aside: insight?.checked ? el('p', { class: 'aside' }, since(insight.checked, 'Last check')) : '' }, insightPage());
  if (view === 'hosts' && name) {
    const h = data.hosts.find(x => x.name === name);
    if (!h) return missing('host', name, view);
    return panel([INVENTORY, ['Hosts', url('hosts')]], h.name, {}, facts([['Lifecycle', inLifecycle(h)], ['Operating system', h.os]]), group('Databases', databaseBoxes(data.databases.filter(d => d.host === name), false, false)));
  }
  if (view === 'databases' && name) {
    const d = data.databases.find(x => x.host === name && x.name === sub);
    if (!d) return missing('database', sub ? `${sub} on ${name}` : name, view);
    return panel([INVENTORY, ['Databases', url('databases')]], d.name, {}, facts([['Lifecycle', inLifecycle(d)], ['Host', onHost(d.host)], ['Engine', badge(d.engine)], ['Mode', modeBadge(d)]]));
  }
  if (view === 'hosts') return panel([INVENTORY], 'Hosts', { intro: 'The servers your databases run on.' }, hostBoxes(data.hosts));
  if (view === 'databases') return panel([INVENTORY], 'Databases', { intro: 'Every database that has been added, and where it runs.' }, databaseBoxes(data.databases));
  if (!name) return panel([INVENTORY], 'Lifecycles', { intro: 'Your environments, in release order.' }, lifecycleBoxes());
  const l = data.lifecycles.find(x => x.name === name);
  if (!l) return missing('lifecycle', name, 'lifecycles');
  return panel([INVENTORY, ['Lifecycles', url('lifecycles')]], l.name, { intro: l.description },
    group('Hosts', hostBoxes(data.hosts.filter(h => h.lifecycle === name), false)), group('Databases', databaseBoxes(data.databases.filter(d => d.lifecycle === name), false)));
}

// The side menu, the same for Inventory and About. Each group's names stay hidden until its button is clicked.
// Clicking it again on its own page hides them.
const open = new Set();
function menuGroup(top, label, picture, here, inside, links) {
  const expanded = open.has(top);
  const button = el('a', { href: top, 'aria-expanded': String(expanded), 'aria-current': current(here === top || (inside && !expanded)) }, icon(picture), label, icon('chevron'));
  button.addEventListener('click', e => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return; // opens a new tab or window instead
    if (here === top && expanded) open.delete(top); else open.add(top);
    draw();
  });
  const items = links.map(([text, href]) => el('li', {}, el('a', { href, 'aria-current': current(here === href) }, text)));
  return el('div', { class: 'group' }, button, el('ul', expanded ? {} : { hidden: '' }, items.length ? items : el('li', { class: 'none' }, 'None yet')));
}
function sidebar(here) {
  const shared = d => data.databases.filter(x => x.name === d.name).length > 1;
  const part = (view, label, links) => menuGroup(url(view), label, view, here, here.startsWith(`${url(view)}/`), links);
  return [
    part('lifecycles', 'Lifecycles', data.lifecycles.map(l => [l.name, lifecycleUrl(l.name)])),
    part('hosts', 'Hosts', data.hosts.map(h => [h.name, hostUrl(h.name)])),
    part('databases', 'Databases', data.databases.map(d => [shared(d) ? `${d.name} (${d.host})` : d.name, databaseUrl(d)])),
  ];
}
const docsSidebar = () => menu.map(t => menuGroup(t.href, t.title, topicIcon(t.title), location.hash, doc.name === docName().name && doc.topic?.href === t.href, t.pages.map(p => [p.title, p.href])));
function drawSide(side, label, groups) {
  const focused = side.contains(document.activeElement) && document.activeElement.hash;
  side.setAttribute('aria-label', label);
  side.hidden = !groups.length;
  side.replaceChildren(...groups);
  if (focused) [...side.querySelectorAll('a')].find(a => a.hash === focused)?.focus();
}

function draw() {
  const [section = 'inventory', view = 'lifecycles', ...raw] = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const [name, sub] = raw.map(part => { try { return decodeURIComponent(part); } catch { return part; } });
  for (const a of document.querySelectorAll('.tabs a')) {
    if (a.hash.startsWith(`#/${section}`)) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  const side = document.getElementById('side'), main = document.getElementById('main');
  if (section === 'about') { // works without the inventory
    drawSide(side, 'Documentation', docsSidebar());
    main.replaceChildren(...docPage(docName().name));
    return;
  }
  drawSide(side, 'Inventory', section === 'insight' || !data ? [] : sidebar(url(...[view, name, sub].filter(Boolean))));
  if (!data) return main.replaceChildren(...panel(section === 'insight' ? [] : [INVENTORY], section === 'insight' ? 'Insight' : 'Inventory', {}, el('p', { class: 'muted' }, error || 'Loading...')));
  const notes = [];
  if (error) notes.push(el('p', { class: 'note', role: 'status' }, `${error} Showing the last known inventory.`));
  if (!side.hidden && data.problems.length) {
    notes.push(el('div', { class: 'note', role: 'status' }, el('strong', {}, `Not included: ${plural(data.problems.length, 'problem')} in targets`), el('ul', {}, data.problems.map(p => el('li', {}, p)))));
  }
  const [title, body] = page(section, view, name, sub);
  body.prepend(...notes);
  main.replaceChildren(title, body);
  paint();
}

// Redraws only when something changed, so reading or tabbing isn't interrupted.
let shown = '';
async function refresh() {
  try {
    const r = await fetch('/api/inventory'), body = await r.json();
    if (!r.ok) throw new Error(`${body.error}.`);
    data = body;
    error = null;
  } catch (e) { error = e instanceof TypeError ? "Can't reach the server." : e.message; }
  const now = JSON.stringify([data, error]);
  if (now !== shown) { shown = now; draw(); }
  checkInsight();
  checkDocs();
}

// Without a page in the address, this is the Insight page. Replaced, so the back button doesn't return to it.
const land = () => { if (/^#?\/?$/.test(location.hash)) history.replaceState(null, '', '#/insight'); };
land();
let before = docName()?.name;
window.addEventListener('hashchange', () => {
  land();
  const now = docName()?.name;
  if (now !== undefined && now === before) return toHeading(); // another heading on the same page
  window.scrollTo(0, 0);
  before = now;
  draw();
  checkInsight();
  checkDocs(true);
});
// Choosing the same heading again doesn't change the address, but should still go there.
document.addEventListener('click', e => { if (e.target.closest?.('.doc a')?.getAttribute('href') === location.hash) toHeading(); });
window.addEventListener('focus', refresh);
setInterval(refresh, 30000);
draw();
checkDocs(true);
refresh();
