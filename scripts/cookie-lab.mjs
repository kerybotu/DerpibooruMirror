import http from 'node:http';
import { randomBytes, createHmac } from 'node:crypto';
import { createServer } from '../src/server.mjs';

// Deliberately synthetic fixture. Bind only to loopback and never reuse production data.
const [, , role, portText, upstreamText] = process.argv;
const port = Number(portText);
const bind = '127.0.0.1';
const origin = p => 'http://' + bind + ':' + p;
const key = randomBytes(32);
const sign = s => createHmac('sha256', key).update(s).digest('hex');
const cookies = header => Object.fromEntries((header || '').split(';').map(s => s.trim().split(/=(.*)/s, 2)).filter(p => p.length === 2));
const html = `<!doctype html><meta charset=utf-8><title>Mirror Cookie Lab</title>
<h1>Mirror Cookie Lab</h1><p>Synthetic local data only. Each button shows a redacted result.</p>
<button data-url="/set">Set / rotate cookies</button> <button data-url="/status">Read status</button>
<button data-url="/deep/status">Path status</button> <button data-url="/delete">Delete cookies</button>
<button data-url="/redirect">Follow redirect</button>
<button data-method="POST">POST</button> <button data-method="PUT">PUT</button>
<button data-method="PATCH">PATCH</button> <button data-method="DELETE">DELETE</button>
<pre id="result"></pre><script>
const out = document.querySelector('#result');
function read(name) { return document.cookie.split('; ').find(x => x.startsWith(name+'='))?.split('=')[1]; }
for (const b of document.querySelectorAll('button')) b.onclick = async () => {
  const method = b.dataset.method;
  const csrf = read('lab_csrf');
  const options = method ? {method, headers: {'content-type':'application/json', ...(csrf ? {'x-csrf-token': csrf} : {})}, body:'{"test":true}'} : {};
  const response = await fetch(b.dataset.url || '/write', options);
  out.textContent = JSON.stringify({status:response.status, redirected:response.redirected,
    httpOnlyVisible: Boolean(read('lab_auth')), csrfVisible:Boolean(csrf), result:await response.json()}, null, 2);
};
</script>`;
function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid lab listener');
let server;
if (role === 'upstream') {
  server = http.createServer(async (req, res) => {
    const path = new URL(req.url, origin(port)).pathname;
    const raw = req.headers.cookie || '';
    const c = cookies(raw);
    if (path === '/') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
    if (path === '/health') return json(res, 200, { service: 'synthetic-cookie-upstream' });
    if (path === '/set') {
      const csrf = randomBytes(18).toString('hex');
      return json(res, 200, { issued: 6 }, { 'set-cookie': [
        'lab_auth=' + sign(csrf) + '; Path=/; HttpOnly; SameSite=Lax', 'lab_csrf=' + csrf + '; Path=/; SameSite=Strict',
        'lab_path=root; Path=/', 'lab_path=deep; Path=/deep', 'lab_secure=probe; Path=/; Secure; SameSite=None',
        'lab_part=probe; Path=/; Secure; SameSite=None; Partitioned',
      ] });
    }
    if (path === '/delete') return json(res, 200, { deletionIssued: true }, { 'set-cookie': [
      'lab_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0', 'lab_csrf=; Path=/; SameSite=Strict; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
      'lab_path=; Path=/; Max-Age=0', 'lab_path=; Path=/deep; Max-Age=0',
      'lab_secure=; Path=/; Secure; SameSite=None; Max-Age=0',
      'lab_part=; Path=/; Secure; SameSite=None; Partitioned; Max-Age=0',
    ] });
    if (path === '/redirect') return res.writeHead(303, { location: origin(port) + '/status' }).end();
    const authenticated = Boolean(c.lab_csrf && c.lab_auth === sign(c.lab_csrf));
    const status = { authenticated, pathCookies: raw.split(';').filter(p => p.trim().startsWith('lab_path=')).length,
      secureCookiePresent: Boolean(c.lab_secure), partitionedCookiePresent: Boolean(c.lab_part) };
    if (path === '/status' || path === '/deep/status') return json(res, 200, status);
    if (path === '/write') {
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8192) return json(res, 413, { ok: false });
      }
      const expected = process.env.LAB_LOGICAL_ORIGIN || origin(port);
      const match = req.headers.host === new URL(expected).host && req.headers.origin === expected &&
        req.headers.referer?.startsWith(expected + '/');
      const ok = authenticated && Boolean(c.lab_csrf) && req.headers['x-csrf-token'] === c.lab_csrf && match;
      return json(res, ok ? 200 : 403, { ok, authenticated, sourceHeadersMatch: Boolean(match), bytes, method: req.method });
    }
    return json(res, 404, { ok: false });
  });
} else if (role === 'proxy' || role === 'anubis-proxy') {
  const upstreamPort = Number(upstreamText);
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1024 || upstreamPort > 65535) throw new Error('Invalid loopback upstream');
  const logical = role === 'anubis-proxy' ? process.env.LAB_LOGICAL_ORIGIN : null;
  const app = createServer({
    server: { host: bind, port, secure: false },
    upstream: { origin: origin(upstreamPort), host: logical ? new URL(logical).host : null, logical_origin: logical, tls_verify: true, timeout_ms: 10000 },
    client: { origin: origin(port) },
    cookies: { allow: ['lab_auth','lab_path','lab_secure','lab_part'], csrf: ['lab_csrf'] },
    anubis: { enabled: Boolean(logical), supported_version: '1.27.0', cookie_prefix: 'techaro.lol-anubis' },
  });
  app.engine.on('cookie-policy', e => {
    if ((e.counts.received || e.counts.application || e.counts.csrf || e.counts.anubis)) console.log(JSON.stringify(e));
  });
  app.engine.on('anubis-challenge', ({ requestId, version, supported }) => console.log(JSON.stringify({ type: 'challenge', requestId, version, supported })));
  app.engine.on('upstream-response', ({ requestId, statusCode }) => console.log(JSON.stringify({ type: 'upstream-response', requestId, statusCode })));
  server = app.server;
} else throw new Error('Expected upstream, proxy or anubis-proxy');
server.listen(port, bind, () => console.log(JSON.stringify({ service: role, pid: process.pid, address: origin(port) })));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
