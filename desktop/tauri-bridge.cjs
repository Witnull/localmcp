"use strict";

const crypto = require("node:crypto");
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { RuntimeManager } = require("./runtime-manager.cjs");

const execFileAsync = promisify(execFile);

const ROOT_DIR = path.resolve(__dirname, "..");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")).version || "0.2.11";
  } catch {
    return "0.2.11";
  }
})();

function resolveDataDir() {
  if (process.env.LOCALMCP_DATA_DIR) return path.resolve(process.env.LOCALMCP_DATA_DIR);
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "LocalMCP");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "LocalMCP");
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "LocalMCP");
}

function isSafeExternalUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function pipeToCommand(cmd, args, text) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr || `${cmd} exit ${code}`))));
    child.stdin.end(text, "utf8");
  });
}

async function copyToClipboard(text) {
  const str = String(text ?? "");
  if (process.platform === "win32") {
    await pipeToCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Set-Clipboard -Value ([Console]::In.ReadToEnd())"], str);
    return;
  }
  if (process.platform === "darwin") {
    await pipeToCommand("pbcopy", [], str);
    return;
  }
  for (const [cmd, args] of [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]]) {
    try {
      await pipeToCommand(cmd, args, str);
      return;
    } catch {}
  }
  throw new Error("No clipboard utility found (install wl-copy, xclip, or xsel).");
}

async function openExternalUrl(url) {
  if (!isSafeExternalUrl(url)) throw new Error("Blocked unsafe URL");
  if (process.platform === "win32") {
    spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

async function openLocalPath(targetPath, { reveal = false } = {}) {
  const raw = String(targetPath || "").trim();
  if (!raw) return;
  const expanded =
    raw === "~"
      ? os.homedir()
      : /^~[\\/]/.test(raw)
      ? path.join(os.homedir(), raw.slice(2))
      : raw;
  const resolved = path.resolve(expanded);
  if (process.platform === "win32") {
    const args = reveal ? [`/select,${resolved}`] : [resolved];
    spawn("explorer.exe", args, { detached: true, stdio: "ignore", windowsHide: false }).unref();
  } else if (process.platform === "darwin") {
    const args = reveal ? ["-R", resolved] : [resolved];
    spawn("open", args, { detached: true, stdio: "ignore" }).unref();
  } else {
    const target = reveal && fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? path.dirname(resolved) : resolved;
    spawn("xdg-open", [target], { detached: true, stdio: "ignore" }).unref();
  }
}

async function pickDirectoryDialog(title = "Select Folder") {
  if (process.platform !== "win32") return { canceled: true, path: null };
  const ps = [
    "Add-Type -AssemblyName System.Windows.Forms;",
    "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
    `$d.Description = '${String(title).replace(/'/g, "''")}';`,
    "$d.UseDescriptionForTitle = $true;",
    "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }",
  ].join(" ");
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], {
      windowsHide: false,
      timeout: 120_000,
    });
    const picked = String(stdout || "").trim();
    if (!picked) return { canceled: true, path: null };
    return { canceled: false, path: picked };
  } catch {
    return { canceled: true, path: null };
  }
}

async function pickFileDialog(title = "Select File") {
  if (process.platform !== "win32") return { canceled: true, path: null };
  const ps = [
    "Add-Type -AssemblyName System.Windows.Forms;",
    "$d = New-Object System.Windows.Forms.OpenFileDialog;",
    `$d.Title = '${String(title).replace(/'/g, "''")}';`,
    "$d.Filter = 'Markdown & Text (*.md;*.txt)|*.md;*.txt|All files (*.*)|*.*';",
    "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }",
  ].join(" ");
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], {
      windowsHide: false,
      timeout: 120_000,
    });
    const picked = String(stdout || "").trim();
    if (!picked) return { canceled: true, path: null };
    return { canceled: false, path: picked };
  } catch {
    return { canceled: true, path: null };
  }
}

