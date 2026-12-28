import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

export function isDerpibooruApi(target) {
  // Match only the API namespace, not /apix, and ignore query parameters.
  try {
    const path = new URL(target, 'https://derpibooru.org').pathname;
    const decoded = decodeURIComponent(path);
    return decoded === '/api' || decoded.startsWith('/api/');
  } catch { return false; }
}

export const manualContinuePath = '/__mirror/continue';

function continuationTarget(target) {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') ||
      /[\\]|[^\x21-\x7e]/.test(target)) return null;
  const parsed = new URL(target, 'https://mirror.invalid');
  return parsed.pathname === manualContinuePath ? null : target;
}

function normalizeAddress(address) {
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6 || address.includes('%')) return null;
  const canonical = new URL('http://[' + address + ']').hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function trustedTunnelPeers(addresses) {
  if (!Array.isArray(addresses)) throw new TypeError('trusted_tunnel_peers must contain exact IP addresses');
  return new Set(addresses.map(address => {
    const normalized = typeof address === 'string' && normalizeAddress(address);
    if (!normalized) throw new TypeError('trusted_tunnel_peers must contain exact IP addresses');
    return normalized;
  }));
}

export function clientAddress(req, peers) {
  const peer = normalizeAddress(req.socket.remoteAddress || '') || 'unknown';
  if (!peers.has(peer)) return peer;
  const values = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === 'cf-connecting-ip') values.push(req.rawHeaders[i + 1]);
  }
  return values.length === 1 ? normalizeAddress(values[0].trim()) || peer : peer;
}

