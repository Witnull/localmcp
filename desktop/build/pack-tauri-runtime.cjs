"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ensureCloudflaredBinary, ensureCuaDriverBinaries } = require("./release-bins.cjs");

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const STAGE_DIR = path.join(ROOT_DIR, "dist-tauri-stage");
const OUT_DIR = path.join(ROOT_DIR, "src-tauri", "resources");
const OUT_ZIP = path.join(OUT_DIR, "runtime-bundle.zip");
const OUT_HASH = path.join(OUT_DIR, "runtime-hash.txt");

// Explicit allowlist of desktop/ runtime scripts needed by tauri-bridge.cjs & runtime-manager.cjs
const DESKTOP_RUNTIME_ALLOWLIST = [
  "tauri-bridge.cjs",
  "runtime-manager.cjs",
  "perf-profile.cjs",
  "tunnel-subdomain.cjs",
  "device-icon.cjs",
  "frp-helper.cjs",
  "tsfunnel-helper.cjs",
  "hot-updater.cjs",
];

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function pruneNodeModules(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (/^(__tests__|tests?|docs?|examples?|\.github)$/i.test(entry.name)) {
        fs.rmSync(full, { recursive: true, force: true });
      } else {
        pruneNodeModules(full);
      }
    } else if (entry.isFile()) {
      if (/\.(d\.ts|d\.cts|d\.mts|map|md|markdown)$/i.test(entry.name) || /^(LICENSE|CHANGELOG|HISTORY|AUTHORS)/i.test(entry.name)) {
        fs.rmSync(full, { force: true });
      }
    }
  }
}

async function main() {
  const nodeMajor = Number(String(process.versions.node || "0").split(".")[0]);
  if (nodeMajor < 24) {
    throw new Error(`Node >= 24 is required to pack the Tauri runtime (current: v${process.versions.node})`);
  }

  console.log(`[pack-tauri-runtime] Preparing standalone runtime bundle (Node v${process.versions.node})...`);
  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // 1. Copy src/
  copyDirRecursive(path.join(ROOT_DIR, "src"), path.join(STAGE_DIR, "src"));

  // 2. Copy only required desktop runtime scripts (no Electron main.cjs/preload.cjs or build scripts)
  const stageDesktop = path.join(STAGE_DIR, "desktop");
  fs.mkdirSync(stageDesktop, { recursive: true });
  for (const file of DESKTOP_RUNTIME_ALLOWLIST) {
    const srcFile = path.join(ROOT_DIR, "desktop", file);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(stageDesktop, file));
    }
  }

  // 3. Copy package.json + package-lock.json intact so npm ci --omit=dev never hits lockfile mismatch
  fs.copyFileSync(path.join(ROOT_DIR, "package.json"), path.join(STAGE_DIR, "package.json"));
  if (fs.existsSync(path.join(ROOT_DIR, "package-lock.json"))) {
    fs.copyFileSync(path.join(ROOT_DIR, "package-lock.json"), path.join(STAGE_DIR, "package-lock.json"));
  }
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  execFileSync(npmCmd, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: STAGE_DIR,
    stdio: "inherit",
    windowsHide: true,
    shell: process.platform === "win32",
  });
  fs.rmSync(path.join(STAGE_DIR, "package-lock.json"), { force: true });
  pruneNodeModules(path.join(STAGE_DIR, "node_modules"));

  // 4. Bundle node, cloudflared, and cua-driver into bin/
  const binDir = path.join(STAGE_DIR, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const nodeDest = path.join(binDir, process.platform === "win32" ? "node.exe" : "node");
  fs.copyFileSync(process.execPath, nodeDest);
  if (process.platform !== "win32") {
    fs.chmodSync(nodeDest, 0o755);
  }
  console.log(`[pack-tauri-runtime] Bundled ${path.basename(nodeDest)} from ${process.execPath}`);

  try {
    const cfBin = await ensureCloudflaredBinary({ rootDir: ROOT_DIR, platform: process.platform, arch: process.arch });
    const cfPath = typeof cfBin === "string" ? cfBin : cfBin?.path || cfBin?.binPath;
    if (!cfPath || !fs.existsSync(cfPath)) {
      throw new Error("cloudflared binary path missing after ensureCloudflaredBinary");
    }
    const cfDest = path.join(binDir, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
    fs.copyFileSync(cfPath, cfDest);
    if (process.platform !== "win32") {
      fs.chmodSync(cfDest, 0o755);
    }
    console.log(`[pack-tauri-runtime] Bundled ${path.basename(cfDest)} from ${cfPath}`);
  } catch (err) {
    if (process.env.CI) {
      throw new Error(`Failed to bundle cloudflared in CI: ${err?.message || err}`);
    }
    console.warn(`[pack-tauri-runtime] Warning: could not bundle cloudflared: ${err?.message || err}`);
  }

  try {
    const cuaBins = await ensureCuaDriverBinaries({ rootDir: ROOT_DIR, platform: process.platform, arch: process.arch });
    if (!Array.isArray(cuaBins) || cuaBins.length === 0) {
      throw new Error("cua-driver binaries missing after ensureCuaDriverBinaries");
    }
    for (const item of cuaBins) {
      if (!item?.full || !fs.existsSync(item.full)) {
        throw new Error(`cua-driver binary path missing: ${item?.name || "unknown"}`);
      }
      const cuaDest = path.join(binDir, item.name);
      fs.copyFileSync(item.full, cuaDest);
      if (process.platform !== "win32") {
        fs.chmodSync(cuaDest, 0o755);
      }
      console.log(`[pack-tauri-runtime] Bundled ${item.name} from ${item.full}`);
    }
  } catch (err) {
    if (process.env.CI) {
      throw new Error(`Failed to bundle cua-driver in CI: ${err?.message || err}`);
    }
    console.warn(`[pack-tauri-runtime] Warning: could not bundle cua-driver: ${err?.message || err}`);
  }

  // 5. Compress stage dir to runtime-bundle.zip
  fs.rmSync(OUT_ZIP, { force: true });
  if (process.platform === "win32") {
    const escStage = STAGE_DIR.replace(/'/g, "''");
    const escOut = OUT_ZIP.replace(/'/g, "''");
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Compress-Archive -Path '${escStage}\\*' -DestinationPath '${escOut}' -CompressionLevel Optimal -Force`,
      ],
      { stdio: "inherit", windowsHide: true }
    );
  } else {
    execFileSync("zip", ["-rqy", "-9", OUT_ZIP, "."], { cwd: STAGE_DIR, stdio: "inherit" });
  }

  const zipBuf = fs.readFileSync(OUT_ZIP);
  const hash = crypto.createHash("sha256").update(zipBuf).digest("hex").slice(0, 12);
  fs.writeFileSync(OUT_HASH, hash, "utf8");
  fs.rmSync(STAGE_DIR, { recursive: true, force: true });

  const mb = (zipBuf.length / (1024 * 1024)).toFixed(2);
  console.log(`[pack-tauri-runtime] Created ${OUT_ZIP} (${mb} MB, hash=${hash})`);
}

main().catch((err) => {
  console.error("[pack-tauri-runtime] Failed:", err);
  process.exit(1);
});
