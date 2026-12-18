const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const value = /^(?:"[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*"|[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*)$/;
const reserved = /^(?:mirror_sid$|__host-mirror-|cf_|__cf|_cfuvid$)/i;
const known = new Set(['domain', 'path', 'expires', 'max-age', 'secure', 'httponly', 'samesite', 'partitioned', 'priority']);

function pair(text) {
  const i = text.indexOf('=');
  if (i < 1) return null;
  const name = text.slice(0, i);
  return token.test(name) && value.test(text.slice(i + 1)) ? { name, text } : null;
}

export function upstreamCookieClass(name, route, internalName) {
  if (name.toLowerCase() === internalName?.toLowerCase() || reserved.test(name)) return 'reserved';
  const prefix = (route.anubisBridge?.cookiePrefix || 'techaro.lol-anubis').toLowerCase() + '-';
  const lower = name.toLowerCase();
  if (lower.startsWith(prefix) || lower.startsWith('techaro.lol-anubis-')) return 'anubis';
  if (route.cookies?.csrf?.includes(name)) return 'csrf';
  if (route.cookies?.allow?.includes(name)) return 'application';
  return 'unknown';
}

function proofName(name) {
  return '__Host-mirror-auth-' + createHash('sha256').update(name).digest('hex').slice(0, 24);
}

function proofScope(route, sid, text, expires) {
  return JSON.stringify([route.publicOrigin, route.target, route.upstreamHost, route.anubisBridge?.upstreamOrigin,
    route.anubisBridge?.supportedVersion, sid, text, expires]);
}

function sign(key, route, sid, text, expires) {
  return createHmac('sha256', key).update(proofScope(route, sid, text, expires)).digest('hex');
}

export function createAuthProof(item, route, sid, key) {
  if (!key || !route.publicOrigin?.startsWith('https://')) return null;
  const expires = Math.floor(Date.now() / 1000) + 86400;
  return `${proofName(item.name)}=${expires}.${sign(key, route, sid, item.text, expires)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400`;
}

function hasProof(item, entries, route, internalName, key) {
  if (!key || !route.publicOrigin?.startsWith('https://')) return false;
  const sid = entries.find(entry => entry.name === internalName)?.text.split('=')[1];
  if (!sid || !/^[A-Za-z0-9_-]{43}$/.test(sid)) return false;
  const proof = entries.find(entry => entry.name === proofName(item.name))?.text.split('=')[1];
  const match = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(proof || '');
  if (!match || Number(match[1]) <= Date.now() / 1000) return false;
  return timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(sign(key, route, sid, item.text, Number(match[1])), 'hex'));
}

export function selectRequestCookies(header, route, session, internalName, bridge, key, requestPath = '/') {
  const selected = [];
  const restored = [];
  const counts = { application: 0, csrf: 0, anubis: 0, dropped: 0 };
  const entries = (header || '').split(';').map(raw => pair(raw.trim())).filter(Boolean);
  for (const item of entries) {
    const kind = item ? upstreamCookieClass(item.name, route, internalName) : 'unknown';
    const allowedProtocol = bridge && (!session.anubisVersionObserved ||
      session.anubisVersion === route.anubisBridge?.supportedVersion);
    const restoredAuth = kind === 'anubis' && allowedProtocol && !bridge.isPassChallengeRequest(requestPath) &&
      hasProof(item, entries, route, internalName, key);
    if (kind === 'application' || kind === 'csrf' ||
        (kind === 'anubis' && allowedProtocol && ((session.anubisVersion === route.anubisBridge?.supportedVersion &&
          session.upstreamBrowserCookieNames.has(item.name)) || restoredAuth))) {
      selected.push(item.text);
      counts[kind]++;
      if (restoredAuth) restored.push(item);
    } else counts.dropped++;
  }
  return { cookie: selected.join('; '), counts, restored };
}

