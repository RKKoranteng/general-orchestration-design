// Turns the repo's Markdown files into pages for the UI. Nothing is built or saved: files are read on
// every request, so a page always matches its file.
//
// The About page shows a box for each "###" heading under "## Documentation" in README.md. It opens a page
// with a box for each link under that heading. A box describes its doc with the text after the link, or else
// with the doc's opening sentence. Every .md file that README.md
// links to, directly or through another one, gets a page, and so does LICENSE.txt. No other file can be opened.
const fs = require('fs');
const path = require('path');
const { marked } = require('marked');

const ROOT = path.join(__dirname, '..');
const IMAGES = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const HOME = 'README.md', SECTION = 'documentation', CHANGES = 'CHANGELOG.md', TOPIC = 'topic/', LICENSE = 'LICENSE.txt';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '\u00a9' };
const decode = text => text.replace(/&(?:#(\d{1,6})|(\w+));/g, (all, code, name) => (code ? String.fromCodePoint(Math.min(code, 0x10ffff)) : Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : all));
const plain = tokens => (tokens || []).map(t => (t.tokens ? plain(t.tokens) : t.type === 'html' ? '' : decode(t.text || ''))).join('');
// The same names GitHub gives headings, so links written for GitHub work here.
const slug = text => text.toLowerCase().trim().replace(/[^\p{L}\p{N}_\- ]/gu, '').replace(/ /g, '-');
const same = (t, anchor) => t.type === 'heading' && slug(plain(t.tokens)) === anchor;
// A heading's own part of a file, up to the next heading of its level.
function section(tokens, anchor) {
  const start = tokens.findIndex(t => same(t, anchor));
  if (start < 0) return [];
  const end = tokens.findIndex((t, i) => i > start && t.type === 'heading' && t.depth <= tokens[start].depth);
  return tokens.slice(start + 1, end < 0 ? undefined : end);
}
function opening(tokens) {
  const first = tokens.find(t => t.type === 'paragraph') || tokens.find(t => t.type === 'list')?.items[0];
  const text = first ? plain(first.tokens).replace(/\s+/g, ' ').trim() : '';
  return (/^.*?[.!?](?=\s|$)/.exec(text) || [text])[0];
}
// The license is plain text. Its first line is the title, and a numbered line on its own is a heading.
const fromText = text => text.replace(/\r\n/g, '\n').replace(/[\\`*_<[\]]/g, '\\$&').replace(/^(\d+)\. (.+)\n(?=\n)/gm, '## $1\\. $2\n').replace(/^/, '# ');
const walk = (tokens, visit) => marked.walkTokens(tokens, visit);

module.exports = (root = ROOT) => {
  const base = fs.realpathSync(root);
  // Where a link in a file points: outside, or a file in the repo.
  function resolve(from, href) {
    if (/^(https?|mailto):/i.test(href)) return { outside: href };
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) return {}; // such as javascript:
    const [target, anchor = ''] = href.split('#');
    let name;
    try { name = target ? path.posix.normalize(path.posix.join(path.posix.dirname(from), decodeURIComponent(target))) : from; } catch { return {}; }
    if (name.startsWith('..') || path.posix.isAbsolute(name) || name.includes('\\')) return {};
    const file = path.join(base, name);
    // A link in the file system must not lead out of the repo either.
    const inside = fs.existsSync(file) && fs.realpathSync(file).startsWith(base + path.sep);
    return { name, anchor, exists: inside, isPage: inside && (name === LICENSE || /\.md$/i.test(name)) && fs.statSync(file).isFile() };
  }

  // Every page and picture that can be reached from README.md.
  function find() {
    const pages = new Map(), images = new Set(), next = fs.existsSync(path.join(base, LICENSE)) ? [LICENSE, HOME] : [HOME];
    while (next.length) {
      const name = next.pop();
      if (pages.has(name)) continue;
      const text = fs.readFileSync(path.join(base, name), 'utf8'), tokens = marked.lexer(name === LICENSE ? fromText(text) : text);
      pages.set(name, tokens);
      walk(tokens, t => {
        if (t.type !== 'link' && t.type !== 'image') return;
        const to = resolve(name, t.href);
        if (t.type === 'link' && to.isPage) next.push(to.name);
        if (t.type === 'image' && to.exists && IMAGES[path.extname(to.name).toLowerCase()]) images.add(to.name);
      });
    }
    return { pages, images };
  }

  // The project on GitHub, for links to files that aren't pages. Only the owner and name are taken, never a login.
  function github() {
    const config = path.join(base, '.git', 'config');
    const m = fs.existsSync(config) && /url\s*=\s*\S*github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\s*$/m.exec(fs.readFileSync(config, 'utf8'));
    return m ? `https://github.com/${m[1]}/${m[2]}` : '';
  }

  // Markdown as a list of [tag, attributes, ...children], which the browser builds without any HTML.
  function convert(tokens, from, images) {
    const project = github(), used = Object.create(null);
    const encode = name => name.split('/').map(encodeURIComponent).join('/');
    const all = list => (list || []).flatMap(one);
    const link = t => {
      const to = resolve(from, t.href), text = all(t.tokens);
      if (to.outside) return [['a', { href: to.outside, target: '_blank', rel: 'noopener' }, ...text]];
      if (to.isPage) return [['a', { href: `#/about/${encode(to.name)}${to.anchor ? `#${to.anchor}` : ''}` }, ...text]];
      if (to.exists && project) return [['a', { href: `${project}/blob/HEAD/${encode(to.name)}`, target: '_blank', rel: 'noopener' }, ...text]];
      return to.exists ? text : [...text, ['span', { class: 'muted' }, ' (file not found)']];
    };
    const image = t => {
      const to = resolve(from, t.href);
      if (images.has(to.name)) return [['img', { src: `/api/docs/image?name=${encodeURIComponent(to.name)}`, alt: decode(t.text) }]];
      return to.outside ? [['a', { href: to.outside, target: '_blank', rel: 'noopener' }, decode(t.text) || to.outside]] : [decode(t.text)];
    };
    const heading = t => {
      const name = slug(plain(t.tokens)), n = used[name] = (used[name] ?? -1) + 1;
      return [[`h${Math.min(6, Math.max(2, t.depth))}`, { id: `doc-${name}${n ? `-${n}` : ''}` }, ...all(t.tokens)]];
    };
    const item = t => ['li', t.task ? { class: 'task' } : {}, ...(t.task ? [t.checked ? '\u2611 ' : '\u2610 '] : []), ...all(t.tokens.filter(x => x.type !== 'checkbox'))];
    const cells = (tag, row) => ['tr', {}, ...row.map(c => [tag, {}, ...all(c.tokens)])];
    const make = {
      heading, link, image,
      paragraph: t => [['p', {}, ...all(t.tokens)]],
      list: t => [[t.ordered ? 'ol' : 'ul', t.ordered && t.start > 1 ? { start: String(t.start) } : {}, ...t.items.map(item)]],
      table: t => [['div', { class: 'scroll' }, ['table', {}, ['thead', {}, cells('th', t.header)], ['tbody', {}, ...t.rows.map(r => cells('td', r))]]]],
      code: t => [['pre', { tabindex: '0' }, ['code', {}, t.text]]],
      blockquote: t => [['blockquote', {}, ...all(t.tokens)]],
      hr: () => [['hr', {}]], br: () => [['br', {}]],
      strong: t => [['strong', {}, ...all(t.tokens)]], em: t => [['em', {}, ...all(t.tokens)]], del: t => [['del', {}, ...all(t.tokens)]],
      codespan: t => [['code', {}, t.text]],
      text: t => (t.tokens ? all(t.tokens) : [decode(t.text)]),
      escape: t => [decode(t.text)],
      html: t => (/^\s*<!--/.test(t.raw) ? [] : [t.raw]), // shown as written, never as HTML
    };
    const one = t => (make[t.type] ? make[t.type](t) : []);
    return all(tokens);
  }

  // A list where every item starts with a link becomes boxes. Any other list stays a list.
  function boxes(list, pages) {
    const links = list.items.map(item => { const inline = item.tokens[0]?.tokens || []; return { link: inline[0], rest: plain(inline.slice(1)) }; });
    if (!links.every(l => l.link?.type === 'link')) return null;
    return ['ul', { class: 'cards' }, ...links.map(({ link, rest }) => {
      const to = resolve(HOME, link.href), [a] = convert([link], HOME, new Set()), title = ['strong', {}, plain(link.tokens)];
      const written = rest.replace(/^[\s:\u2013\u2014-]+/, '').replace(/^./, c => c.toUpperCase()), tokens = to.isPage ? pages.get(to.name) : [];
      const text = written || opening(to.anchor ? section(tokens, to.anchor) : tokens) || (to.outside ? new URL(to.outside).host : '');
      if (a[0] !== 'a') return ['li', {}, ['span', { class: 'card' }, title, ['span', {}, to.exists ? text : 'File not found']]];
      return ['li', {}, ['a', { ...a[1], class: 'card' }, title, ['span', {}, text]]];
    })];
  }

  // The "###" headings under "## Documentation", each with what's below it. Anything above the first has no title.
  function topics(pages) {
    const found = [{ title: '', tokens: [] }];
    for (const t of section(pages.get(HOME), SECTION)) {
      if (t.type === 'heading' && t.depth === 3) found.push({ title: plain(t.tokens), tokens: [] }); else found.at(-1).tokens.push(t);
    }
    return found.map(t => ({ ...t, name: TOPIC + slug(t.title) }));
  }
  const show = (tokens, { pages, images }) => tokens.flatMap(t => { const cards = t.type === 'list' && boxes(t, pages); return cards ? [cards] : convert([t], HOME, images); });
  const linksIn = tokens => { const links = []; walk(tokens, t => { if (t.type === 'link') links.push(t); }); return links; };

  // The newest version in the changelog, such as "## 0.1.0 (unreleased)".
  function version(pages) {
    for (const t of pages.get(CHANGES) || []) {
      const text = t.type === 'heading' && t.depth === 2 ? plain(t.tokens).trim() : '', m = /^\[?v?(\d+\.\d+\.\d+[\w.+-]*)\]?(.*)$/.exec(text);
      if (m) return { text: `v${m[1]}${m[2]}`, href: `#/about/${CHANGES}#${slug(text)}` };
    }
    return null;
  }

  return {
    // The boxes for the About page, and the project's version.
    contents() {
      const found = find(), [first, ...rest] = topics(found.pages);
      // Without a description under its heading, a box lists the docs in it.
      const describe = t => { const text = t.tokens.find(x => x.type === 'paragraph'); return text ? plain(text.tokens) : linksIn(t.tokens).map(l => plain(l.tokens)).join(', '); };
      return { version: version(found.pages), topics: rest.map(t => ({ title: t.title, href: `#/about/${t.name}`, text: describe(t) })), body: show(first.tokens, found) };
    },
    // The side menu: each category and the docs in it.
    menu() {
      const { pages, images } = find();
      const items = t => linksIn(t.tokens).map(l => [plain(l.tokens), convert([l], HOME, images)[0]]).filter(([, a]) => a[0] === 'a' && a[1].href.startsWith('#/about/'));
      return topics(pages).slice(1).map(t => ({ title: t.title, href: `#/about/${t.name}`, pages: items(t).map(([title, a]) => ({ title, href: a[1].href })) }));
    },
    page(name) {
      const found = find(), { pages, images } = found, all = topics(pages).slice(1), tokens = pages.get(name);
      const topic = all.find(t => t.name === name);
      if (topic) return { title: topic.title, isTopic: true, body: show(topic.tokens, found) };
      if (!tokens) return null;
      const home = all.find(t => linksIn(t.tokens).some(l => resolve(HOME, l.href).name === name)); // where its back link goes
      const first = tokens.findIndex(t => t.type === 'heading' && t.depth === 1); // shown as the page's title
      return { title: first < 0 ? name : plain(tokens[first].tokens), topic: home && { title: home.title, href: `#/about/${home.name}` }, body: convert(tokens.filter((t, i) => i !== first), name, images) };
    },
    image(name) {
      return find().images.has(name) ? { type: IMAGES[path.extname(name).toLowerCase()], body: fs.readFileSync(path.join(base, name)) } : null;
    },
  };
};
