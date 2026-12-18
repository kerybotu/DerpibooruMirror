import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { ClientGateway, UpstreamGateway, ProxyEngine, SessionManager, RoutePolicy } from '../src/index.mjs';

async function listen(t, listener) {
  const server = http.createServer(listener);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return 'http://127.0.0.1:' + server.address().port;
}
async function setup(t, upstream, options = {}) {
  const { route: extra, ...engineOptions } = options;
  const client = 'https://mirror.example.test';
  const route = { target: upstream, publicOrigin: client, cookies: { allow: ['app', '__Host-auth', 'part'], csrf: ['csrf'] }, ...extra };
  const events = [];
  const engine = new ProxyEngine({ sessionManager: new SessionManager(), ...engineOptions });
  engine.on('cookie-policy', event => events.push(event));
  const gw = new ClientGateway({ upstreamGateway: new UpstreamGateway({ engine }), publicOrigin: client, route });
  const url = await listen(t, (req, res) => void gw.handle(req, res));
  return { url, route, events, send: (path, opts) => fetch(url + path, { redirect: 'manual', ...opts }) };
}
const pairs = (response, filter = () => true) => response.headers.getSetCookie().filter(filter).map(line => line.split(';', 1)[0]).join('; ');

test('headers are kept separate on all methods, redirects and errors; conflicts are quarantined', async t => {
  const source = await listen(t, (req, res) => {
    const status = Number(req.url.slice(1));
    res.writeHead(status, { 'set-cookie': [
      'app=root; Path=/; Domain=127.0.0.1; HttpOnly; Expires=Tue, 19 Jan 2038 03:14:07 GMT',
      'app=nested; Path=/deep; Secure; SameSite=Strict',
      'csrf=; Path=/; Max-Age=0',
      'part=partition; Secure; SameSite=None; Partitioned',
      '__Host-auth=ok; Path=/; Secure',
      '__Host-auth=bad; Domain=127.0.0.1; Path=/; Secure',
      'app=foreign; Domain=other.test', 'app=bad; Path=bad', 'app=bad; SameSite=None',
      'app=bad; Path=/, csrf=smuggled', 'cf_clearance=edge', 'mirror_sid=internal', 'foreign=unknown',
      'app=expired; Path=/old; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ], ...(status >= 300 && status < 400 ? { location: '/next' } : {}) }).end();
  });
  const proxy = await setup(t, source);
  for (const [method, status] of [['GET',200],['HEAD',200],['POST',302],['PUT',303],['PATCH',307],['DELETE',308],['OPTIONS',403],['GET',500]]) {
    const r = await proxy.send('/'+status, { method });
    assert.equal(r.status, status);
    const fields = r.headers.getSetCookie().filter(line => !line.startsWith('mirror_sid='));
    assert.deepEqual(fields, [
      'app=root; Path=/; HttpOnly; Expires=Tue, 19 Jan 2038 03:14:07 GMT',
      'app=nested; Path=/deep; Secure; SameSite=Strict',
      'csrf=; Path=/; Max-Age=0',
      'part=partition; Secure; SameSite=None; Partitioned',
      '__Host-auth=ok; Path=/; Secure',
      'app=expired; Path=/old; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ]);
    await r.text();
  }
  assert.equal(proxy.events.find(e => e.direction === 'response').counts.rejected, 8);
  assert.doesNotMatch(JSON.stringify(proxy.events), /nested|smuggled|partition;|foreign=unknown/);
});

test('writes use only the current browser cookie order, with a paired CSRF token, including after restart', async t => {
  let received = 0;
  const source = await listen(t, async (req, res) => {
    if (req.url === '/establish') return res.writeHead(302, { location: '/write',
      'set-cookie': ['app=root; Path=/', 'app=nested; Path=/deep', 'csrf=sample; Path=/'] }).end();
    if (req.url === '/delete') return res.writeHead(303, { location: '/write',
      'set-cookie': ['app=; Max-Age=0; Path=/', 'csrf=; Max-Age=0; Path=/'] }).end();
    received++;
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const cookie = req.headers.cookie;
    const accepted = /(?:^|; )csrf=sample(?:;|$)/.test(cookie) && req.headers['x-csrf-token'] === 'sample';
    res.writeHead(accepted ? 200 : 403, { 'content-type': 'application/json' }).end(JSON.stringify({
      cookie, method: req.method, body: Buffer.concat(body).toString('hex'), host: req.headers.host,
      origin: req.headers.origin, referer: req.headers.referer,
    }));
  });
  const proxy = await setup(t, source);
  const issued = await proxy.send('/establish');
  const sid = pairs(issued, line => line.startsWith('mirror_sid='));
  const browser = 'app=nested; app=root; csrf=sample; ' + sid + '; cf_clearance=ignore; unknown=ignore';
  const write = (p, cookie, method = 'POST') => p.send('/write', { method, body: 'body', headers: {
    cookie, origin: p.route.publicOrigin, referer: p.route.publicOrigin+'/form', 'x-csrf-token': 'sample',
  } });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const [a, b] = await Promise.all([write(proxy, browser, method), write(proxy, 'app=other', method)]);
    assert.equal(a.status, 200);
    assert.deepEqual(await a.json(), { cookie: 'app=nested; app=root; csrf=sample', method, body: '626f6479',
      host: new URL(source).host, origin: source, referer: source + '/form' });
    assert.equal(b.status, 403);
    assert.equal((await b.json()).cookie, 'app=other');
  }
  const freshProcess = await setup(t, source);
  assert.equal((await write(freshProcess, browser)).status, 200);
  const deletion = await proxy.send('/delete', { headers: { cookie: browser } });
  assert.equal(deletion.status, 303);
  assert.match(deletion.headers.getSetCookie()[0], /Max-Age=0/);
  const absent = await write(proxy, sid);
  assert.equal(absent.status, 403);
  assert.equal((await absent.json()).cookie, '');
  assert.equal(received, 10);
});

test('restart and expiry reject stale PassChallenge; browser Auth provenance is route and key bound', async t => {
  const pass = '/.within.website/x/cmd/anubis/api/pass-challenge';
  const auth = 'techaro.lol-anubis-auth-abcd1234=synthetic';
  let passCount = 0;
  let marker = '1.28.2';
  let source;
  source = await listen(t, (req, res) => {
    if (req.url.startsWith(pass)) {
      passCount++;
      return res.writeHead(302, { location: source + '/private', 'set-cookie': [auth + '; Path=/; Secure; HttpOnly'] }).end();
    }
    if (req.url === '/private') return res.writeHead(req.headers.cookie === auth ? 200 : 403).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<script id="anubis_version">' + JSON.stringify(marker) + '</script>');
  });
  const key = randomBytes(32);
  const options = { route: { anubisBridge: { supportedVersion: marker } }, cookieProofKey: key, challengeTtlMs: 100 };
  const proxy = await setup(t, source, options);
  const stale = await proxy.send('/');
  const sid = pairs(stale);
  const challenge = pass + '?redir=' + encodeURIComponent(proxy.route.publicOrigin + '/private');
  await delay(120);
  const staleChallenge = await proxy.send(challenge, { headers: { cookie: sid } });
  assert.equal(staleChallenge.status, 502);
  assert.equal((await staleChallenge.json()).code, 'ANUBIS_CHALLENGE_STALE');
  const restarted = await setup(t, source, options);
  assert.equal((await restarted.send(challenge, { headers: { cookie: sid } })).status, 502);
  assert.equal(passCount, 0);
  const page = await proxy.send('/');
  await page.text();
  const sid2 = pairs(page);
  const passed = await proxy.send(challenge, { headers: { cookie: sid2 } });
  assert.equal(passed.status, 302);
  assert.equal(passed.headers.get('location'), proxy.route.publicOrigin + '/private');
  const proof = pairs(passed, line => line.startsWith('__Host-mirror-auth-'));
  assert.ok(proof);
  assert.equal((await restarted.send('/private', { headers: { cookie: sid2 + '; '+auth } })).status, 403);
  assert.equal((await restarted.send('/private', { headers: { cookie: [sid2, auth, proof].join('; ') } })).status, 200);
  const different = await setup(t, source, { ...options, cookieProofKey: randomBytes(32) });
  assert.equal((await different.send('/private', { headers: { cookie: [sid2, auth, proof].join('; ') } })).status, 403);
  const differentRoute = await setup(t, source, { ...options, route: { ...options.route, publicOrigin: 'https://other.example.test' } });
  assert.equal((await differentRoute.send('/private', { headers: { cookie: [sid2, auth, proof].join('; ') } })).status, 403);
  marker = '1.99.0';
  const unknown = await proxy.send('/');
  await unknown.text();
  assert.equal((await proxy.send(challenge, { headers: { cookie: pairs(unknown) } })).status, 502);
  assert.equal(passCount, 1);
});

test('cookie-bearing routes cannot share a hostname even when the ports differ', () => {
  assert.throws(() => new RoutePolicy({
    a: { target: 'http://one.test', publicOrigin: 'https://mirror.test:8443', cookies: { allow: ['session'] } },
    b: { target: 'http://two.test', publicOrigin: 'https://mirror.test:9443', cookies: { allow: ['session'] } },
  }), /distinct browser hostnames/);
});
