# Changelog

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
