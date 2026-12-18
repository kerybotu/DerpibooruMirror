import crypto from 'node:crypto';

function parseMirrorSession(cookieHeader, name) {
  if (!cookieHeader) return null;
  for (const pair of cookieHeader.split(';')) {
    const index = pair.indexOf('=');
    if (index < 0) continue;
    const key = pair.slice(0, index).trim();
    if (key === name) return pair.slice(index + 1).trim();
  }
  return null;
}

function createId() {
  return crypto.randomBytes(32).toString('base64url');
}

export class SessionManager {
  #sessions = new Map();
  #cookieName;
  #ttlMs;
  #secure;

  constructor({ cookieName = 'mirror_sid', ttlMs = 24 * 60 * 60 * 1000, secure = true } = {}) {
    this.#cookieName = cookieName;
    this.#ttlMs = ttlMs;
    this.#secure = secure;
  }

  get cookieName() {
    return this.#cookieName;
  }

  #newSession(scope) {
    const id = createId();
    const session = { id, flowId: createId().slice(0, 16), scope, challengeExpiresAt: 0, upstreamBrowserCookieNames: new Set(), anubisVersion: null, createdAt: Date.now(), touchedAt: Date.now() };
    this.#sessions.set(id, session);
    return session;
  }

  #live(id) {
    const session = id && this.#sessions.get(id);
    if (!session) return null;
    if (Date.now() - session.touchedAt > this.#ttlMs) {
      this.#sessions.delete(id);
      return null;
    }
    session.touchedAt = Date.now();
    return session;
  }

  getOrCreate(cookieHeader, scope = null) {
    const suppliedId = parseMirrorSession(cookieHeader, this.#cookieName);
    const candidate = this.#live(suppliedId);
    const existing = candidate?.scope === scope ? candidate : null;
    return { session: existing || this.#newSession(scope), isNew: !existing };
  }

  destroy(id) {
    if (id) this.#sessions.delete(id);
  }

  clearCookieHeader() {
    const secure = this.#secure ? '; Secure' : '';
    return `${this.#cookieName}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure}`;
  }

  browserCookie(session) {
    const secure = this.#secure ? '; Secure' : '';
    return `${this.#cookieName}=${session.id}; Max-Age=${Math.floor(this.#ttlMs / 1000)}; Path=/; HttpOnly; SameSite=Lax${secure}`;
  }

  size() {
    return this.#sessions.size;
  }

  inspect(id) {
    const session = this.#live(id);
    if (!session) return null;
    return { createdAt: session.createdAt, touchedAt: session.touchedAt };
  }
}
