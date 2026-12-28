import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { ClientGateway, UpstreamGateway, ProxyEngine, SessionManager } from '../src/index.mjs';
import { clientAddress, createDerpibooruBackoff, handleManualContinue, isDerpibooruApi, trustedTunnelPeers } from '../src/derpibooru-backoff.mjs';
import { createServer } from '../src/server.mjs';

async function listen(t, handler) {
  const server = typeof handler === 'function' ? http.createServer(handler) : handler;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('real HTTP backoff returns local HTML and suppresses upstream dispatch across routes', async t => {
  let time = 100, count = 0;
  const gate = createDerpibooruBackoff({ now: () => time, wallNow: () => 0 });
  const upstream = await listen(t, (req, res) => {
    count++;
    if (req.url.startsWith('/fail')) return res.writeHead(500).end('upstream-only');
    if (req.url === '/api/challenge') return res.writeHead(501, { 'content-type': 'text/html; charset=utf-8' }).end('challenge-only');
    if (req.url === '/other501') return res.writeHead(501, { 'content-type': 'text/html' }).end('ordinary-501');
    res.end('ok');
  });
  const engine = new ProxyEngine({ sessionManager: new SessionManager(), responsePolicy({ req, res, ...event }) {
    const state = gate.observe(event);
    if (state) gate.reply(req, res, state);
    return Boolean(state);
  } });
  let origin;
  let gateway;
  origin = await listen(t, (req, res) => {
    const state = gate.blocked(req.url);
    if (state) return gate.reply(req, res, state);
    void gateway.handle(req, res);
  });
  gateway = new ClientGateway({ publicOrigin: origin, upstreamGateway: new UpstreamGateway({ engine }),
    route: { target: upstream, publicOrigin: origin } });
  const get = (path, method = 'GET') => fetch(origin + path, { method });
  const check = async (path, code, retry, forbidden) => {
    const r = await get(path);
    assert.equal(r.status, code);
    assert.equal(r.headers.get('retry-after'), String(retry));
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.headers.get('content-type'), /^text\/html/);
    const body = await r.text();
    assert.match(body, /id="countdown" data-remaining=/);
    assert.match(body, /window\.setInterval\(update, 1000\)/);
    assert.match(body, /<main aria-labelledby="title">/);
    assert.match(body, /<meta name="viewport"/);
    assert.match(body, /max-width: 420px/);
    assert.match(body, /&#35831;&#27714;&#26242;&#26102;&#26242;&#20572;/);
    assert.match(body, /冷却剩余时间/);
    assert.match(body, /&middot; DerpibooruMirror/);

    assert.ok(!body.includes(forbidden));
  };
  await check('/api/challenge', 501, 5, 'challenge-only');
  await check('/api/other', 501, 5, 'upstream-only');
  await check('/', 503, 5, 'upstream-only');
  assert.equal(count, 1);
  time += 5000;
  assert.equal(await (await get('/other501')).text(), 'ordinary-501');
  await check('/fail', 503, 900, 'upstream-only');
  time += 4000;
  const head = await get('/api/x', 'HEAD');
  assert.equal(head.status, 503);
  assert.equal(head.headers.get('retry-after'), '896');
  assert.equal(await head.text(), '');
  assert.equal((await get('/write', 'POST')).status, 503);
  assert.equal(count, 3);
  time += 896000;
  assert.equal(await (await get('/')).text(), 'ok');
  assert.equal(count, 4);
});

test('API classification and restart grace are bounded', () => {
  assert.equal(isDerpibooruApi('/api/v1/json?x=/'), true);
  assert.equal(isDerpibooruApi('/api'), true);
  assert.equal(isDerpibooruApi('/x?next=/api/'), false);
  assert.equal(isDerpibooruApi('/apix/'), false);
  let time = 0;
  const gate = createDerpibooruBackoff({ now: () => time, bootQuiet: true });
  assert.equal(gate.blocked('/').remaining, 900000);
  time += 900000;
  assert.equal(gate.blocked('/'), null);
});

test('trusted Cloudflare client identity gets a per-IP pause and one explicit safe continuation', async t => {
  let time = 100;
  let challenged = true;
  let upstreamCount = 0;
  const gate = createDerpibooruBackoff({ now: () => time, wallNow: () => 0 });
  const upstream = await listen(t, (req, res) => {
    upstreamCount++;
    if (challenged && req.url.startsWith('/api/')) return res.writeHead(501, { 'content-type': 'text/html' }).end('upstream-challenge');
    res.end('upstream-ok');
  });
  const engine = new ProxyEngine({ sessionManager: new SessionManager(), responsePolicy({ req, res, ...event }) {
    const decision = gate.observe({ ...event, clientId: req.mirrorClientId, method: req.method });
    if (decision) gate.reply(req, res, decision);
    return Boolean(decision);
  } });
  let gateway;
  const peers = trustedTunnelPeers(['127.0.0.1']);
  const origin = await listen(t, (req, res) => {
    req.mirrorClientId = clientAddress(req, peers);
    if (req.url === '/__mirror/continue') return void handleManualContinue(req, res, gate, req.mirrorClientId);
    const decision = gate.blocked(req.url, req.mirrorClientId);
    if (decision) return gate.reply(req, res, decision);
    void gateway.handle(req, res);
  });
  gateway = new ClientGateway({ publicOrigin: origin, upstreamGateway: new UpstreamGateway({ engine }),
    route: { target: upstream, publicOrigin: origin } });
  const request = (ip, path, options = {}) => fetch(origin + path, { ...options, redirect: 'manual',
    headers: { 'cf-connecting-ip': ip, ...(options.headers || {}) } });
  const first = await request('198.51.100.11', '/api/v1/json/search/images?q=cat');
  assert.equal(first.status, 501);
  const firstHtml = await first.text();
  assert.match(firstHtml, /<form method="post" action="\/__mirror\/continue">/);
  assert.match(firstHtml, /歇一会儿吧，太快了/);
  const token = firstHtml.match(/name="token" value="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(token);
  assert.doesNotMatch(firstHtml, /198\.51\.100\.11/);
  const other = await request('198.51.100.22', '/api/v1/json/search/images');
  assert.equal(other.status, 501);
  assert.equal(upstreamCount, 1);
  const early = await request('198.51.100.11', '/__mirror/continue', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  });
  assert.equal(early.status, 501);
  const queued = await early.text();
  assert.match(queued, /name="token"/);
  assert.match(queued, /data-remaining="5"/);
  assert.match(queued, /true && form\) form\.submit\(\)/);
  time += 5000;
  challenged = false;
  const otherAfter = await request('198.51.100.22', '/api/v1/json/search/images');
  assert.equal(otherAfter.status, 200);
  const blockedAgain = await request('198.51.100.11', '/api/v1/json/search/images');
  assert.equal(blockedAgain.status, 501);
  assert.equal(upstreamCount, 2);
  for (const [ip, wrongToken] of [['198.51.100.22', token], ['198.51.100.11', 'invalid']]) {
    const invalid = await request(ip, '/__mirror/continue', {
      method: 'POST', body: new URLSearchParams({ token: wrongToken }),
    });
    assert.equal(invalid.status, 403);
  }
  const continued = await request('198.51.100.11', '/__mirror/continue', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  });
  assert.equal(continued.status, 303);
  assert.equal(continued.headers.get('location'), '/api/v1/json/search/images?q=cat');
  const target = await request('198.51.100.11', continued.headers.get('location'));
  assert.equal(target.status, 200);
  assert.equal(await target.text(), 'upstream-ok');
  assert.equal(upstreamCount, 3);
  const replay = await request('198.51.100.11', '/__mirror/continue', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  });
  assert.equal(replay.status, 403);
});