async function applyWindowsStartup(enabled, silent) {
  if (process.platform !== "win32") return;
  const exePath = process.env.LOCALMCP_EXE_PATH || "";
  if (!exePath || !fs.existsSync(exePath)) return;
  const regKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  if (enabled) {
    const cmd = silent ? `"${exePath}" --silent` : `"${exePath}"`;
    await execFileAsync("reg.exe", ["add", regKey, "/v", "LocalMCP", "/t", "REG_SZ", "/d", cmd, "/f"], { windowsHide: true }).catch(() => {});
  } else {
    await execFileAsync("reg.exe", ["delete", regKey, "/v", "LocalMCP", "/f"], { windowsHide: true }).catch(() => {});
  }
}

function launchCleanUninstall({ exePath, dataDir, runtimeDir, purgeAllData }) {
  if (process.platform === "win32") {
    const psLines = [
      "Start-Sleep -Milliseconds 900",
      "Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'LocalMCP' -ErrorAction SilentlyContinue",
      "Remove-Item -Path 'HKCU:\\Software\\Classes\\localmcp' -Recurse -Force -ErrorAction SilentlyContinue",
    ];
    if (runtimeDir) {
      psLines.push(`Remove-Item -LiteralPath '${runtimeDir.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue`);
    }
    if (purgeAllData && dataDir) {
      psLines.push(`Remove-Item -LiteralPath '${dataDir.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue`);
    }
    if (exePath && fs.existsSync(exePath)) {
      psLines.push(`Remove-Item -LiteralPath '${exePath.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue`);
    }
    const encoded = Buffer.from(psLines.join("\n"), "utf16le").toString("base64");
    spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
    return;
  }

  const shQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const cmds = ["sleep 1"];
  if (runtimeDir) cmds.push(`rm -rf ${shQuote(runtimeDir)}`);
  if (purgeAllData && dataDir) cmds.push(`rm -rf ${shQuote(dataDir)}`);
  if (exePath && fs.existsSync(exePath)) cmds.push(`rm -f ${shQuote(exePath)}`);
  spawn("/bin/sh", ["-c", cmds.join("; ")], { detached: true, stdio: "ignore" }).unref();
}

