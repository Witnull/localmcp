import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK_NAMES = Object.freeze(["pre-push"]);

export function ensureGitHooksConfigured(rootDir = REPO_ROOT) {
  if (!existsSync(path.join(rootDir, ".git")) || !existsSync(path.join(rootDir, ".githooks"))) {
    return { configured: false, reason: "missing_git_or_hooks" };
  }
  if (process.platform !== "win32") {
    for (const name of HOOK_NAMES) {
      const p = path.join(rootDir, ".githooks", name);
      if (!existsSync(p)) continue;
      try {
        const mode = statSync(p).mode & 0o777;
        if ((mode & 0o111) !== 0o111) chmodSync(p, mode | 0o755);
      } catch {}
    }
  }
  try {
    const current = execFileSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: rootDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (current === ".githooks") return { configured: true, already: true };
  } catch {}
  try {
    execFileSync("git", ["config", "core.hooksPath", ".githooks"], {
      cwd: rootDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    return { configured: true, already: false };
  } catch (err) {
    return { configured: false, error: err?.message || String(err) };
  }
}

export function checkPackageLockConsistency(rootDir = REPO_ROOT) {
  const pkgPath = path.join(rootDir, "package.json");
  const lockPath = path.join(rootDir, "package-lock.json");
  if (!existsSync(pkgPath) || !existsSync(lockPath)) return { ok: true, issues: [] };
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const rootLock = lock.packages?.[""] || {};
  const issues = [];
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const a = pkg[field] || {};
    const b = rootLock[field] || {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[k] !== b[k]) issues.push(`${field}.${k}: package.json=${a[k] ?? "(none)"} vs lock=${b[k] ?? "(none)"}`);
    }
  }
  return { ok: issues.length === 0, issues };
}

function runStep(label, args) {
  console.log(`[pre-push] ${label}...`);
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    windowsHide: true,
  });
  if (res.status !== 0) {
    console.error(`[pre-push] FAILED: ${label}`);
    process.exit(res.status || 1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cmd = process.argv[2] || "pre-push";
  if (cmd === "pre-push") {
    const lockCheck = checkPackageLockConsistency(REPO_ROOT);
    if (!lockCheck.ok) {
      console.error("[pre-push] package.json / package-lock.json mismatch:");
      for (const issue of lockCheck.issues) console.error("  -", issue);
      process.exit(1);
    }
    runStep("Syntax & version check", ["scripts/check.js"]);
    runStep("Curated 17-tool & security tests", ["--test", "scripts/tests/dev-fast-tools.test.js"]);
    console.log("[pre-push] All checks passed.");
  }
}
