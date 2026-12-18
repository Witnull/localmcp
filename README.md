# LocalMCP (Personal Windows Fork)

Lean, single-file Windows desktop MCP server exposing a curated **16-tool dev & desktop automation suite** over a **Cloudflare Named Tunnel**—packaged as **one standalone `LocalMCP.exe`** (~50–65 MB, Tauri v2 + Windows 11 WebView2, zero Chromium bloat).

---

## Highlights
- **Single Standalone `.exe` (Tauri v2 + WebView2)**: Embeds the React UI, `node.exe`, `cloudflared.exe`, and MCP backend inside one portable executable (`LocalMCP-<ver>-win-x64.exe`)—no Electron/Chromium, no installer, ~3× smaller than Electron and ~4× lower RAM.
- **Zero-Reconnect Updates**: Replacing `LocalMCP.exe` automatically unpacks the updated runtime into `%LOCALAPPDATA%\LocalMCP\runtime\<hash>\` and prunes older versions while keeping your settings, Cloudflare tunnel credentials, and fixed `?secret-key=` intact—so your Gemini / web AI connector URL never changes.
- **Curated 16-Tool Dev Suite (`10,037 B` schema)**:
  - **Batched Code Tools (zero-dep `agy-fast-core`)**: `batch_search`, `read_slices`, `quick_outline`, `apply_edits`, `run_checks`
  - **Git & Filesystem**: `git_status_diff`, `list_directory`, `write_file`, `transfer_file`
  - **System & Windows Desktop**: `computer_status`, `run_powershell`, `expose_port`, `take_screenshot`, `open_target`, `desktop_inspect`, `desktop_act`
- **Lean UI & Detailed Logging**: English-only UI focused on **Connect**, **Access & Permissions**, **Guide**, **Skills**, **Settings**, and real-time **AI Activity & Tunnel Logs** (no community/social popups, no update nags, no Tailscale/FRP clutter).

---

## Quick Start (Standalone `.exe`)
1. Download `LocalMCP-<version>-win-x64.exe` from the latest GitHub Release (built automatically on every push to `main`).
2. Double-click `LocalMCP.exe` (first run extracts the embedded runtime once in ~1 s; subsequent launches are instant).
3. Connect your **Cloudflare Named Tunnel** and paste the connector URL into Gemini or any MCP client.

## Updating Without Recreating Your MCP Link
1. Keep **Rotate key each session** turned **OFF**.
2. Quit the running `LocalMCP.exe` from the system tray, replace it with the newly built `LocalMCP.exe`, and launch it again.
3. Your saved Cloudflare domain and `?secret-key=` stay identical—keep chatting immediately with zero connector changes (refresh `tools/list` in your client only if tool schemas change).

## Clean Uninstall
- **From inside the app**: Open **Settings → Uninstall** to stop the server, remove startup registry entries, delete the extracted runtime, and remove `LocalMCP.exe`.
- **From CLI**:
  - Keep saved settings/tunnel config: `LocalMCP.exe --uninstall`
  - Full wipe (removes `%LOCALAPPDATA%\LocalMCP` too): `LocalMCP.exe --uninstall --purge`

## Local Development
```bash
npm ci
npm run desktop:ui          # Build Vite React UI into desktop/renderer-dist/
node scripts/check.js       # Syntax & version verification
node --test scripts/tests/dev-fast-tools.test.js
```

To test the standalone runtime packer locally on Windows:
```bash
node desktop/build/pack-tauri-runtime.cjs
```
