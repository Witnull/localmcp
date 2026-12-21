import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { appendLog, flushAllLogsSync, logLimit } from "../../src/core/bounded-log.js";
import { runChecks } from "../../src/tools/agy-fast-core.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { openUiDb } from "../../src/ui/ui-db.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const LOOPBACK_HOST = "127.0.0.1";

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, LOOPBACK_HOST, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: LOOPBACK_HOST,
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function rawWsUpgrade({ port, reqPath = "/api/ui/ws", headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, LOOPBACK_HOST);
    let buf = "";
    const done = (statusCode) => {
      socket.destroy();
      resolve(statusCode);
    };
    socket.on("error", reject);
    socket.on("connect", () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${LOOPBACK_HOST}:${port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      ];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const m = buf.match(/^HTTP\/1\.1\s+(\d{3})/);
      if (m) done(Number(m[1]));
    });
    socket.on("end", () => done(0));
  });
}

async function waitForHealth(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await rawHttpRequest({ port, reqPath: "/health" });
      if (r.statusCode === 200) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 60));
  }
  return false;
}

test("agy-fast-core runChecks strips host secret and runtime env vars", async () => {
  const keys = [
    "SECRET_KEY",
    "LOCAL_CONTROL_PIN",
    "DOTENV_CONFIG_PATH",
    "MCP_GUIDE_FILE",
    "LOCALMCP_HOST_SECRET_KEY",
    "LOCALMCP_SESSION_ENV_FILE",
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.SECRET_KEY = "unit-secret";
    process.env.LOCAL_CONTROL_PIN = "123456";
    process.env.DOTENV_CONFIG_PATH = "C:\\fake\\.env";
    process.env.MCP_GUIDE_FILE = "C:\\fake\\GUIDE.md";
    process.env.LOCALMCP_HOST_SECRET_KEY = "host-secret";
    process.env.LOCALMCP_SESSION_ENV_FILE = "C:\\fake\\session.env";

    const keyArrLiteral = `[${keys.map((k) => `'${k}'`).join(",")}]`;
    const probe = `node -e "console.log(${keyArrLiteral}.map(k=>k+':'+Boolean(process.env[k])).join(','))"`;
    const res = await runChecks({ cwd: REPO_ROOT, commands: [{ name: "strip-check", command: probe }] });
    assert.ok(!res.isError, res.text);
    const expected = keys.map((k) => `${k}:false`).join(",");
    assert.ok(res.text.includes(expected), res.text);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("bounded-log flushAllLogsSync handles externally deleted oversized log file without ENOENT", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-blog-"));
  const logFile = path.join(dir, "audit.log");
  try {
    fs.writeFileSync(logFile, Buffer.alloc(logLimit + 1024, "x"));
    appendLog(logFile, "first\n");
    flushAllLogsSync();
    fs.rmSync(logFile, { force: true });
    appendLog(logFile, Buffer.alloc(logLimit, "y"));
    assert.doesNotThrow(() => flushAllLogsSync());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skill_lookup blocks symlinked SKILL.md pointing outside allowed roots / sensitive paths", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-skill-sym-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const skillsRoot = path.join(dir, "skills");
  const evilSkillDir = path.join(skillsRoot, "evil-sym");
  const outsideDir = path.join(dir, "outside");
  fs.mkdirSync(evilSkillDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const secretFile = path.join(outsideDir, ".env");
  fs.writeFileSync(secretFile, "SECRET=do-not-leak\n", "utf8");
  const symPath = path.join(evilSkillDir, "SKILL.md");
  try {
    fs.symlinkSync(secretFile, symPath, "file");
  } catch (err) {
    if (err?.code === "EPERM") {
      t.skip("Windows symlink privilege unavailable for file symlink test.");
      return;
    }
    throw err;
  }

  const config = createRuntimeConfig({
    cwd: skillsRoot,
    env: {
      ...process.env,
      LOCAL_CONTROL_ROOTS: skillsRoot,
      PRIMARY_SKILL_DIR: skillsRoot,
      SENSITIVE_PATH_GUARD: "1",
    },
  });
  config.state.primarySkillDir = skillsRoot;
  config.state.allowedRoots = [skillsRoot];
  const auth = createAuthService({ config });
  const registry = createToolRegistry({ config, auth, audit: { record: async () => {} }, portProxy: null });
  const res = await registry.callTool(
    { params: { name: "skill_lookup", arguments: { name: "evil-sym" } } },
    { kind: "secret-key", scope: "local.control" }
  );
  const parsed = JSON.parse(res.content[0].text);
  assert.equal(parsed.requestedSkill.found, false);
  assert.ok(!String(res.content[0].text).includes("do-not-leak"));
});

test("write_file invalidates dev-fast readCache so subsequent read_slices sees updated text", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-rcache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "sample.txt");
  fs.writeFileSync(target, "line-old\n", "utf8");

  const config = createRuntimeConfig({
    cwd: dir,
    env: { ...process.env, LOCAL_CONTROL_ROOTS: dir, ALLOW_WRITES: "1" },
  });
  config.state.allowedRoots = [dir];
  config.state.allowWrites = true;
  const auth = createAuthService({ config });
  const registry = createToolRegistry({ config, auth, audit: { record: async () => {} }, portProxy: null });
  const ctx = { kind: "secret-key", scope: "local.control" };

  const first = await registry.callTool(
    { params: { name: "read_slices", arguments: { cwd: dir, slices: [{ path: "sample.txt", ranges: [[1, 5]] }] } } },
    ctx
  );
  assert.ok(first.content[0].text.includes("line-old"));

  await registry.callTool(
    { params: { name: "write_file", arguments: { path: target, content: "line-new\n", mode: "overwrite" } } },
    ctx
  );

  const second = await registry.callTool(
    { params: { name: "read_slices", arguments: { cwd: dir, slices: [{ path: "sample.txt", ranges: [[1, 5]] }] } } },
    ctx
  );
  assert.ok(second.content[0].text.includes("line-new"), second.content[0].text);
});

test("ui-db CJK2 contentless FTS5 delete resets last_insert_rowid cleanly across multiple turns", () => {
  const db = openUiDb(":memory:");
  try {
    const now = Date.now();
    db.upsertSessions([
      {
        id: "s-cjk-1",
        sessionId: "cjk-1",
        engine: "codex",
        title: "测试会话",
        preview: "差评分析",
        cwd: "C:/work",
        projectKey: "c:/work",
        projectPath: "C:/work",
        projectName: "work",
        status: "ready",
        mtimeMs: now,
        updatedAt: new Date(now).toISOString(),
        sourcePath: "C:/tmp/cjk-1.jsonl",
        sourceMtimeMs: now,
        sourceSize: 512,
      },
    ]);
    db.saveSessionTurns("s-cjk-1", {
      turns: [
        { kind: "user", text: "汇总亚马逊店铺 VOC 客户之声和核心差评原因" },
        { kind: "assistant", text: "主要差评集中在物流时效和说明书缺失问题。" },
      ],
      sourceMtimeMs: now,
      sourceSize: 512,
      parserVer: 1,
    });
    assert.equal(db.deleteSessions(["s-cjk-1"]), 1);
  } finally {
    db.close();
  }
});

test("runPowerShell concurrency queue caps concurrent executions at configured limit", { skip: process.platform !== "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ps-cap-"));
  try {
    const script = [
      `import { createRuntimeConfig } from "./src/core/config.js";`,
      `import { runPowerShell } from "./src/tools/system.js";`,
      `import fs from "node:fs";`,
      `import path from "node:path";`,
      `const dir = ${JSON.stringify(dir)};`,
      `const cfg = createRuntimeConfig({ cwd: dir });`,
      `const job = async (id) => {`,
      `  const outPath = path.join(dir, id + ".interval").replace(/'/g, "''");`,
      `  const ps = "$s=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); Start-Sleep -Milliseconds 350; $e=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); [System.IO.File]::WriteAllText('" + outPath + "', $s.ToString() + ',' + $e.ToString())";`,
      `  const res = await runPowerShell(ps, { config: cfg, cwd: dir, timeoutMs: 10000 });`,
      `  if (res.exitCode !== 0 || res.timedOut) throw new Error("PS job " + id + " failed: " + JSON.stringify(res));`,
      `};`,
      `await Promise.all([job(1), job(2), job(3), job(4), job(5)]);`,
      `const events = [];`,
      `for (let id = 1; id <= 5; id += 1) {`,
      `  const [s, e] = fs.readFileSync(path.join(dir, id + ".interval"), "utf8").trim().split(",").map(Number);`,
      `  events.push({ t: s, d: 1 }, { t: e, d: -1 });`,
      `}`,
      `events.sort((a, b) => a.t - b.t || a.d - b.d);`,
      `let cur = 0, peak = 0;`,
      `for (const ev of events) { cur += ev.d; if (cur > peak) peak = cur; }`,
      `console.log(JSON.stringify({ count: events.length / 2, peak }));`,
    ].join("\n");
    const proc = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      windowsHide: true,
      env: { ...process.env, LOCAL_MCP_MAX_POWERSHELL_CONCURRENCY: "2" },
    });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += d.toString("utf8")));
    proc.stderr.on("data", (d) => (err += d.toString("utf8")));
    const code = await new Promise((resolve) => proc.once("exit", resolve));
    assert.equal(code, 0, err);
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.count, 5);
    assert.ok(parsed.peak <= 2, `Expected peak concurrency <= 2, got ${parsed.peak}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server enforces strict CORS, origin, secret-key query scoping, malformed URL, and OAuth registration limits", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-sec-srv-"));
  const port = await pickFreePort();
  const secretKey = `sec-${randomUUID()}`;
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "src", "server.js")], {
    cwd: dir,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PORT: String(port),
      HOST: LOOPBACK_HOST,
      CONNECTION_MODE: "tunnel",
      PUBLIC_MCP_URL: "https://trusted.example.com/mcp",
      SECRET_KEY: secretKey,
      LOCALMCP_RUNTIME_DIR: dir,
      LOCAL_CONTROL_ROOTS: dir,
      LOCALMCP_INSTANCE_ID: `sec-${randomUUID().slice(0, 8)}`,
      ALLOW_PUBLIC_SHARE: "1",
    },
  });
  t.after(async () => {
    try { child.kill("SIGTERM"); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(await waitForHealth(port), true, "isolated server should start");

  // 1. Malformed URL returns 400
  const badUrl = await rawHttpRequest({ port, reqPath: "//[bad" });
  assert.equal(badUrl.statusCode, 400);

  // 2. Origin: null rejected on /mcp (non-UI route)
  const nullOriginMcp = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: `/mcp?secret-key=${encodeURIComponent(secretKey)}`,
    headers: { "content-type": "application/json", origin: "null" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(nullOriginMcp.statusCode, 403);

  // 3. Unverified Bearer token cannot bypass sec-fetch-site: cross-site on /api/ui/*
  const fakeBearer = await rawHttpRequest({
    port,
    reqPath: "/api/ui/session",
    headers: { authorization: "Bearer not-a-real-token", "sec-fetch-site": "cross-site" },
  });
  assert.equal(fakeBearer.statusCode, 403);

  // 4. OPTIONS /api/ui/session rejects foreign Origin even when Authorization header is requested
  const badUiPreflight = await rawHttpRequest({
    port,
    method: "OPTIONS",
    reqPath: "/api/ui/session",
    headers: {
      origin: "https://evil.example.com",
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization",
    },
  });
  assert.equal(badUiPreflight.statusCode, 403);
  assert.equal(badUiPreflight.headers["access-control-allow-origin"], undefined);

  // 5. OPTIONS /api/peers rejects foreign Origin and /api/peers/ping omits wildcard CORS
  const badPeersPreflight = await rawHttpRequest({
    port,
    method: "OPTIONS",
    reqPath: "/api/peers",
    headers: { origin: "https://evil.example.com", "access-control-request-method": "GET" },
  });
  assert.equal(badPeersPreflight.statusCode, 403);
  const peersPing = await rawHttpRequest({
    port,
    reqPath: "/api/peers/ping",
    headers: { "x-secret-key": secretKey },
  });
  assert.equal(peersPing.statusCode, 200);
  assert.equal(peersPing.headers["access-control-allow-origin"], undefined);

  // 6. /__local_admin/state does not emit wildcard CORS
  const adminState = await rawHttpRequest({
    port,
    reqPath: "/__local_admin/state",
    headers: { "x-secret-key": secretKey },
  });
  assert.equal(adminState.statusCode, 200);
  assert.equal(adminState.headers["access-control-allow-origin"], undefined);

  // 7. ?secret-key= is rejected on /api/ui/*, /api/peers/*, and /api/ui/ws, while headers and /mcp still work
  const uiQueryKey = await rawHttpRequest({
    port,
    reqPath: `/api/ui/session?secret-key=${encodeURIComponent(secretKey)}`,
    headers: { "x-forwarded-for": "203.0.113.5" },
  });
  assert.equal(uiQueryKey.statusCode, 401);
  const peersQueryKey = await rawHttpRequest({
    port,
    reqPath: `/api/peers?secret-key=${encodeURIComponent(secretKey)}`,
    headers: { "x-forwarded-for": "203.0.113.5" },
  });
  assert.equal(peersQueryKey.statusCode, 401);
  const peersUiQueryKey = await rawHttpRequest({
    port,
    reqPath: `/api/peers/dev1/ui/session?secret-key=${encodeURIComponent(secretKey)}`,
    headers: { "x-forwarded-for": "203.0.113.5" },
  });
  assert.equal(peersUiQueryKey.statusCode, 401);
  const wsQueryKey = await rawWsUpgrade({
    port,
    reqPath: `/api/ui/ws?secret-key=${encodeURIComponent(secretKey)}`,
    headers: { "x-forwarded-for": "203.0.113.5" },
  });
  assert.equal(wsQueryKey, 401);

  const uiHeaderKey = await rawHttpRequest({
    port,
    reqPath: "/api/ui/session",
    headers: { "x-secret-key": secretKey, "x-forwarded-for": "203.0.113.5" },
  });
  assert.equal(uiHeaderKey.statusCode, 200);

  const mcpQueryKey = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: `/mcp?secret-key=${encodeURIComponent(secretKey)}`,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(mcpQueryKey.statusCode, 200);
  assert.equal(mcpQueryKey.headers["access-control-allow-origin"], "*");

  // 7b. Web MCP clients with https:// Origin connect cleanly to /mcp?secret-key=... in tunnel mode
  const webClientMcp = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: `/mcp?secret-key=${encodeURIComponent(secretKey)}`,
    headers: { "content-type": "application/json", accept: "application/json", origin: "https://claude.ai" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  });
  assert.equal(webClientMcp.statusCode, 200);

  // 7c. Tauri WebView and embedded same-origin iframe can POST /api/ui/login with valid key
  const tauriLogin = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: "/api/ui/login",
    headers: {
      "content-type": "application/json",
      origin: "http://tauri.localhost",
      "sec-fetch-site": "cross-site",
    },
    body: JSON.stringify({ key: secretKey }),
  });
  assert.equal(tauriLogin.statusCode, 200);
  const embedLogin = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: "/api/ui/login",
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${port}`,
      "sec-fetch-site": "cross-site",
    },
    body: JSON.stringify({ key: secretKey }),
  });
  assert.equal(embedLogin.statusCode, 200);

  // 7d. Firefox same-origin form POST with Origin: null + Sec-Fetch-Site: same-origin succeeds on /oauth/authorize and /api/ui/login,
  // while cross-site Origin: null remains blocked.
  const firefoxOauthPost = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: "/oauth/authorize",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "null",
      "sec-fetch-site": "same-origin",
    },
    body: "client_id=missing&redirect_uri=https://example.com/cb",
  });
  assert.notEqual(firefoxOauthPost.statusCode, 403, "same-origin Firefox form POST to /oauth/authorize must not fail origin check");
  const crossSiteNullOauthPost = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: "/oauth/authorize",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "null",
      "sec-fetch-site": "cross-site",
    },
    body: "client_id=missing&redirect_uri=https://example.com/cb",
  });
  assert.equal(crossSiteNullOauthPost.statusCode, 403);
  const firefoxUiLogin = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: "/api/ui/login",
    headers: {
      "content-type": "application/json",
      origin: "null",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ key: secretKey }),
  });
  assert.equal(firefoxUiLogin.statusCode, 200);

  // 8. Spoofed X-Forwarded-Host + Origin cannot bypass same-origin mutation check when PUBLIC_MCP_URL is configured
  const spoofedPost = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: "/api/ui/logout",
    headers: {
      origin: "https://evil.example.com",
      "x-forwarded-host": "evil.example.com",
      "x-forwarded-proto": "https",
    },
  });
  assert.equal(spoofedPost.statusCode, 403);

  // 9. Malformed percent-encoding on share and webhook routes returns 400 (not 500)
  const badShare = await rawHttpRequest({ port, reqPath: "/api/share/%E0%A4%A" });
  assert.equal(badShare.statusCode, 400);
  const badHook = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: "/api/ui/rooms/%E0%A4%A/webhooks/t1",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(badHook.statusCode, 400);

  // 10. /oauth/register rate-limits after 20 requests per minute from same IP and leaves no lock file
  let saw429 = false;
  for (let i = 0; i < 22; i += 1) {
    const r = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/oauth/register",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
      body: JSON.stringify({ client_name: `c-${i}`, redirect_uris: ["http://localhost:4111/cb"] }),
    });
    if (r.statusCode === 429) {
      saw429 = true;
      break;
    }
  }
  assert.equal(saw429, true, "Expected 429 slow_down from /oauth/register rate limit");
  assert.equal(fs.existsSync(path.join(dir, ".mcp-artifacts", "oauth-clients.json.lock")), false);
});
