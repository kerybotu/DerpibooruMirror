import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { ProxyEngine, SessionManager, RoutePolicy, UrlRewriter } from '../src/index.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function request(port, path, options = {}) {
  const { method = 'GET', headers = {}, body = null } = options;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.once('error', reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

function multipartBody() {
  const boundary = '----codex-post-test-boundary';
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="title"\r\n\r\nhello\r\n'),
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="fixture.bin"\r\nContent-Type: application/octet-stream\r\n\r\n'),
    Buffer.from([0, 1, 2, 127, 128, 255]),
    Buffer.from('\r\n--' + boundary + '--\r\n'),
  ]);
  return { boundary, body };
}

test('POST requests preserve method, headers, bodies, sessions, responses and redirect semantics', async (t) => {
  const observations = [];
  let targetOrigin = null;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://upstream.test');
    const record = {
      method: req.method,
      path: url.pathname,
      search: url.search,
      contentType: req.headers['content-type'] || null,
      contentLength: req.headers['content-length'] || null,
      cookie: req.headers.cookie || null,
      origin: req.headers.origin || null,
      referer: req.headers.referer || null,
      host: req.headers.host || null,
      body,
    };
    observations.push(record);

    if (url.pathname === '/set-cookie') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['upstream_session=alpha; Path=/; HttpOnly'] });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (url.pathname === '/status/204') { res.writeHead(204); return res.end(); }
    if (url.pathname === '/status/201') { res.writeHead(201, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ created: true })); }
    if (url.pathname === '/status/403') { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('forbidden'); }
    if (url.pathname === '/status/429') { res.writeHead(429, { 'retry-after': '3' }); return res.end('rate-limited'); }
    if (url.pathname.startsWith('/redirect/')) {
      const code = Number(url.pathname.split('/').at(-1));
      res.writeHead(code, { location: targetOrigin + '/redirect-target?from=' + code });
      return res.end();
    }
    if (url.pathname === '/disconnect') return req.socket.destroy();
    if (url.pathname === '/vote' && (record.origin !== targetOrigin || record.referer !== targetOrigin + '/images/42')) {
      res.writeHead(403); return res.end('origin rejected');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      method: req.method,
      path: url.pathname,
      search: url.search,
      bodyBase64: body.toString('base64'),
      bodyBytes: body.length,
      contentType: req.headers['content-type'] || null,
      cookie: req.headers.cookie || null,
      origin: req.headers.origin || null,
      referer: req.headers.referer || null,
      host: req.headers.host || null,
    }));
  });
  const upstreamPort = await listen(upstream);
  const target = 'http://127.0.0.1:' + upstreamPort;
  targetOrigin = target;
  const publicOrigin = 'http://mirror.test';
  const policy = new RoutePolicy({ main: { target, publicOrigin, cookies: { allow: ['upstream_session'] } } });
  const sessions = new SessionManager({ secure: false });
  const rewriter = new UrlRewriter({ publicOrigin, upstreamOrigins: [{ upstreamOrigin: target, mirrorOrigin: publicOrigin }] });
  const engine = new ProxyEngine({ sessionManager: sessions, urlRewriter: rewriter, proxyTimeoutMs: 500, timeoutMs: 1000 });
  const bodyEvents = [];
  engine.on('request-body', (event) => bodyEvents.push(event));
  const mirror = http.createServer((req, res) => engine.handle(req, res, { route: policy.get('main') }));
  const mirrorPort = await listen(mirror);
  t.after(async () => {
    mirror.closeAllConnections();
    upstream.closeAllConnections();
    await close(mirror);
    await close(upstream);
  });

  await t.test('JSON POST preserves bytes, query, method and content type', async () => {
    const body = Buffer.from(JSON.stringify({ action: 'favorite', id: 42 }));
    const result = await request(mirrorPort, '/actions?source=test', { method: 'POST', headers: { 'content-type': 'application/json', origin: publicOrigin, referer: publicOrigin + '/page' }, body });
    assert.equal(result.status, 200);
    const payload = JSON.parse(result.body);
    assert.equal(payload.method, 'POST');
    assert.equal(payload.path, '/actions');
    assert.equal(payload.search, '?source=test');
    assert.deepEqual(Buffer.from(payload.bodyBase64, 'base64'), body);
    assert.equal(payload.contentType, 'application/json');
    assert.equal(observations.at(-1).origin, targetOrigin);
    assert.equal(observations.at(-1).referer, targetOrigin + '/page');
  });

  await t.test('urlencoded, multipart and binary POST bodies remain byte exact', async () => {
    const form = Buffer.from('comment=hello+world&rating=5');
    const formResult = await request(mirrorPort, '/comment', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(form.length) }, body: form });
    assert.deepEqual(Buffer.from(JSON.parse(formResult.body).bodyBase64, 'base64'), form);

    const multipart = multipartBody();
    const multipartResult = await request(mirrorPort, '/upload', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=' + multipart.boundary, 'content-length': String(multipart.body.length) }, body: multipart.body });
    assert.deepEqual(Buffer.from(JSON.parse(multipartResult.body).bodyBase64, 'base64'), multipart.body);

    const binary = crypto.randomBytes(128 * 1024 + 17);
    const binaryResult = await request(mirrorPort, '/binary', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: binary });
    assert.deepEqual(Buffer.from(JSON.parse(binaryResult.body).bodyBase64, 'base64'), binary);
  });

  await t.test('vote maps only the configured browser origin and referer to the upstream', async () => {
    const body = Buffer.from('{"direction":"up"}');
    const referer = publicOrigin + '/images/42';
    const vote = (origin, referer) => request(mirrorPort, '/vote', {
      method: 'POST', headers: { 'content-type': 'application/json', origin, referer }, body,
    });
    const accepted = await vote(publicOrigin, referer);
    assert.equal(accepted.status, 200);
    assert.deepEqual(observations.at(-1).body, body);
    assert.equal(observations.at(-1).method, 'POST');
    assert.equal(observations.at(-1).origin, targetOrigin);
    assert.equal(observations.at(-1).referer, targetOrigin + '/images/42');

    const foreign = publicOrigin + '.attacker.test';
    const rejected = await vote(foreign, foreign + '/images/42');
    assert.equal(rejected.status, 403);
    assert.equal(observations.at(-1).origin, foreign);
    assert.equal(observations.at(-1).referer, foreign + '/images/42');
    assert.equal((await vote('null', referer)).status, 403);
    assert.equal(observations.at(-1).origin, 'null');
    assert.equal(observations.at(-1).referer, referer);
  });

  await t.test('empty and large POST bodies complete without truncation', async () => {
    const empty = await request(mirrorPort, '/empty', { method: 'POST', headers: { 'content-length': '0' } });
    assert.equal(JSON.parse(empty.body).bodyBytes, 0);
    const large = Buffer.alloc(2 * 1024 * 1024 + 13, 0x5a);
    const result = await request(mirrorPort, '/large', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: large });
    const payload = JSON.parse(result.body);
    assert.equal(payload.bodyBytes, large.length);
    assert.deepEqual(Buffer.from(payload.bodyBase64, 'base64'), large);
    const matching = bodyEvents.filter((event) => event.method === 'POST' && event.complete && event.bodyBytes === large.length);
    assert.ok(matching.length >= 1);
  });

  await t.test('ordinary upstream cookies come from the submitting browser', async () => {
    const set = await request(mirrorPort, '/set-cookie', { method: 'POST', body: Buffer.from('set') });
    const sid = set.headers['set-cookie'].find((value) => value.startsWith('mirror_sid=')).split(';', 1)[0];
    const echoed = await request(mirrorPort, '/cookie-check', { method: 'POST', headers: { cookie: sid + '; upstream_session=alpha' }, body: Buffer.from('check') });
    assert.equal(JSON.parse(echoed.body).cookie, 'upstream_session=alpha');
    const other = await request(mirrorPort, '/cookie-check', { method: 'POST', body: Buffer.from('check') });
    assert.equal(JSON.parse(other.body).cookie, null);
  });

  await t.test('upstream status codes and empty responses are preserved', async () => {
    const created = await request(mirrorPort, '/status/201', { method: 'POST', body: Buffer.from('create') });
    assert.equal(created.status, 201);
    assert.deepEqual(JSON.parse(created.body), { created: true });
    const empty = await request(mirrorPort, '/status/204', { method: 'POST', body: Buffer.from('no-content') });
    assert.equal(empty.status, 204);
    assert.equal(empty.body.length, 0);
    const forbidden = await request(mirrorPort, '/status/403', { method: 'POST', body: Buffer.from('deny') });
    assert.equal(forbidden.status, 403);
    const limited = await request(mirrorPort, '/status/429', { method: 'POST', body: Buffer.from('retry') });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers['retry-after'], '3');
  });

  await t.test('all redirect status codes are returned without automatic replay', async () => {
    for (const code of [301, 302, 303, 307, 308]) {
      const body = Buffer.from('redirect-' + code);
      const result = await request(mirrorPort, '/redirect/' + code, { method: 'POST', body });
      assert.equal(result.status, code);
      assert.equal(result.headers.location, publicOrigin + '/redirect-target?from=' + code);
    }
    assert.equal(observations.filter((entry) => entry.path === '/redirect-target').length, 0);
  });

  await t.test('diagnostics report completed request body sizes without sensitive values', async () => {
    const before = bodyEvents.length;
    const payload = Buffer.from('diagnostic-body');
    await request(mirrorPort, '/diagnostic', { method: 'POST', headers: { cookie: 'secret-cookie=should-not-log', authorization: 'Bearer secret-token' }, body: payload });
    const event = bodyEvents.slice(before).find((item) => item.bodyBytes === payload.length);
    assert.ok(event);
    assert.equal(event.complete, true);
    assert.equal(JSON.stringify(event).includes('secret-cookie'), false);
    assert.equal(JSON.stringify(event).includes('secret-token'), false);
  });

  await t.test('upstream disconnect is surfaced as an error, not a success', async () => {
    const result = await request(mirrorPort, '/disconnect', { method: 'POST', body: Buffer.from('will-fail') });
    assert.equal(result.status, 502);
  });
});