async function startBridge() {
  const dataDir = resolveDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const token = process.env.LOCALMCP_BRIDGE_TOKEN || crypto.randomBytes(24).toString("hex");
  const requestedPort = Number(process.env.LOCALMCP_BRIDGE_PORT || 0);

  const binDir = process.env.LOCALMCP_BIN_DIR || (fs.existsSync(path.join(ROOT_DIR, "bin")) ? path.join(ROOT_DIR, "bin") : "");
  const runtime = new RuntimeManager(ROOT_DIR, {
    dataDir,
    binDir,
    isBundled: Boolean(binDir),
    appVersion: PKG_VERSION,
    mode: process.env.LOCALMCP_RUNTIME_MODE || "portable",
  });

  const sseClients = new Set();

  function broadcast(event, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  runtime.on("state", (snap) => broadcast("state", snap));
  runtime.on("audit-event", (entry) => broadcast("audit-event", entry));
  runtime.on("log-line", (entry) => broadcast("log-line", entry));
  runtime.on("tunnel-conflict-downgrade", (notice) => {
    if (notice?.message) broadcast("toast", { message: notice.message, isError: true });
  });
  runtime.on("local-port-changed", (info) => {
    if (info?.port) broadcast("toast", { message: `Local MCP port switched to ${info.port}`, isError: false });
  });

  async function handleAction(action, payload = {}) {
    switch (action) {
      case "getState":
        runtime.syncSettingsFromDiskIfChanged?.({ emit: false });
        return runtime.getSnapshot();
      case "startSession":
        return await runtime.startSession(payload);
      case "stopSession":
        return await runtime.stopSession();
      case "authorizeCloudflare":
        return await runtime.authorizeCloudflareLogin({ reset: Boolean(payload?.reset) });
      case "suggestCfPrefix":
        return { prefix: runtime.suggestCloudflarePrefix() };
      case "cancelCloudflareAuth":
        return runtime.cancelCloudflareAuth();
      case "continueCloudflareAuth": {
        const cfUrl = String(runtime.cfAuthLoginUrl || "").trim();
        if (isSafeExternalUrl(cfUrl)) {
          await openExternalUrl(cfUrl);
          return { ok: true };
        }
        return { ok: false };
      }
      case "copyConnectorUrl": {
        const full = runtime.getConnectorUrl({ masked: false });
        if (!full) throw new Error("Not connected yet.");
        await copyToClipboard(full);
        return { ok: true };
      }
      case "copyText":
        await copyToClipboard(payload?.text ?? "");
        return { ok: true };
      case "updatePermission":
        return await runtime.updatePermission(payload.key, Boolean(payload.enabled));
      case "updatePermissionsBatch":
        return await runtime.updatePermissionsBatch(payload.permissions || {});
      case "pickDirectory":
        return await pickDirectoryDialog("Select Allowed Workspace Folder");
      case "setWorkspaceRoots":
        return await runtime.setWorkspaceRoots(payload.roots);
      case "updateAllowedRoots":
        return await runtime.updateAllowedRoots(payload.roots);
      case "setAutoScanDrives":
        return await runtime.setAutoScanDrives(Boolean(payload.enabled));
      case "rescanDrives":
        return await runtime.rescanDrives();
      case "updateDesktopSettings": {
        const updated = runtime.saveSettings(payload);
        await runtime.waitForPendingReload?.();
        if (payload.launchAtStartup !== undefined || payload.silentStartup !== undefined) {
          await applyWindowsStartup(Boolean(updated.launchAtStartup), Boolean(updated.silentStartup));
        }
        runtime.emitState();
        return runtime.getSnapshot();
      }
      case "getPublicShareStats":
        return await runtime.getPublicShareStats();
      case "revokeAllPublicShares":
        return await runtime.revokeAllPublicShares();
      case "getGuide":
        return {
          content: runtime.readGuideContent(),
          preview: await runtime.buildInstructionPreview(),
        };
      case "saveGuide": {
        const saved = runtime.saveGuideContent(payload.content);
        return { ...saved, preview: await runtime.buildInstructionPreview() };
      }
      case "setGuideSource": {
        const mode = ["auto", "file", "none"].includes(String(payload?.mode || "").trim().toLowerCase())
          ? String(payload.mode).trim().toLowerCase()
          : "auto";
        const filePath = mode === "file" ? String(payload?.filePath || "").trim() : "";
        runtime.saveSettings({ guideSourceMode: mode, guideSourceFile: filePath });
        await runtime.notifyActiveBackendReload?.();
        runtime.emitState();
        return { ok: true, state: runtime.getSnapshot(), preview: await runtime.buildInstructionPreview() };
      }
      case "previewGuide":
        return await runtime.buildInstructionPreview(payload?.content);
      case "toggleSkillPack":
        return await runtime.setSkillPackEnabled(payload?.id, Boolean(payload?.enabled));
      case "setSkillExposed":
        return await runtime.setSkillExposed(payload?.name, Boolean(payload?.exposed));
      case "setSkillsExposedBatch":
        return await runtime.setSkillsExposedBatch(payload?.names, Boolean(payload?.exposed));
      case "setSkillPinned":
        return await runtime.setSkillPinned(payload?.name, Boolean(payload?.pinned));
      case "setPrimarySkillDir": {
        const { invalidateDiscoveryCache } = await runtime.importAppModule("src", "core", "context-discovery.js");
        const { cleanupOwnedMeshEverywhere, meshInstalled } = await runtime.importAppModule("src", "core", "mesh.js");
        const { uninstallSkillPack } = await runtime.importAppModule("src", "core", "skill-packs.js");
        const oldPrimary = runtime.settings.primarySkillDir;
        let dir = "";
        if (payload?.dir) {
          dir = String(payload.dir).trim();
        } else if (!payload?.reset) {
          const picked = await pickDirectoryDialog("Select Primary Skills Folder");
          if (picked.canceled || !picked.path) return { canceled: true };
          dir = picked.path;
        }
        const homedir = os.homedir();
        const prevResolved = path.resolve(oldPrimary || path.join(homedir, ".agents", "skills"));
        const nextResolved = path.resolve(dir || path.join(homedir, ".agents", "skills"));
        if (prevResolved !== nextResolved) {
          if (runtime.settings.autoInjectMesh !== false) {
            cleanupOwnedMeshEverywhere(runtime.settings.meshDir || oldPrimary, homedir);
          }
          for (const packId of runtime.settings.enabledSkillPacks || []) {
            try {
              uninstallSkillPack(packId, { primarySkillDir: oldPrimary, homedir });
            } catch {}
          }
        }
        const meshDir =
          runtime.settings.autoInjectMesh !== false
            ? nextResolved
            : runtime.settings.meshDir || (meshInstalled(oldPrimary) ? prevResolved : "");
        runtime.saveSettings({ primarySkillDir: dir, meshDir });
        invalidateDiscoveryCache();
        runtime.invalidateDiscoverToolsCache({ includeAgentProbes: false });
        await runtime.discoverLocalTools({ autoSync: true, force: true });
        await runtime.notifyActiveBackendReload?.();
        runtime.emitState();
        return { canceled: false };
      }
      case "addCustomSkillDir": {
        const { invalidateDiscoveryCache } = await runtime.importAppModule("src", "core", "context-discovery.js");
        let dir = String(payload?.dir || "").trim();
        if (!dir) {
          const picked = await pickDirectoryDialog("Select Custom Skills Folder");
          if (picked.canceled || !picked.path) return { canceled: true };
          dir = picked.path;
        }
        const resolved = path.resolve(dir);
        const existing = Array.isArray(runtime.settings.customSkillDirs) ? runtime.settings.customSkillDirs : [];
        const nextDirs = existing.some((d) => path.relative(path.resolve(d), resolved) === "")
          ? existing
          : [...existing, resolved];
        runtime.saveSettings({ customSkillDirs: nextDirs });
        invalidateDiscoveryCache();
        runtime.invalidateDiscoverToolsCache({ includeAgentProbes: false });
        const library = await runtime.discoverLocalTools({ autoSync: false, force: true });
        await runtime.notifyActiveBackendReload?.();
        runtime.emitState();
        return { canceled: false, dir: resolved, library };
      }
      case "removeCustomSkillDir": {
        const { invalidateDiscoveryCache } = await runtime.importAppModule("src", "core", "context-discovery.js");
        const target = String(payload?.dir || "").trim();
        if (!target) throw new Error("Missing custom skills folder path.");
        const resolvedTarget = path.resolve(target);
        const existing = Array.isArray(runtime.settings.customSkillDirs) ? runtime.settings.customSkillDirs : [];
        const nextDirs = existing.filter((d) => path.relative(path.resolve(d), resolvedTarget) !== "");
        runtime.saveSettings({ customSkillDirs: nextDirs });
        invalidateDiscoveryCache();
        runtime.invalidateDiscoverToolsCache({ includeAgentProbes: false });
        const library = await runtime.discoverLocalTools({ autoSync: false, force: true });
        await runtime.notifyActiveBackendReload?.();
        runtime.emitState();
        return { ok: true, library };
      }
      case "readSkillContent": {
        const { getStandardSkillCandidates } = await runtime.importAppModule("src", "core", "context-discovery.js");
        const homedir = os.homedir();
        const primaryPath = path.resolve(runtime.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
        const allowedRoots = [
          ...getStandardSkillCandidates(homedir).map((c) => path.resolve(c.dir)),
          primaryPath,
          ...(Array.isArray(runtime.settings.customSkillDirs) ? runtime.settings.customSkillDirs : []).map((d) => path.resolve(d)),
        ];
        const resolveRealAllowed = (root) => {
          try {
            return fs.realpathSync(root);
          } catch {
            return path.resolve(root);
          }
        };
        const realRoots = allowedRoots.map(resolveRealAllowed);
        const rawPath = String(payload?.path || "").trim();
        if (!rawPath) throw new Error("Missing skill path.");
        const resolved = path.resolve(rawPath);
        if (path.basename(resolved).toLowerCase() !== "skill.md") {
          throw new Error("Only SKILL.md files can be read.");
        }
        const realFile = fs.realpathSync(resolved);
        const inside = realRoots.some((root) => {
          const rel = path.relative(root, realFile);
          return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
        });
        if (!inside) throw new Error("Skill path is outside allowed skill folders.");
        const raw = fs.readFileSync(realFile, "utf8");
        let name = path.basename(path.dirname(realFile));
        let description = "";
        let body = raw;
        let extraFrontmatter = "";
        const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
        if (fmMatch) {
          const fmLines = fmMatch[1].split(/\r?\n/);
          const preserved = [];
          for (const line of fmLines) {
            const mName = line.match(/^\s*name\s*:\s*(.+?)\s*$/i);
            const mDesc = line.match(/^\s*description\s*:\s*(.+?)\s*$/i);
            if (mName) name = mName[1].replace(/^["']|["']$/g, "").trim();
            else if (mDesc) description = mDesc[1].replace(/^["']|["']$/g, "").trim();
            else preserved.push(line);
          }
          extraFrontmatter = preserved.join("\n").trim();
          body = fmMatch[2].replace(/^\r?\n/, "");
        }
        return { ok: true, name, description, body, raw, extraFrontmatter, path: realFile, dirPath: path.dirname(realFile) };
      }
      case "saveSkill": {
        const { getStandardSkillCandidates, invalidateDiscoveryCache } = await runtime.importAppModule("src", "core", "context-discovery.js");
        const homedir = os.homedir();
        const primaryPath = path.resolve(runtime.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
        const allowedRoots = [
          ...getStandardSkillCandidates(homedir).map((c) => path.resolve(c.dir)),
          primaryPath,
          ...(Array.isArray(runtime.settings.customSkillDirs) ? runtime.settings.customSkillDirs : []).map((d) => path.resolve(d)),
        ];
        const resolveRealAllowed = (root) => {
          try {
            return fs.realpathSync(root);
          } catch {
            return path.resolve(root);
          }
        };
        const realRoots = allowedRoots.map(resolveRealAllowed);
        const cleanName = String(payload?.name || "").trim();
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(cleanName)) {
          throw new Error("Skill name must be 1–64 chars (letters, numbers, '.', '_', '-').");
        }
        const cleanDesc = String(payload?.description || "").replace(/[\r\n]+/g, " ").trim();
        const cleanBody = String(payload?.body || "").replace(/\r\n/g, "\n").trim();
        const quotedDesc = cleanDesc ? JSON.stringify(cleanDesc) : '""';

        let preservedLines = [];
        let skillMdPath = "";
        if (payload?.originalPath) {
          const resolvedOrig = path.resolve(String(payload.originalPath));
          if (path.basename(resolvedOrig).toLowerCase() !== "skill.md") {
            throw new Error("Invalid skill file path.");
          }
          const realOrig = fs.realpathSync(resolvedOrig);
          const inside = realRoots.some((root) => {
            const rel = path.relative(root, realOrig);
            return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
          });
          if (!inside) throw new Error("Skill path is outside allowed skill folders.");
          try {
            const existingRaw = fs.readFileSync(realOrig, "utf8");
            const existingFm = existingRaw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
            if (existingFm) {
              const fmLines = existingFm[1].split(/\r?\n/);
              let skippingKey = false;
              for (const line of fmLines) {
                if (/^[ \t]/.test(line)) {
                  if (!skippingKey) preservedLines.push(line);
                  continue;
                }
                if (/^(?:name|description)\s*:/i.test(line)) {
                  skippingKey = true;
                } else {
                  skippingKey = false;
                  preservedLines.push(line);
                }
              }
            }
          } catch {}
          const oldDir = path.dirname(realOrig);
          const oldFolderName = path.basename(oldDir);
          if (oldFolderName !== cleanName) {
            const parentDir = path.dirname(oldDir);
            const nextDir = path.join(parentDir, cleanName);
            const nextInside = realRoots.some((root) => {
              const rel = path.relative(root, nextDir);
              return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
            });
            if (!nextInside) throw new Error("Renamed skill path is outside allowed skill folders.");
            const isCaseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";
            const isCaseOnlyRename = isCaseInsensitiveFs && oldFolderName.toLowerCase() === cleanName.toLowerCase();
            if (!isCaseOnlyRename && fs.existsSync(nextDir)) {
              throw new Error(`A skill folder named "${cleanName}" already exists.`);
            }
            fs.renameSync(oldDir, nextDir);
            skillMdPath = path.join(nextDir, "SKILL.md");
          } else {
            skillMdPath = realOrig;
          }
        } else {
          const targetBase = path.resolve(String(payload?.targetDir || "").trim() || primaryPath);
          const realTargetBase = resolveRealAllowed(targetBase);
          const validBase = realRoots.some((root) => {
            const rel = path.relative(root, realTargetBase);
            return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel) && !rel.includes(path.sep));
          });
          if (!validBase) throw new Error("Target folder is not a configured skill folder.");
          const skillDir = path.join(realTargetBase, cleanName);
          fs.mkdirSync(skillDir, { recursive: true });
          const realSkillDir = fs.realpathSync(skillDir);
          const insideNew = realRoots.some((root) => {
            const rel = path.relative(root, realSkillDir);
            return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
          });
          if (!insideNew) throw new Error("Target skill directory escapes allowed skill folders.");
          skillMdPath = path.join(realSkillDir, "SKILL.md");
        }
        const fmParts = [`name: ${cleanName}`, `description: ${quotedDesc}`, ...preservedLines];
        const markdown = `---\n${fmParts.join("\n")}\n---\n\n${cleanBody}\n`;
        fs.writeFileSync(skillMdPath, markdown, "utf8");
        invalidateDiscoveryCache();
        runtime.invalidateDiscoverToolsCache({ includeAgentProbes: false });
        const library = await runtime.discoverLocalTools({ autoSync: false, force: true });
        await runtime.notifyActiveBackendReload?.();
        runtime.emitState();
        return { ok: true, path: skillMdPath, dirPath: path.dirname(skillMdPath), library };
      }
      case "deleteSkill": {
        const { getStandardSkillCandidates, invalidateDiscoveryCache } = await runtime.importAppModule("src", "core", "context-discovery.js");
        const homedir = os.homedir();
        const primaryPath = path.resolve(runtime.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
        const allowedRoots = [
          ...getStandardSkillCandidates(homedir).map((c) => path.resolve(c.dir)),
          primaryPath,
          ...(Array.isArray(runtime.settings.customSkillDirs) ? runtime.settings.customSkillDirs : []).map((d) => path.resolve(d)),
        ];
        const resolveRealAllowed = (root) => {
          try {
            return fs.realpathSync(root);
          } catch {
            return path.resolve(root);
          }
        };
        const realRoots = allowedRoots.map(resolveRealAllowed);
        const rawDir = String(payload?.dirPath || (payload?.path ? path.dirname(String(payload.path)) : "")).trim();
        if (!rawDir) throw new Error("Missing skill directory.");
        const resolvedDir = path.resolve(rawDir);
        const dirLstat = fs.lstatSync(resolvedDir);
        if (dirLstat.isSymbolicLink()) {
          throw new Error("Refusing to delete symlinked skill directory.");
        }
        const realDir = fs.realpathSync(resolvedDir);
        const isAllowedSkillDir = realRoots.some((root) => {
          const rel = path.relative(root, realDir);
          if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
          const depth = rel.split(path.sep).length;
          return depth === 1 || depth === 2;
        });
        const skillMdFile = path.join(realDir, "SKILL.md");
        if (!isAllowedSkillDir || !fs.existsSync(skillMdFile) || fs.lstatSync(skillMdFile).isSymbolicLink()) {
          throw new Error("Refusing to delete: path is not a valid local skill folder.");
        }
        fs.rmSync(realDir, { recursive: true, force: true });
        invalidateDiscoveryCache();
        runtime.invalidateDiscoverToolsCache({ includeAgentProbes: false });
        const library = await runtime.discoverLocalTools({ autoSync: false, force: true });
        await runtime.notifyActiveBackendReload?.();
        runtime.emitState();
        return { ok: true, library };
      }
      case "getLogs": {
        const src = String(payload?.source || payload?.channel || "audit");
        const lim = Number(payload?.limit || 300);
        if (typeof runtime.readLogsPage === "function") {
          return runtime.readLogsPage(src, lim);
        }
        const records = typeof runtime.readLogs === "function" ? runtime.readLogs(src, lim) : [];
        const list = Array.isArray(records) ? records : [];
        return { records: list, totalCount: list.length, truncated: false, omittedCount: 0 };
      }
      case "clearLogs": {
        const src = String(payload?.source || payload?.channel || "audit");
        if (typeof runtime.clearLog === "function") {
          return await runtime.clearLog(src);
        }
        return { ok: true };
      }
      case "openExternalUrl":
        await openExternalUrl(payload?.url);
        return { ok: true };
      case "openRelease":
        await openExternalUrl("https://github.com/Witnull/localmcp/releases");
        return { ok: true };
      case "openPath": {
        const target =
          payload?.which === "logs"
            ? runtime.logDir || path.join(dataDir, ".mcp-logs")
            : payload?.which === "audit"
            ? runtime.auditDir || path.join(dataDir, ".mcp-audit")
            : payload?.path || dataDir;
        if (!target) return { ok: false };
        await openLocalPath(target, { reveal: Boolean(payload?.reveal) });
        return { ok: true };
      }
      case "openDataDir":
        await openLocalPath(dataDir);
        return { ok: true };
      case "openAuditFile": {
        const auditDir = runtime.auditDir || path.join(dataDir, ".mcp-audit");
        const file = path.join(auditDir, "actions.jsonl");
        fs.mkdirSync(auditDir, { recursive: true });
        fs.closeSync(fs.openSync(file, "a"));
        await openLocalPath(file);
        return { ok: true };
      }
      case "quit":
        setTimeout(() => {
          void runtime.dispose().finally(() => process.exit(0));
        }, 120);
        return { ok: true };
      case "reloadMainWindow":
        return { ok: true };
      case "pickGuideSourceFile": {
        const picked = await pickFileDialog(payload?.title || "Select Instruction File (.md)");
        if (picked.canceled || !picked.path) return { canceled: true };
        runtime.saveSettings({ guideSourceMode: "file", guideSourceFile: picked.path });
        await runtime.notifyActiveBackendReload?.();
        runtime.emitState();
        return {
          canceled: false,
          filePath: picked.path,
          state: runtime.getSnapshot(),
          preview: await runtime.buildInstructionPreview(),
        };
      }
      case "discoverLocalTools":
        return await runtime.discoverLocalTools({
          force: Boolean(payload?.force),
          autoSync: Boolean(payload?.autoSync),
        });
      case "setAutoInjectMesh":
        return await runtime.setAutoInjectMesh(Boolean(payload?.enabled));
      case "setSessionEngineEnabled":
        return await runtime.setSessionEngineEnabled(payload?.engine, Boolean(payload?.enabled));
      case "launchAgentEngine":
        return await runtime.launchAgentEngine(payload?.engine);
      case "getDeviceIcon": {
        try {
          const { getDeviceIconState } = require("./device-icon.cjs");
          return getDeviceIconState();
        } catch {
          return { presetId: "terminal", presets: [] };
        }
      }
      case "setDeviceIconPreset": {
        try {
          const { setDeviceIconPreset } = require("./device-icon.cjs");
          return setDeviceIconPreset(payload?.presetId);
        } catch {
          return { ok: false };
        }
      }
      case "pickCustomDeviceIcon":
        return { canceled: true };
      case "getDiagnosticReport": {
        const errText = String(payload?.error || "").trim();
        return {
          ok: true,
          report: errText || `LocalMCP ${PKG_VERSION} (${process.platform}/${process.arch}) — dataDir: ${dataDir}`,
          agentPrompt: errText,
          platform: process.platform,
        };
      }
      case "getGlobalPolicy":
        return (await runtime.getGlobalPolicy?.()) || {};
      case "saveGlobalPolicy":
        return (await runtime.saveGlobalPolicy?.(payload || {})) || {};
      case "cleanCachesAndInjections":
        return await runtime.cleanCachesAndInjections();
      case "factoryReset":
        await applyWindowsStartup(false, false);
        return await runtime.factoryReset({ clearGuide: Boolean(payload?.clearGuide) });
      case "resetSettingsToDefaults":
        return runtime.resetSettingsToDefaults();
      case "uninstallApp": {
        const purgeAllData = Boolean(payload?.purgeAllData);
        await applyWindowsStartup(false, false);
        let prep = {};
        try {
          if (typeof runtime.prepareUninstall === "function") {
            prep = (await runtime.prepareUninstall({ purgeAllData })) || {};
          }
          await runtime.stopSession();
        } catch {}
        const runtimeDir = path.join(dataDir, "runtime");
        const exePath = process.env.LOCALMCP_EXE_PATH || "";
        launchCleanUninstall({ exePath, dataDir, runtimeDir, purgeAllData });
        setTimeout(() => {
          void runtime.dispose().finally(() => process.exit(0));
        }, 250);
        return { ok: true, launched: true, uninstalling: true, ...prep };
      }
      case "respondCommunityPrompt":
        return runtime.getSnapshot();
      case "checkUpdates":
        return { hasUpdate: false, upToDate: true, currentVersion: PKG_VERSION };
      case "consumePendingProtocolUris":
        return [];
      case "getPeersState":
        return { peers: [], discoveryActive: false };
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-LocalMCP-Token");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqToken = req.headers["x-localmcp-token"] || urlObj.searchParams.get("token") || "";
    if (reqToken !== token) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "GET" && urlObj.pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: PKG_VERSION, pid: process.pid }));
      return;
    }

    if (req.method === "GET" && urlObj.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: state\ndata: ${JSON.stringify(runtime.getSnapshot())}\n\n`);
      sseClients.add(res);
      const keepAlive = setInterval(() => {
        try { res.write(": ping\n\n"); } catch { clearInterval(keepAlive); sseClients.delete(res); }
      }, 20_000);
      req.on("close", () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === "POST" && urlObj.pathname === "/api/invoke") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const result = await handleAction(String(body.action || ""), body.payload || {});
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise((resolve) => server.listen(requestedPort, "127.0.0.1", resolve));
  const { port } = server.address();
  process.stdout.write(`LOCALMCP_BRIDGE_READY ${JSON.stringify({ port, token, pid: process.pid })}\n`);

  const shutdown = async () => {
    try { server.close(); } catch {}
    try { await runtime.dispose(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

startBridge().catch((err) => {
  process.stderr.write(`Bridge fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
