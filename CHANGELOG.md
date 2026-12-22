# Changelog

All notable changes to **SparkleX** are documented here. Pre-1.0 versions remain under active iteration.

## [0.8.9] - 2026-12-22 (Wave 10 Dual-Review Approved: 7A approve, 7B approve)
- Security & IPC hardening (`v0.8.1`–`v0.8.2`, review `7A`): hardlink/reparse checks, admin-only SCM DACL & token rotation (stopping running service before rotation), Windows self-uninstall `MOVEFILE_DELAY_UNTIL_REBOOT`, `MIHOMO_LIFECYCLE_LOCK` serializing `StartMihomo`/`StopMihomo`, OEM/GBK `netsh` decoding via `decode_console_bytes`, `stop_gen` cancellation across `overlay_mesh`/`multipath_mux`/`rate_limiter`, async `spawn_blocking` offload for 10 heavy IPC commands, hardened subscription SSRF/redirect policy (trailing-dot `localhost.`, unspecified/IPv4-compat IPv6, caller `blocked_ports`), JobObject kill-on-close, and cross-binary rollback in `scripts/sync-desktop-shortcut.mjs`.
- Performance, race hygiene & ReDoS (`v0.8.3`–`v0.8.4`, review `7A`/`7B`): static Vite `manualChunks` (`0` cycles, all JS chunks `< 500 kB`), store sequence guards (`userRulesRefreshSeq`), ReDoS guard propagation through unquantified groups (`((a|aa))+` rejected, `(info|warn)?` allowed), per-tab normalized `Logs` `seenKeysRef`, view-sig guarded reverse-chronological autoscroll, `mountedRef`/`busyRef` guards, `Connections` immediate clock tick, `FloatingWidget` cached accent ref, and About inline proxy toggle.
- Accessibility, compliance & verification (`v0.8.5`–`v0.8.7`): WCAG AA contrast tokens (`--muted`, `--brand-hover`, `--red-solid`, `--brand-ink`), wallpaper bleed fix, toast `role`/`aria-live`, `role="alert"` coverage, `<form onSubmit>` + `<label htmlFor>` associations, Tauri v2 map-form `bundle.resources` for `LICENSE`/`NOTICE`/`THIRD_PARTY_NOTICES.md`, scrubbed local links, `it_08` isolated integration test (8/8), and extended CDP modal/floating-widget audit (400 checks).

## [0.8.0] - 2026-12-22
- Streaming SHA256-verified Mihomo kernel updater (HTTPS GitHub allowlist, 128 MiB cap, pure-Rust ZIP Central Directory ZipSlip/zip-bomb pre-validation, PE `MZ` header check, `-v`/`-t` smoke test & atomic rollback).
- Read-only SparkleX application release checker querying `shiranzby/SparkleX`.
- Added `src-tauri/nsis/hooks.nsh`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `SECURITY.md`, `CONTRIBUTING.md`, and refreshed `README.md`.

## [0.7.3] - 2026-12-22
- Portable mode (`portable.flag` or `<exe_dir>/data`) with airtight `SPARKLEX_DATA_DIR` isolation priority.
- Pure `winreg` user-level `HKCU` `clash://` / `mihomo://` URL scheme registration (zero UAC, isolated-dir guarded).

## [0.7.2] - 2026-12-22
- Connections CSV export with formula-injection neutralization (incl. leading whitespace) and visible pause badge.
- Logs safe regex filtering (`<= 128` chars) and auto-scroll lock toggle.
- Proxies custom regex node tag rules (`<= 16` rules, pre-compiled, card chips & filter pills).

## [0.7.1] - 2026-12-22
- Rust rule-match simulator (iterative zero-ReDoS wildcard, IPv4/IPv6 CIDR, process, port, `MATCH`, skipped dynamic rule count).
- Mihomo `/dns/query` workbench with strict ASCII domain & record type allowlist (`A|AAAA|CNAME|TXT|MX|HTTPS`).

## [0.7.0] - 2026-12-22
- 3 named workspace/appearance presets with strict allowlist JSON export/import (`<= 64 KiB`, zero paths/CSS/secrets).
- Global `Ctrl+K` / `Cmd+K` `CommandPalette` across all 16 pages, proxy modes, core toggle, theme toggle & proxy env copy.

## [0.6.2] - 2026-12-22
- 4 one-click YAML override presets.
- Safe `backup_webdav.rs` integration for overrides (never exports `rendered/`, disables imported JS overrides on external restore).

## [0.6.1] - 2026-12-22
- Zero-dependency `CodeEditor.tsx` (sync-scroll gutter, pure React `<span>` syntax highlight for YAML/JS/CSS, debounced `js-yaml` error line pin, modal-safe `Ctrl+F`, `Tab`/`Shift+Tab` 2-space indent).

## [0.6.0] - 2026-12-22
- YAML deep-merge overrides (`+key`, `key+`, `-key`, anti-anchor/alias bomb hardening incl. `\r`/Unicode line breaks) & CSP-safe zero-network Blob Web Worker JS sandbox (`worker-src blob:;`, no `'unsafe-eval'`).

## [0.5.1] - 2026-12-22
- WinDivert placeholder converged to honest `RuleInject` / `OnDemandTun`.
- Hardened Windows Named Pipe `sparklex-service.exe` (direct Win32 SCM, `ADMIN_ONLY_SDDL`, `GetNamedPipeServerProcessId` before token, reparse/ADS checks).

## [0.4.0] - 2026-12-22
- Win32 global hotkeys (`RegisterHotKey`) and transparent always-on-top `FloatingWidget` HUD.

## [0.3.0] - 2026-12-22
- COM `INetworkListManager` network-profile-aware Overlay firewall guard & built-in leased PAC HTTP server.

## [0.2.0] - 2026-12-22
- Pure Rust RFC 1928 SOCKS5 `UDP ASSOCIATE` relay for rate limiter and multipath mux with unified SSRF guard.

## [0.1.1] - 2026-12-22
- `GPL-3.0-or-later` license + `NOTICE` §7(b) attribution to `shiranzby`, full privacy scrub, initial public release.
