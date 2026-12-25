// Serves the web pages and the inventory, read from targets/, jenkins/, the docs and the pipeline's own records on every request. It never changes a file.
//
//   npm start          http://localhost:3000, or set PORT
//
// It has no sign-in, so it only accepts connections from this computer.
const fs = require('fs');
const http = require('http');
const path = require('path');
const yaml = require('js-yaml');
const targets = require('../module/lib/targets');
const pipelines = require('./pipelines');
const jenkins = require('./jenkins');
const insight = require('./insight');
const docs = require('./docs');

// Only these files are ever served, plus the pictures in the docs.
const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/logo-light.png': ['../../assets/pronoia-logo-light.png', 'image/png'],
  '/logo-dark.png': ['../../assets/pronoia-logo-dark.png', 'image/png'],
  '/favicon.ico': ['../../assets/favicon.ico', 'image/x-icon'],
  '/favicon-32x32.png': ['../../assets/favicon-32x32.png', 'image/png'],
};

function create(root, settings = process.env) {
  const statuses = jenkins(settings);
  return http.createServer(async (req, res) => {
    const send = (status, type, body, policy = "default-src 'self'; frame-ancestors 'none'") => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': policy });
      res.end(body);
    };
    // Stops another website open in the same browser from reading the inventory through a domain that points here.
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return send(403, 'text/plain', 'Open this at http://localhost');
    let pathname, searchParams;
    try { ({ pathname, searchParams } = new URL(req.url, 'http://localhost')); } catch { return send(400, 'text/plain', 'Bad address'); }
    if (req.method !== 'GET') return send(405, 'text/plain', 'Method not allowed');
    if (pathname === '/api/inventory') {
      try { return send(200, 'application/json', JSON.stringify(targets(yaml, root).inventory())); } catch (e) {
        console.error(e);
        return send(500, 'application/json', JSON.stringify({ error: "The targets folder can't be read" }));
      }
    }
    if (pathname === '/api/insight') {
      try { return send(200, 'application/json', JSON.stringify(insight(targets(yaml, root).inventory(), settings))); } catch (e) {
        console.error(e);
        return send(500, 'application/json', JSON.stringify({ error: "The pipeline's records can't be read" }));
      }
    }
    if (pathname === '/api/docs' || pathname === '/api/docs/image') {
      const name = searchParams.get('name');
      try {
        const found = pathname === '/api/docs/image' ? docs().image(name) : name ? docs().page(name) : docs().contents();
        if (!found) return send(404, 'application/json', JSON.stringify({ error: `There is no page for ${name}. Only files linked from README.md have one` }));
        // A diagram can hold its own styles, but nothing in it may run or load.
        if (found.type) return send(200, found.type, found.body, "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        return send(200, 'application/json', JSON.stringify({ ...found, menu: docs().menu() }));
      } catch (e) {
        console.error(e);
        return send(500, 'application/json', JSON.stringify({ error: "The docs can't be read" }));
      }
    }
    if (pathname === '/api/jenkins') return send(200, 'application/json', JSON.stringify(await statuses(pipelines())));
    const page = Object.hasOwn(PAGES, pathname) && PAGES[pathname];
    const file = page && path.join(__dirname, 'public', page[0]);
    if (!file || !fs.existsSync(file)) return send(404, 'text/plain', 'Not found');
    send(200, page[1], fs.readFileSync(file));
  });
}

if (require.main === module) {
  if (fs.existsSync(path.join(__dirname, '.env'))) process.loadEnvFile(path.join(__dirname, '.env')); // variables already set win
  const port = Number(process.env.PORT) || 3000;
  create().on('error', e => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Set PORT to another one.` : e.message);
    process.exit(1);
  }).listen(port, '127.0.0.1', () => console.log(`Open http://localhost:${port}`));
}
module.exports = { create };
