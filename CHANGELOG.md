# Changelog

## [0.1.3] - 2026-12-22

- Add per-client Derpibooru API cooldown handling based on a trusted Cloudflare client address.
- Show a live cooldown countdown and allow users to queue a manual continuation for when the upstream quiet period ends.
- Keep challenged write requests from being replayed automatically.

## [0.1.2] - 2026-12-19

- Store explicitly allowed upstream cookies in the browser; remove the server-side cookie jar.
- Keep proxy sessions and short-lived Anubis flow metadata separate from application cookies.
- Require explicit fixed upstream configuration; no upstream is selected by default.
- Unify fixed-origin request headers and preserve same-origin redirect behavior.


## [0.1.1] - 2026-12-19

- Added the [Cookie architecture audit](docs/cookie-architecture-audit/CURRENT_ARCHITECTURE.md), covering browser and server storage, Anubis, and migration risks.
- Updated the test-only WebSocket dependency to address a security advisory.
- Made the DNS failure regression test independent of external DNS.
- The proxy runtime and Cookie handling are unchanged.

## [0.1.0] - 2026-11-13

- Initial Derpibooru-focused reverse proxy release.
- Fixed upstream default: `https://derpibooru.org`.
- Added a runnable configuration-driven HTTP server entry point.
- Added exact-version Anubis 1.27.0 and 1.28.2 bridge adapters.
- Added session-isolated cookies, fixed-origin redirect mapping, streaming, Range, and WebSocket handling.
