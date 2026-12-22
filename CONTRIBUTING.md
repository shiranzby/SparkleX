# Contributing to Prismline

Thanks for contributing to **Prismline** (formerly SparkleX)! This project is licensed under **GNU GPL-3.0-or-later** with attribution preserved under GPL-3.0 §7(b) (`NOTICE` — author `shiranzby`, repository `https://github.com/shiranzby/SparkleX`).

## Development Prerequisites

- Windows 10/11
- Node.js 22+ & pnpm 10+
- Rust stable toolchain (MSVC) + WebView2 Runtime

## Common Commands

```powershell
pnpm install
pnpm typecheck
pnpm test
pnpm build
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

## Guidelines

1. **Zero host contamination**: Automated tests must run under an isolated `PRISMLINE_DATA_DIR` (or legacy `SPARKLEX_DATA_DIR`) and never touch live system proxy settings, `HKCU\Run`, URL schemes, or unrelated `mihomo.exe` processes.
2. **No forbidden native controls**: Use Prismline custom controls (`CSelect`, `ToggleSwitch`, `RangeSlider`, `SegmentedTabs`, `Modal`) instead of native `<select>`, `checkbox`, `radio`, `range`, `color`, or `window.confirm/alert/prompt`.
3. **Strict CSP**: Never add `'unsafe-eval'` or inline scripts.
4. **No secrets or real host data**: Use RFC 5737 documentation IPs (`192.0.2.x`, `2001:db8::/32`) and placeholder paths (`C:\Users\Demo`) in tests and docs.
5. **Attribution**: Keep `LICENSE` and `NOTICE` intact in all forks and redistributions.