test('Cloudflare address is used only from the trusted local tunnel peer and malformed duplicates fall back to peer', () => {
  const req = (peer, headers) => ({ socket: { remoteAddress: peer }, rawHeaders: headers.flatMap(([k, v]) => [k, v]) });
  const peers = trustedTunnelPeers(['127.0.0.1']);
  assert.equal(clientAddress(req('127.0.0.1', [['CF-Connecting-IP', '203.0.113.7']]), peers), '203.0.113.7');
  assert.equal(clientAddress(req('127.0.0.1', [['CF-Connecting-IP', '203.0.113.7'], ['CF-Connecting-IP', '203.0.113.8']]), peers), '127.0.0.1');
  assert.equal(clientAddress(req('10.0.0.9', [['CF-Connecting-IP', '203.0.113.7']]), peers), '10.0.0.9');
  assert.equal(clientAddress(req('::ffff:127.0.0.1', [['CF-Connecting-IP', '2001:0db8:0:0::a']]), peers), '2001:db8::a');
  assert.throws(() => trustedTunnelPeers(['127.0.0.0/8']), /exact IP addresses/);
});

test('the server entry point handles local continuation and never replays a challenged write', async t => {
  const observed = [];
  const upstream = await listen(t, (req, res) => {
    observed.push([req.method, req.url, req.headers['cf-connecting-ip']]);
    if (req.url === '/api/write') return res.writeHead(501, { 'content-type': 'text/html' }).end('upstream challenge');
    res.end('ok');
  });
  const { server } = createServer({
    server: { secure: false },
    upstream: { origin: upstream, tls_verify: true, timeout_ms: 5000 },
    client: { origin: 'http://mirror.test' },
    anubis: { enabled: false },
    derpibooru_backoff: { enabled: true, trusted_tunnel_peers: ['127.0.0.1'] },
  });
  const origin = await listen(t, server);
  const request = (path, { ip = '203.0.113.7', body } = {}) => new Promise((resolve, reject) => {
    const req = http.request(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host: 'mirror.test', 'CF-Connecting-IP': ip,
        ...(body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }) },
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
  const first = await request('/api/write', { body: 'value=fixture' });
  assert.equal(first.status, 501);
  assert.equal(first.headers['x-mirror-backoff'], 'active');
  const token = first.data.match(/name="token" value="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(token);
  assert.equal((await request('/__mirror/continue')).status, 405);
  assert.equal((await request('/__mirror/continue', { body: 'token=' + 'a'.repeat(1100) })).status, 413);
  assert.equal((await request('/')).status, 503);
  await setTimeout(5000);
  assert.equal((await request('/', { ip: '203.0.113.8' })).status, 200);
  const gated = await request('/images?page=2&sort=new');
  assert.equal(gated.status, 503);
  assert.match(gated.data, /冷却结束/);
  assert.match(gated.data, /data-remaining="0"/);
  const resumed = await request('/__mirror/continue', { body: new URLSearchParams({
    token,
  }).toString() });
  assert.equal(resumed.status, 303);
  assert.equal(resumed.headers.location, '/');
  assert.equal((await request(resumed.headers.location)).status, 200);
  assert.deepEqual(observed, [['POST', '/api/write', undefined], ['GET', '/', undefined], ['GET', '/', undefined]]);
});
