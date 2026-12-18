"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ensureCloudflaredBinary } = require("./release-bins.cjs");

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const STAGE_DIR = path.join(ROOT_DIR, "dist-tauri-stage");
const OUT_DIR = path.join(ROOT_DIR, "src-tauri", "resources");
const OUT_ZIP = path.join(OUT_DIR, "runtime-bundle.zip");
const OUT_HASH = path.join(OUT_DIR, "runtime-hash.txt");

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

async function main() {
  console.log("[pack-tauri-runtime] Preparing standalone runtime bundle...");
  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // 1. Copy src/
  copyDirRecursive(path.join(ROOT_DIR, "src"), path.join(STAGE_DIR, "src"));

  // 2. Copy desktop runtime scripts (exclude renderer-src, renderer-dist, build)
  const stageDesktop = path.join(STAGE_DIR, "desktop");
  fs.mkdirSync(stageDesktop, { recursive: true });
  for (const entry of fs.readdirSync(path.join(ROOT_DIR, "desktop"), { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!/\.(cjs|mjs|js|ps1|json)$/i.test(entry.name)) continue;
    fs.copyFileSync(path.join(ROOT_DIR, "desktop", entry.name), path.join(stageDesktop, entry.name));
  }

  // 3. Write prod-only package.json & install prod dependencies only (no Electron/Vite/devDeps)
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
  const prodPkg = {
    name: pkg.name,
    version: pkg.version,
    type: pkg.type,
    dependencies: pkg.dependencies,
  };
  fs.writeFileSync(path.join(STAGE_DIR, "package.json"), JSON.stringify(prodPkg, null, 2) + "\n", "utf8");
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

  // 4. Bundle node and cloudflared into bin/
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
    if (cfPath && fs.existsSync(cfPath)) {
      const cfDest = path.join(binDir, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
      fs.copyFileSync(cfPath, cfDest);
      if (process.platform !== "win32") {
        fs.chmodSync(cfDest, 0o755);
      }
      console.log(`[pack-tauri-runtime] Bundled ${path.basename(cfDest)} from ${cfPath}`);
    }
  } catch (err) {
    console.warn(`[pack-tauri-runtime] Warning: could not bundle cloudflared: ${err?.message || err}`);
  }

  // 5. Compress stage dir to runtime-bundle.zip
  fs.rmSync(OUT_ZIP, { force: true });
  if (process.platform === "win32") {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Compress-Archive -Path '${STAGE_DIR}\\*' -DestinationPath '${OUT_ZIP}' -CompressionLevel Optimal -Force`,
      ],
      { stdio: "inherit", windowsHide: true }
    );
  } else {
    execFileSync("zip", ["-rq", "-9", OUT_ZIP, "."], { cwd: STAGE_DIR, stdio: "inherit" });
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