function canonicalCookie(line, upstream) {
  if (typeof line !== 'string' || /[\u0000-\u001f\u007f]/.test(line)) return { reason: 'format' };
  const [first, ...attributes] = line.split(';').map(s => s.trim());
  const item = pair(first);
  if (!item) return { reason: 'format' };
  const seen = new Map();
  const output = [item.text];
  for (const attribute of attributes) {
    const index = attribute.indexOf('=');
    const key = (index < 0 ? attribute : attribute.slice(0, index)).trim().toLowerCase();
    const arg = index < 0 ? null : attribute.slice(index + 1).trim();
    if (!known.has(key) || seen.has(key) || (key !== 'expires' && arg?.includes(','))) return { reason: 'attribute' };
    if ((['secure', 'httponly', 'partitioned'].includes(key)) !== (arg === null)) return { reason: 'attribute' };
    if (key === 'expires' && (!/^(?:[A-Za-z]{3}, )?[^,]+$/.test(arg) || !Number.isFinite(Date.parse(arg)))) return { reason: 'expires' };
    if (key === 'max-age' && !/^-?\d+$/.test(arg)) return { reason: 'max-age' };
    if (key === 'samesite' && !/^(none|lax|strict)$/i.test(arg)) return { reason: 'samesite' };
    if (key === 'priority' && !/^(low|medium|high)$/i.test(arg)) return { reason: 'priority' };
    if (key === 'path' && !arg.startsWith('/')) return { reason: 'path' };
    seen.set(key, arg);
    output.push(attribute);
  }
  const lower = item.name.toLowerCase();
  const secure = seen.has('secure');
  if (!secure && (seen.has('partitioned') || /^none$/i.test(seen.get('samesite')) ||
        /^__(?:host|secure|http|host-http)-/.test(lower))) return { reason: 'secure' };
  if (lower.startsWith('__host-') && (seen.has('domain') || seen.get('path') !== '/')) return { reason: 'prefix' };
  if ((lower.startsWith('__http-') || lower.startsWith('__host-http-')) && !seen.has('httponly')) return { reason: 'prefix' };
  if (seen.has('domain') && seen.get('domain').replace(/^\./, '').toLowerCase() !== upstream.hostname) return { reason: 'domain' };
  // The engine maps at the root. Preserve explicit and browser-default paths.
  return { line: output.filter((s,i) => i === 0 || !/^domain\s*=/i.test(s)).join('; '),
    original: output.join('; '), mappedDomain: seen.has('domain') };
}

export function mapResponseCookies(fields, route, session, internalName, bridge) {
  const summary = { received: Array.isArray(fields) ? fields.length : Number(fields != null), stored: 0,
    rejected: 0, forwarded: false, domainMapped: 0, reasons: {}, anubisCookies: [] };
  const cookies = [];
  const stagingSession = { upstreamBrowserCookieNames: new Set(session.upstreamBrowserCookieNames) };
  const reject = reason => { summary.rejected++; summary.reasons[reason] = (summary.reasons[reason] || 0) + 1; };
  const target = new URL(route.anubisBridge?.upstreamOrigin || route.target);
  const upstream = route.upstreamHost ? new URL(`${target.protocol}//${route.upstreamHost}`) : target;
  for (const line of Array.isArray(fields) ? fields : fields == null ? [] : [null]) {
    const item = typeof line === 'string' && pair(line.split(';', 1)[0].trim());
    if (!item) { reject('format'); continue; }
    const kind = upstreamCookieClass(item.name, route, internalName);
    if (kind === 'reserved' || kind === 'unknown' || (kind === 'anubis' && !bridge)) { reject(kind); continue; }
    const mapped = canonicalCookie(line, kind === 'anubis' ? target : upstream);
    if (!mapped.line) {
      if (kind === 'anubis' && mapped.reason === 'domain') throw new Error('unexpected Anubis cookie Domain');
      reject(mapped.reason); continue;
    }
    if (kind === 'anubis') {
      const result = bridge.processSetCookie(mapped.original, stagingSession);
      if (result.kind !== 'anubis') { reject('anubis'); continue; }
      cookies.push(result.cookie);
      summary.anubisCookies.push({ name: result.cookieNames[0], attributes: result.attributeSummary });
    } else cookies.push(mapped.line);
    if (mapped.mappedDomain) summary.domainMapped++;
  }
  summary.forwarded = cookies.length > 0;
  for (const name of stagingSession.upstreamBrowserCookieNames) session.upstreamBrowserCookieNames.add(name);
  return { cookies, summary };
}
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';


export function proofForAuthResponse(field, route, sid, key) {
  const item = pair(field.split(';', 1)[0]);
  const prefix = route.anubisBridge?.cookiePrefix || 'techaro.lol-anubis';
  if (!item || !(item.name === prefix + '-auth' || item.name.startsWith(prefix + '-auth-')) ||
      item.text.endsWith('=') || /(?:^|;)\s*max-age\s*=\s*(?:0|-\d+)\s*(?:;|$)/i.test(field)) return null;
  return createAuthProof(item, route, sid, key);
}
