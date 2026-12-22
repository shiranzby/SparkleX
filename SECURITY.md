# Security Policy

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories on [`shiranzby/SparkleX`](https://github.com/shiranzby/SparkleX/security/advisories) rather than opening a public issue. Include:

- Affected Prismline version (`Settings -> 关于 Prismline`) and Windows version.
- Minimal reproduction steps and whether the optional `prismline-service` helper was installed.
- Any relevant sanitized log snippet (redact subscription URLs, secrets, and public IPs).

## Security Design Highlights

- **Least Privilege by Default**: Normal operation runs at standard user integrity (`RuleInject`) with no background service required.
- **Hardened Named Pipe Service (`prismline-service.exe`)**: Fixed `%ProgramData%\PrismlineService` ACL (`ADMIN_ONLY_SDDL`), explicit pipe SDDL, `GetNamedPipeServerProcessId` verification before token send, and direct Win32 SCM APIs (no PowerShell/`sc.exe`).
- **CSP-Safe JS Override Sandbox**: Executes inside a zero-network Blob Web Worker with full prototype-chain lockdown (`fetch`, `XMLHttpRequest`, `WebSocket`, `WebTransport`, `importScripts`, `Worker`, `postMessage`, `addEventListener`, `onmessage`), no `'unsafe-eval'`, and a 1.5s hard termination timeout.
- **Supply-Chain & Archive Safety**: Mihomo updates enforce an HTTPS GitHub allowlist, 128 MiB streaming cap, mandatory SHA256 verification, pure-Rust ZIP Central Directory ZipSlip/zip-bomb pre-validation, PE `MZ` check, and `-v`/`-t` smoke tests with automatic rollback.
- **Host Isolation**: Automated tests and isolated runs under `PRISMLINE_DATA_DIR` (or legacy `SPARKLEX_DATA_DIR`) refuse to mutate `HKCU\Internet Settings`, `HKCU\Run`, `HKCU\Software\Classes`, or Windows services.