export function createDerpibooruBackoff({ now = () => performance.now(), wallNow = Date.now, bootQuiet = false } = {}) {
  const long = 15 * 60 * 1000;
  let globalUntil = bootQuiet ? now() + long : 0;
  let globalReason = '\u4ee3\u7406\u5df2\u91cd\u542f\uff0c\u6b63\u5728\u4e3a\u4e0a\u6e38\u4fdd\u7559\u5b8c\u6574\u7684\u9759\u9ed8\u671f\u3002';
  let challengeUntil = 0;
  const clientChallenges = new Map();

  function blocked(path, clientId = null) {
    const time = now();
    if (globalUntil > time) return { status: 503, remaining: globalUntil - time, reason: globalReason };
    if (clientId) {
      const challenge = clientChallenges.get(clientId);
      if (challenge) return { status: isDerpibooruApi(path) ? 501 : 503,
        remaining: Math.max(0, challengeUntil - time),
        reason: '\u6162\u4e00\u70b9\uff0c\u4e0a\u6e38\u521a\u521a\u89e6\u53d1\u4e86 API \u6311\u6218\u3002\u8bf7\u7b49\u51b7\u5374\u7ed3\u675f\uff0c\u518d\u624b\u52a8\u7ee7\u7eed\u3002',
        continueToken: challenge.token };
    }
    if (challengeUntil > time) return {
      status: isDerpibooruApi(path) ? 501 : 503,
      remaining: challengeUntil - time,
      reason: '\u4e0a\u6e38\u5bf9 API \u53d1\u51fa\u4e86\u5b89\u5168\u6311\u6218\uff1b\u6682\u505c\u8bf7\u6c42\u4ee5\u9075\u5b88\u4e0a\u6e38\u89c4\u5219\u3002',
    };
    return null;
  }

  return {
    blocked,
    observe({ status, contentType, path, clientId = null, method = 'GET' }) {
      if (status === 500) {
        globalUntil = Math.max(globalUntil, now() + long);
        globalReason = '\u4e0a\u6e38\u8fd4\u56de HTTP 500\uff1b\u6839\u636e\u4e0a\u6e38\u9000\u907f\u89c4\u5219\uff0c\u4ee3\u7406\u6682\u505c\u8f6c\u53d1 15 \u5206\u949f\u3002';
        return blocked(path);
      }
      if (status === 501 && contentType === 'text/html' && isDerpibooruApi(path)) {
        challengeUntil = Math.max(challengeUntil, now() + 5000);
        if (clientId && !clientChallenges.has(clientId)) {
          if (clientChallenges.size >= 20_000) {
            clientChallenges.delete(clientChallenges.keys().next().value);
          }
          const safeTarget = (method === 'GET' && continuationTarget(path)) || '/';
          clientChallenges.set(clientId, { token: randomBytes(32).toString('base64url'), target: safeTarget });
        }
        return blocked(path, clientId);
      }
      return null;
    },
    continueClient(clientId, token) {
      if (!clientId || typeof token !== 'string') return { kind: 'invalid' };
      const challenge = clientChallenges.get(clientId);
      if (!challenge || challenge.token !== token) return { kind: 'invalid' };
      const remaining = Math.max(challengeUntil, globalUntil) - now();
      if (remaining > 0) {
        return { kind: 'early', remaining,
          target: challenge.target, token: challenge.token };
      }
      clientChallenges.delete(clientId);
      return { kind: 'ready', target: challenge.target };
    },
    reply(req, res, decision) {
      const retry = Math.ceil(decision.remaining / 1000);
      const waiting = decision.remaining > 0;
      const autoContinue = decision.autoContinue === true;
      const body = `<!doctype html>
<html lang="zh-Hans">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f4f6fa">
  <title>&#35831;&#27714;&#26242;&#32531; &middot; DerpibooruMirror</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #202a39; background: #f4f6fa; }
    * { box-sizing: border-box; }
    body { min-height: 100vh; min-height: 100svh; margin: 0; padding: 24px; display: grid; place-items: center; }
    main { width: min(100%, 480px); padding: clamp(24px, 6vw, 38px); background: #fff; border: 1px solid #e4e8f0; border-radius: 20px; box-shadow: 0 18px 55px rgb(31 45 71 / 9%); }
    .icon { width: 48px; height: 48px; display: grid; place-items: center; margin-bottom: 24px; border-radius: 15px; color: #9a5b08; background: #fff3d9; }
    .icon svg { width: 24px; height: 24px; }
    .eyebrow { margin: 0 0 8px; color: #657187; font-size: 13px; font-weight: 650; letter-spacing: .04em; }
    h1 { margin: 0; color: #172235; font-size: clamp(25px, 7vw, 31px); line-height: 1.2; letter-spacing: -.035em; }
    .reason { margin: 15px 0 24px; color: #536075; font-size: 15px; line-height: 1.7; }
    .schedule { padding: 16px 18px; border: 1px solid #e6ebf3; border-radius: 13px; background: #f8f9fc; }
    .schedule-label { display: block; margin-bottom: 6px; color: #68758a; font-size: 12px; font-weight: 650; }
    time { color: #26354c; font-size: 14px; font-weight: 650; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    form { margin-top: 20px; text-align: center; }
    button { min-width: min(100%, 200px); min-height: 48px; padding: 12px 18px; border: 0; border-radius: 12px; color: #fff; background: #3459a6; font: inherit; font-size: 15px; font-weight: 650; cursor: pointer; }
    button:hover { background: #294986; }
    button:focus-visible { outline: 3px solid #8aa8eb; outline-offset: 3px; }
    .note { margin: 17px 0 0; color: #7b8595; font-size: 12px; line-height: 1.6; }
    .countdown { font-variant-numeric: tabular-nums; }
    @media (max-width: 420px) { body { padding: 16px; } main { border-radius: 16px; } }
    @media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; } }
  </style>
</head>
<body>
  <main aria-labelledby="title">
    <div class="icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
    </div>
    <p class="eyebrow">DERPIBOORU MIRROR</p>
    <h1 id="title">${decision.continueToken ? '歇一会儿吧，太快了' : '&#35831;&#27714;&#26242;&#26102;&#26242;&#20572;'}</h1>
    <p class="reason">${decision.reason}</p>
    <section class="schedule" aria-label="&#20919;&#21364;&#20449;&#24687;">
      <span class="schedule-label">冷却剩余时间</span>
      <span class="countdown" id="countdown" data-remaining="${Math.max(0, Math.ceil(decision.remaining / 1000))}" role="timer" aria-live="off">${Math.max(0, Math.ceil(decision.remaining / 1000))} 秒</span>
    </section>
    <p class="note">${autoContinue ? '已登记继续访问请求，倒计时结束后会自动打开原页面。' : decision.continueToken ? '可以现在点击继续访问，倒计时结束后自动打开原页面。' : '冷却期间，代理暂停向上游发送请求。'}</p>
    ${decision.continueToken ? `<form method="post" action="${manualContinuePath}"><input type="hidden" name="token" value="${decision.continueToken}"><button type="submit">继续访问</button></form>` : ''}
    <script>
      (() => {
        const timer = document.getElementById('countdown');
        const form = document.querySelector('form');
        let remaining = Number(timer.dataset.remaining);
        const update = () => {
          timer.textContent = remaining > 0 ? remaining + ' 秒' : '冷却结束';
          if (remaining <= 0 && ${autoContinue ? 'true' : 'false'} && form) form.submit();
          remaining = Math.max(0, remaining - 1);
        };
        update();
        window.setInterval(update, 1000);
      })();
    </script>
  </main>
</body>
</html>`;
      res.writeHead(decision.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'retry-after': retry, 'content-length': Buffer.byteLength(body), 'x-mirror-backoff': 'active',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer' });
      res.end(req.method === 'HEAD' ? undefined : body);
    },
  };
}

export async function handleManualContinue(req, res, backoff, clientId) {
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' }).end();
    return;
  }
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    res.writeHead(415, { 'cache-control': 'no-store' }).end();
    return;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 1024) {
      res.writeHead(413, { connection: 'close', 'cache-control': 'no-store' }).end();
      return;
    }
    chunks.push(chunk);
  }
  const fields = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const tokens = fields.getAll('token');
  const result = backoff.continueClient(clientId, tokens.length === 1 ? tokens[0] : null);
  const target = result.target;
  if (result.kind === 'early') {
    backoff.reply(req, res, { status: isDerpibooruApi(target) ? 501 : 503,
      remaining: result.remaining,
      reason: '冷却尚未结束，请稍后点击继续。',
      continueToken: result.token, autoContinue: true });
    return;
  }
  if (result.kind !== 'ready') {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('Continue link expired or invalid. Reload the page after the cooldown.');
    return;
  }
  res.writeHead(303, { location: target, 'cache-control': 'no-store', 'content-length': '0' }).end();
}
