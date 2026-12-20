# LocalMCP

[![Version](https://img.shields.io/badge/version-0.2.11-blue.svg)](./version.json)
[![License](https://img.shields.io/badge/license-Apache--2.0-green.svg)](./LICENSE)
[![Runtime](https://img.shields.io/badge/runtime-Tauri%20v2-orange.svg)](./src-tauri)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](./.github/workflows)

A lean, single-binary **Model Context Protocol (MCP)** desktop server exposing a curated **17-tool developer and desktop automation suite** over a **Cloudflare Named Tunnel**.

Built as a focused personal fork of [ssesweb/local-mcp](https://github.com/ssesweb/local-mcp), packaged with **Tauri v2 + native WebView2** (no Electron/Chromium overhead, zero installer required).

---

## Features

- **Single Portable Executable**: Bundles the React UI, `node.exe`, `cloudflared.exe`, `cua-driver`, and MCP backend into one standalone binary (`LocalMCP-<version>-win-x64.exe`).
- **Zero-Reconnect Updates**: Replacing the executable automatically unpacks the updated runtime into `%LOCALAPPDATA%\LocalMCP\runtime\<hash>\` and prunes older versions while preserving your settings, Cloudflare tunnel credentials, and fixed `?secret-key=`.
- **Curated 17-Tool Dev Suite**: Low-overhead MCP schema optimized for code editing, verification, skill routing, and background Windows UI automation.
- **Background-First Desktop Control**: Uses bundled `cua-driver` (`v0.73.1`) and OS accessibility APIs to inspect and interact with apps without stealing focus.
- **Cross-Platform CI Builds**: Automated GitHub Actions builds for Windows (`.github/workflows/build.yml`) and macOS/Linux (`.github/workflows/build-unix.yml`).
- **Focused UI & Audit Logging**: English-only interface covering **Connect**, **Access & Permissions**, **Guide**, **Skills**, **Settings**, and real-time **AI Activity & Tunnel Logs**.

---

## Tool Suite (17 Tools)

| Category | Tools | Purpose |
| :--- | :--- | :--- |
| **Batched Code** | `batch_search`, `read_slices`, `quick_outline`, `apply_edits`, `run_checks` | Parallel search, targeted line/symbol reads, outlines, atomic hunk edits, and parallel build/lint/test runs |
| **Git & Filesystem** | `git_status_diff`, `list_directory`, `write_file`, `transfer_file` | Repo inspection, directory browsing, UTF-8/base64 writes, chunked I/O, copy/move/delete, and HTTP URL transfer |
| **Skills & Status** | `skill_lookup`, `computer_status` | Local skill catalog search and host capabilities/allowed roots check |
| **System & Tunnel** | `run_powershell`, `expose_port`, `open_target` | UTF-8 PowerShell execution, local/reverse port tunneling, and URL/path/app launching |
| **Desktop Automation** | `take_screenshot`, `desktop_inspect`, `desktop_act` | Window/screen capture, UI accessibility tree inspection, and background UI actions |

---

## Quick Start

### Standalone Binary (Windows)
1. Download `LocalMCP-<version>-win-x64.exe` from the latest [GitHub Release](https://github.com/Witnull/localmcp/releases).
2. Run `LocalMCP.exe` (first launch extracts the embedded runtime once; subsequent launches start immediately).
3. Configure your allowed root directories under **Access & Permissions**.
4. Connect your **Cloudflare Named Tunnel** and paste the generated connector URL into your MCP client.

### Updating Without Recreating Your Connector
1. Keep **Rotate key each session** set to **OFF**.
2. Quit the running `LocalMCP.exe` from the system tray.
3. Replace it with the new `LocalMCP.exe` and launch it again.
4. Your Cloudflare hostname and `?secret-key=` stay identical. Refresh `tools/list` in your client only if tool schemas changed.

---

## Security Model

- **Scoped Filesystem Access**: File and shell operations are constrained to explicitly allowed root directories configured in the app.
- **Secret-Key Protection**: Remote tunnel endpoints require your configured `?secret-key=` token.
- **Explicit Browser Profile Consent**: Attaching desktop automation to an existing browser profile is refused unless `cua-driver` is explicitly started with `--grant existing-profile` (or a matching manifest in bounded mode).
- **Local Audit Trail**: AI tool invocations and tunnel activity are logged inside the desktop app.

---

## Clean Uninstall

- **From the UI**: Open **Settings → Uninstall** to stop the server, remove startup registry entries, delete extracted runtimes, and remove `LocalMCP.exe`.
- **From CLI**:
  - Keep saved settings and tunnel config:
    ```bash
    LocalMCP.exe --uninstall
    ```
  - Full wipe (also deletes `%LOCALAPPDATA%\LocalMCP`):
    ```bash
    LocalMCP.exe --uninstall --purge
    ```

---

## Local Development

```bash
npm ci
npm run desktop:ui                          # Build Vite React UI into desktop/renderer-dist/
node scripts/check.js                       # Syntax and version verification
node --test scripts/tests/dev-fast-tools.test.js
```

To test the standalone Tauri runtime packer locally on Windows:

```bash
node desktop/build/pack-tauri-runtime.cjs
```

### Repository Structure

```text
src/            MCP server, tool implementations, and desktop automation bridge
desktop/        React UI, Vite config, and Tauri runtime packer scripts
src-tauri/      Tauri v2 Rust wrapper and bundling configuration
scripts/        Verification checks and dev-fast-tools tests
docs/           Additional documentation
.github/        CI and cross-platform release build workflows
```

---

## Differences From Upstream

This fork builds on [ssesweb/local-mcp](https://github.com/ssesweb/local-mcp) (`0.2.11` base) with a narrower solo-developer focus:

### Standalone Tauri v2 Shell & Packaging
- Single-executable Tauri v2 shell with a Node SSE bridge and clean uninstaller (`--uninstall`, `--uninstall --purge`), replacing Electron/Chromium distribution.
- Live boot progress overlay, localhost/IPC CSP rules, frameless window drag, OS detection, tunnel toast events, visible Explorer reveal, and hardened lifecycle handling.
- Bundled `cua-driver` (`v0.73.1`) binaries in the standalone runtime with `LOCALMCP_BIN_DIR` and `PATH` resolution.
- Separate macOS and Linux Tauri build workflow (`.github/workflows/build-unix.yml`) with thin-LTO config.

### Curated 17-Tool Suite & Skill System
- Narrowed the MCP registry to a curated 17-tool suite (`agy-fast` dev tools, `git_status_diff`, and detached `skill_lookup`) to minimize prompt token overhead.
- Top-level **Skills** CRUD UI with custom skill folders, 2-level collection auto-discovery (skipping `_archive`), markdown preview modal, and double-click in-place editing.
- IDF-weighted `skillQuery` ranking, slug-normalized `skillName` lookup, compact catalog output, and top-5 ranked matches instead of dumping all skills.
- Removed default third-party provider skill scans and heavy agent CLI probes; added `power-router` tree instructions and compact `run_steps` batching hints on `desktop_act`.

### Performance & Concurrency
- Disabled unused `Everything.exe` startup index warming.
- Async audit logging with cached log size and tool error logging.
- In-flight read deduplication, short-TTL read caching, per-file edit locks, incremental `src` hashing, raised concurrency caps, and a fast-lane PowerShell queue with `queueWaitMs`.

### Security & Build Hardening
- Hardened API, origin, and query authentication; stripped secret environment variables from child processes; fixed concurrency and FTS5 bugs.
- Removed CN mirrors/STUN endpoints and skipped prebuilt `tsfunnel`.

### UI Cleanup, Localization & Logging
- Translated remaining hardcoded Chinese desktop UI, tunnel, and error strings to English.
- Removed agent chats, contacts, Tailscale and non-Cloudflare tunnels, FPS/update UI, community milestone popups, social links, and dead Android/workflow/tool/doc/UI files.
- Flattened **Settings** navigation to a single layer, moved **Logs** to the outer left rail, overhauled the error dialog, and improved AI/tunnel logging.

### Tests, Hooks & CI
- Auto-build on push with single portable ZIP output and CI upgraded to Node 24.
- Simplified git hooks to a lightweight solo-dev pre-push check.
- Aligned auth/OAuth, lazy, perf, and steer tests with the curated tool set; archived mobile tests; pruned obsolete E2E, Android, dead-module, and release tests; and fixed dead `require` calls in `desktop/main.cjs`.

---

## License & Attribution

Licensed under the [Apache License, Version 2.0](./LICENSE).

Originally designed and developed by **Tong Li** (`@ssesweb`, [localmcp.net](https://localmcp.net)). See [NOTICE](./NOTICE) for full attribution details retained under Apache 2.0 Section 4(d).
