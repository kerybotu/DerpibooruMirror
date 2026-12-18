import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, loadConfig } from '../src/server.mjs';

test('unconfigured server returns 503 without constructing any upstream engine', async () => {
  const config = loadConfig();
  assert.equal(config.upstream.origin, null);
  assert.equal(config.upstream.host, null);
  assert.equal(config.upstream.tls_verify, true);
  assert.equal(config.server.host, '127.0.0.1');
  const app = createServer(config);
  assert.equal(app.route, null);
  assert.equal(app.engine, null);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch('http://127.0.0.1:' + app.server.address().port);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), 'UPSTREAM_NOT_CONFIGURED');
  } finally { await new Promise(resolve => app.server.close(resolve)); }
});
test('upstream comes from explicit config and TLS verification cannot be disabled', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-config-'));
  const file = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ upstream: { origin: 'http://127.0.0.1:12345' } }));
    assert.equal(createServer(loadConfig(file)).route.target, 'http://127.0.0.1:12345');
    fs.writeFileSync(file, JSON.stringify({ upstream: { tls_verify: false } }));
    assert.throws(() => loadConfig(file), /tls_verify must remain true/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
