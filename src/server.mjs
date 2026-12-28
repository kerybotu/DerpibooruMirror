import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClientGateway, UpstreamGateway, ProxyEngine, SessionManager, RoutePolicy } from './index.mjs';
import { clientAddress, createDerpibooruBackoff, handleManualContinue, manualContinuePath, trustedTunnelPeers } from './derpibooru-backoff.mjs';

const DEFAULTS = Object.freeze({
  server: { host: '127.0.0.1', port: 3000, secure: false },
  upstream: { origin: null, host: null, timeout_ms: 30000, tls_verify: true },
  client: { origin: 'http://127.0.0.1:3000' },
  cookies: { allow: [], csrf: [] },
  anubis: { enabled: false, supported_version: '1.27.0', cookie_prefix: 'techaro.lol-anubis' },
  derpibooru_backoff: { enabled: false, trusted_tunnel_peers: [] },
});

function mergeConfig(input = {}) {
  const config = {
    server: { ...DEFAULTS.server, ...(input.server || {}) },
    upstream: { ...DEFAULTS.upstream, ...(input.upstream || {}) },
    client: { ...DEFAULTS.client, ...(input.client || {}) },
    cookies: { ...DEFAULTS.cookies, ...(input.cookies || {}) },
    anubis: { ...DEFAULTS.anubis, ...(input.anubis || {}) },
    derpibooru_backoff: { ...DEFAULTS.derpibooru_backoff, ...(input.derpibooru_backoff || {}) },
  };
  if (config.upstream.tls_verify !== true) throw new Error('upstream.tls_verify must remain true');
  if (!Number.isInteger(config.server.port) || config.server.port < 1 || config.server.port > 65535) throw new Error('Invalid server.port');
  return config;
}

export function loadConfig(path = process.env.MIRROR_CONFIG || null) {
  const file = path ? JSON.parse(fs.readFileSync(path, 'utf8')) : {};
  return mergeConfig(file);
}

export function createServer(config = loadConfig()) {
  if (config.upstream.tls_verify !== true) throw new Error('upstream.tls_verify must remain true');
  if (config.upstream.origin == null || config.upstream.origin === '') {
    const server = http.createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('UPSTREAM_NOT_CONFIGURED');
    });
    return { server, engine: null, route: null, config };
  }
  const route = new RoutePolicy({ upstream: {
    name: 'upstream', target: config.upstream.origin, upstreamHost: config.upstream.host,
    cookies: config.cookies, publicOrigin: config.client.origin, preservePaths: ['/.within.website/', '/cdn-cgi/challenge-platform/'],
    passthroughPaths: ['/.within.website/', '/cdn-cgi/challenge-platform/'],
    anubisBridge: config.anubis.enabled ? { enabled: true, supportedVersion: config.anubis.supported_version,
      cookiePrefix: config.anubis.cookie_prefix, upstreamOrigin: config.upstream.logical_origin } : null,
  } }).get('upstream');
  const rawProof = process.env.MIRROR_COOKIE_PROOF_KEY;
  if (rawProof && !/^[0-9a-f]{64}$/i.test(rawProof)) throw new Error('MIRROR_COOKIE_PROOF_KEY requires 64 hexadecimal characters');
  const backoffSettings = config.derpibooru_backoff;
  const backoff = backoffSettings?.enabled === true ? createDerpibooruBackoff() : null;
  const peers = backoff ? trustedTunnelPeers(backoffSettings.trusted_tunnel_peers ?? []) : null;
  const responsePolicy = backoff ? ({ req, res, ...event }) => {
    const decision = backoff.observe({ ...event, clientId: clientAddress(req, peers), method: req.method });
    if (decision) backoff.reply(req, res, decision);
    return Boolean(decision);
  } : null;
  const engine = new ProxyEngine({ cookieProofKey: rawProof ? Buffer.from(rawProof, 'hex') : null, sessionManager: new SessionManager({ secure: config.client.origin.startsWith('https:') }), timeoutMs: config.upstream.timeout_ms, proxyTimeoutMs: config.upstream.timeout_ms, responsePolicy });
  engine.on('cookie-policy', event => {
    if (event.reasons && Object.keys(event.reasons).length) process.stderr.write(JSON.stringify(event) + '\n');
  });
  const gateway = new ClientGateway({ upstreamGateway: new UpstreamGateway({ engine }), publicOrigin: config.client.origin, route });
  const handler = async (req, res) => {
    if (req.headers.host !== new URL(config.client.origin).host) { res.writeHead(421); res.end(); return; }
    delete req.headers['x-forwarded-for']; delete req.headers['x-real-ip']; delete req.headers.forwarded;
    try {
      if (backoff) {
        delete req.headers['cf-connecting-ip'];
        const clientId = clientAddress(req, peers);
        if (req.url.split('?', 1)[0] === manualContinuePath) {
          await handleManualContinue(req, res, backoff, clientId);
          return;
        }
        const decision = backoff.blocked(req.url, clientId);
        if (decision) return backoff.reply(req, res, decision);
      }
      await gateway.handle(req, res);
    } catch {
      if (!res.headersSent) { res.writeHead(502, { 'cache-control': 'no-store' }); res.end('Proxy unavailable'); }
    }
  };
  const server = config.server.secure ? https.createServer({ key: fs.readFileSync(config.server.key), cert: fs.readFileSync(config.server.cert) }, handler) : http.createServer(handler);
  server.on('upgrade', (req, socket, head) => {
    if (req.headers.host !== new URL(config.client.origin).host) { socket.destroy(); return; }
    if (backoff) {
      delete req.headers['cf-connecting-ip'];
      if (req.url.split('?', 1)[0] === manualContinuePath || backoff.blocked(req.url, clientAddress(req, peers))) {
        socket.destroy();
        return;
      }
    }
    gateway.upgrade(req, socket, head);
  });
  return { server, engine, route, config };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const app = createServer();
  process.stdout.write('Allowed upstream cookies are browser-managed; the proxy does not persist or log credentials.\n');
  app.server.listen(app.config.server.port, app.config.server.host, () => process.stdout.write(`Derpibooru proxy listening on ${app.config.client.origin}\n`));
}
