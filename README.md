[English](README.md) · [简体中文](README_zh_CN.md) · [繁體中文](README_zh_TW.md)

# mirror-engine

A self-hosted reverse proxy for one explicitly configured upstream. The default upstream is unset: the loopback listener returns `503 UPSTREAM_NOT_CONFIGURED` until configured. Requests cannot choose arbitrary destinations. Streaming, Range/206 and WebSocket forwarding are supported.

## Build and run

Use Node.js 22+ and npm. Run `npm ci` and `npm test`, copy [the example config](config/config.example.json), then set `MIRROR_CONFIG` to that private file and run `npm start`. Set `upstream.origin` and `client.origin` to the real fixed upstream and public entry; HTTPS upstream certificate verification is required. Keep access controlled and give each upstream its own browser hostname: ports do not isolate cookies.

## Cookies and privacy

The browser stores allowed upstream cookie values. Configure exact names in `cookies.allow` and `cookies.csrf`; unknown, proxy and entrance-edge cookies are not forwarded. The proxy preserves security attributes and keeps only internal session and short-lived protocol state. It does not persist or log cookie values or credentials. Configure a dedicated HTTPS entry for real authentication. See [the architecture and configuration guide](docs/cookie-browser-storage.md) for mapping, restart behavior, Anubis support and test limits.

MIT license. See [LICENSE](LICENSE).
