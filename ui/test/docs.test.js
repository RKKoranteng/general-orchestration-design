const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const docs = require('../docs');

function repo(files, work) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-'));
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
  for (const [f, text] of Object.entries(files)) put(f, text);
  try { return work(docs(root), put); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const find = (nodes, tag) => nodes.flatMap(n => (typeof n === 'string' ? [] : [...(n[0] === tag ? [n] : []), ...find(n.slice(2), tag)]));

test('the list and the pages follow README.md without a rebuild', () => repo({
  'README.md': '# P\n\n## Documentation\n\n- [Guide](docs/guide.md)\n- [Start](#start)\n\n## Start\n\n1. First step. Then [deep](docs/deep.md#a-b)\n', 'docs/guide.md': '# The guide\n\n- [x](#x)\n\nHello. More', 'docs/deep.md': '# D\n\n## A & B\n', 'docs/private.md': '# No',
}, (d, put) => {
  const links = () => find(d.contents().body, 'a').map(a => [a[1].href, a[2][2], a[3][2]]);
  assert.deepEqual(links(), [['#/about/docs/guide.md', 'Guide', 'Hello.'], ['#/about/README.md#start', 'Start', 'First step.']]);
  assert.deepEqual(d.page('docs/guide.md'), { title: 'The guide', topic: undefined, body: [['ul', {}, ['li', {}, ['a', { href: '#/about/docs/guide.md#x' }, 'x']]], ['p', {}, 'Hello. More']] });
  assert(d.page('docs/deep.md') && !d.page('docs/private.md')); // nothing links to the last one
  put('docs/new.md', '# New page');
  put('README.md', '## Documentation\n\n- [New](docs/new.md): it `is` new\n- [Gone](docs/gone.md)\n');
  assert.deepEqual(links(), [['#/about/docs/new.md', 'New', 'It is new']]);
  assert.match(JSON.stringify(d.contents()), /Gone.*File not found/);
  assert.deepEqual([d.page('docs/new.md').title, d.page('docs/guide.md')], ['New page', null]);
  put('README.md', '# No list');
  assert.deepEqual(d.contents(), { version: null, topics: [], body: [] });
  put('README.md', '[c](CHANGELOG.md)\n\n## Documentation\n\n### One\n\n- [c](CHANGELOG.md)\n\n### Two\n\n- just text\n');
  put('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n## 0.2.0 (2027-01-05)\n\n## 0.1.0\n');
  assert.deepEqual(d.contents().version, { text: 'v0.2.0 (2027-01-05)', href: '#/about/CHANGELOG.md#020-2027-01-05' });
  put('README.md', '## Documentation\n\n- [c](CHANGELOG.md)\n\n### How it works\n\nAbout it.\n\n- [a](a.md)\n- [c](CHANGELOG.md)\n\n### Two\n\n- [b](a.md#x)\n\n## Other\n\n### Not a topic\n');
  put('a.md', '# A\n\nOpening.');
  assert.deepEqual(d.contents().topics, [{ title: 'How it works', href: '#/about/topic/how-it-works', text: 'About it.' }, { title: 'Two', href: '#/about/topic/two', text: 'b' }]);
  assert.deepEqual(d.contents().body.map(n => n[1].class), ['cards']);
  assert.deepEqual(d.menu(), [{ title: 'How it works', href: '#/about/topic/how-it-works', pages: [{ title: 'a', href: '#/about/a.md' }, { title: 'c', href: '#/about/CHANGELOG.md' }] }, { title: 'Two', href: '#/about/topic/two', pages: [{ title: 'b', href: '#/about/a.md#x' }] }]);
  const topic = d.page('topic/how-it-works');
  assert.deepEqual([topic.title, topic.isTopic, find(topic.body, 'a').map(a => a[1].href)], ['How it works', true, ['#/about/a.md', '#/about/CHANGELOG.md']]);
  assert.deepEqual([d.page('a.md').topic, d.page('topic/not-a-topic'), d.page('topic/')], [{ title: 'How it works', href: '#/about/topic/how-it-works' }, null, null]);
}));

test('nothing outside the linked docs can be opened, and nothing in one can run', () => repo({
  'README.md': '[a](a.md) [up](../x.md) [env](ui/.env) [js](javascript:alert(1)) ![p](p.png) ![e](.env)\n\n<script>alert(1)</script>\n\n<!-- hidden -->\n', 'a.md': 'x', 'ui/.env': 'SECRET', '.env': 'SECRET', 'p.png': 'png', 'q.png': 'png',
  '.git/config': '[remote "origin"]\n\turl = https://me:s3cret@github.com/o/r.git\n',
}, d => {
  for (const name of ['../x.md', 'ui/.env', '.env', 'b.md', '/etc/passwd', 'C:\\x.md', '__proto__', '', null]) assert.equal(d.page(name), null);
  assert.deepEqual([d.image('p.png').type, d.image('q.png'), d.image('.env')], ['image/png', null, null]);
  const { body } = d.page('README.md'), text = JSON.stringify(body);
  assert.deepEqual(find(body, 'a').map(a => a[1].href), ['#/about/a.md', 'https://github.com/o/r/blob/HEAD/ui/.env']);
  assert(find(body, 'script').length === 0 && text.includes('<script>') && !/s3cret|hidden|javascript|SECRET/.test(text));
}));

test('headings get the names GitHub gives them, and every kind of block is kept', () => repo({
  'README.md': '# T\n\n## Set up\n\n## Set up\n\n1. a\n   - b `c<d>`\n\n| H |\n|---|\n| **x** &amp; y |\n\n```js\nif (a < b) {}\n```\n\n> note\n\n---\n',
}, d => {
  const { body } = d.page('README.md');
  assert.deepEqual(find(body, 'h2').map(h => h[1].id), ['doc-set-up', 'doc-set-up-1']);
  assert.deepEqual(body.map(n => n[0]), ['h2', 'h2', 'ol', 'div', 'pre', 'blockquote', 'hr']);
  assert.deepEqual([find(body, 'pre')[0][2][2], find(body, 'td')[0].slice(2), find(body, 'ul').length], ['if (a < b) {}', [['strong', {}, 'x'], ' & y'], 1]);
  assert.deepEqual(find(body, 'code')[0][2], 'c<d>');
}));

test('the license is a page, with its headings and nothing changed', () => repo({
  'README.md': '# P', 'LICENSE.txt': 'My License\r\n\r\nCopyright (c) *me*\r\n\r\n1. What\r\n\r\nYou may:\r\n\r\n  - use <it>\r\n', 'notes.txt': 'x',
}, d => {
  assert.deepEqual(d.page('LICENSE.txt').body, [['p', {}, 'Copyright (c) ', '*', 'me', '*'], ['h2', { id: 'doc-1-what' }, '1', '.', ' What'], ['p', {}, 'You may:'], ['ul', {}, ['li', {}, 'use ', '<', 'it>']]]);
  assert.deepEqual([d.page('LICENSE.txt').title, d.page('notes.txt')], ['My License', null]);
}));

test("every link in this project's own docs leads somewhere", () => {
  const d = docs(), seen = new Set(), next = ['README.md'], ids = {}, wanted = [];
  while (next.length) {
    const name = next.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const { body } = d.page(name);
    assert(!JSON.stringify(body).includes('(file not found)'), name);
    ids[name] = ['h2', 'h3', 'h4'].flatMap(h => find(body, h)).map(h => h[1].id);
    for (const [, { href }] of find(body, 'a').filter(a => a[1].href.startsWith('#/about/'))) { const [to, anchor] = href.slice('#/about/'.length).split('#'); next.push(to); if (anchor) wanted.push([name, to, anchor]); }
  }
  for (const [from, to, anchor] of wanted) assert(ids[to].includes(`doc-${anchor}`), `${from} links to ${to}#${anchor}`);
  const { topics, version } = d.contents();
  assert(topics.length && version && seen.size > 10);
  for (const t of topics) assert(find(d.page(t.href.slice('#/about/'.length)).body, 'a').length, t.title);
});
