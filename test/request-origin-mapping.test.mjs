import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { ClientGateway, UpstreamGateway, ProxyEngine, SessionManager, RoutePolicy } from '../src/index.mjs';

const client = 'https://mirror.example.test:8443';
const logical = 'https://source.example.test:9443';
const mirrorHost = new URL(client).host;
const upstreamHost = new URL(logical).host;
const referer = client + '/images/a%2Fb?u=a%2Bb&u=&empty';
const mappedReferer = logical + '/images/a%2Fb?u=a%2Bb&u=&empty';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

async function setup(t, redirect = null) {
  const observed = [];
  const upstreamPort = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = Object.fromEntries(['host', 'origin', 'referer', 'content-type', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto']
      .filter(name => name in req.headers).map(name => [name, req.headers[name]]));
    observed.push({ headers, method: req.method, path: req.url, body: Buffer.concat(chunks) });
    if (redirect && req.url.startsWith('/actions')) res.writeHead(302, { location: redirect }).end();
    else res.writeHead(204).end();
  }));
  const route = new RoutePolicy({ fixture: {
    target: 'http://127.0.0.1:' + upstreamPort,
    publicOrigin: client,
    anubisBridge: { enabled: true, supportedVersion: '1.27.0', upstreamOrigin: logical },
  } }).get('fixture');
  const engine = new ProxyEngine({ sessionManager: new SessionManager({ secure: false }) });
  const gateway = new ClientGateway({ upstreamGateway: new UpstreamGateway({ engine }), publicOrigin: client, route });
  const port = await listen(t, http.createServer((req, res) => { void gateway.handle(req, res); }));
  return async (method, headers = {}, body = Buffer.alloc(0)) => {
    const before = observed.length;
    const response = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, method, path: '/actions?item=42',
        headers: { host: mirrorHost, ...(body.length ? { 'content-length': body.length } : {}), ...headers } }, res => {
        res.resume();
        res.once('end', () => resolve({ status: res.statusCode, location: res.headers.location }));
      });
      req.once('error', reject);
      req.end(body.length ? body : undefined);
    });
    assert.equal(response.status, redirect ? 302 : 204);
    assert.equal(observed.length, before + 1);
    return redirect ? response.location : observed.at(-1);
  };
}

test('all HTTP methods use the logical origin while sending to the fixed loopback upstream', async t => {
  assert.throws(() => new RoutePolicy({ fixture: { target: '', publicOrigin: client } }), /requires target/);
  const send = await setup(t);
  for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const result = await send(method, { origin: client, referer, forwarded: 'host=foreign.test;proto=http',
      'x-forwarded-host': 'foreign.test', 'x-forwarded-proto': 'http' });
    assert.deepEqual(result, { method, path: '/actions?item=42', body: Buffer.alloc(0),
      headers: { host: upstreamHost, origin: logical, referer: mappedReferer } });
  }
  const spoofed = await send('POST', { host: 'foreign.test', origin: client, referer });
  assert.equal(spoofed.headers.host, upstreamHost);
  assert.equal(spoofed.headers.origin, logical);
});

test('ordinary login redirects stay on the mirror only for the exact fixed upstream', async t => {
  const cases = [
    [logical + '/account?q=a%2Bb#tab', client + '/account?q=a%2Bb#tab'],
    ['//source.example.test:9443/account', client + '/account'],
    ['/account', '/account'],
    ['https://external.example.test/account', 'https://external.example.test/account'],
    ['https://source.example.test:8443/account', 'https://source.example.test:8443/account'],
    ['https://user@source.example.test:9443/account', 'https://user@source.example.test:9443/account'],
  ];
  for (const [location, expected] of cases) {
    const send = await setup(t, location);
    assert.equal(await send('POST', { origin: client }), expected);
  }
});

test('absent, external, null and malformed headers are not promoted to trusted origins', async t => {
  const send = await setup(t);
  const external = 'https://mirror.example.test.attacker.test:8443';
  const cases = [
    [{}, {}],
    [{ origin: client }, { origin: logical }],
    [{ referer }, { referer: mappedReferer }],
    [{ origin: 'null', referer }, { origin: 'null', referer }],
    [{ origin: external, referer }, { origin: external, referer }],
    [{ origin: client + '/invalid', referer }, { origin: client + '/invalid', referer }],
    [{ origin: client, referer: external + '/path' }, { origin: logical, referer: external + '/path' }],
    [{ origin: client, referer: 'http://[invalid' }, { origin: logical, referer: 'http://[invalid' }],
    [{ origin: client, referer: client + '/page?q=1#fragment' }, { origin: logical, referer: logical + '/page?q=1' }],
    [{ origin: client, referer: client + '/a/../b?' }, { origin: logical, referer: logical + '/a/../b?' }],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual((await send('POST', input)).headers, { host: upstreamHost, ...expected });
  }
});

test('POST JSON, form, multipart, binary and empty bodies retain their headers and bytes', async t => {
  const send = await setup(t);
  const multipart = Buffer.concat([Buffer.from('--fixture\r\nContent-Disposition: form-data; name="file"; filename="x"\r\n\r\n'),
    Buffer.from([0, 255]), Buffer.from('\r\n--fixture--\r\n')]);
  const cases = [
    ['application/json', Buffer.from('{"action":"vote"}')],
    ['application/x-www-form-urlencoded', Buffer.from('vote=up&label=a%2Bb')],
    ['multipart/form-data; boundary=fixture', multipart],
    ['application/octet-stream', Buffer.from([0, 127, 255])],
    [null, Buffer.alloc(0)],
  ];
  for (const [type, body] of cases) {
    const headers = { origin: client, referer, ...(type ? { 'content-type': type } : {}) };
    const result = await send('POST', headers, body);
    assert.deepEqual(result.body, body);
    assert.deepEqual(result.headers, { host: upstreamHost, origin: logical, referer: mappedReferer,
      ...(type ? { 'content-type': type } : {}) });
  }
});
