// Shim window.mcpDesktop when running inside Tauri WebView2 or a local browser
// (Electron still uses desktop/preload.cjs directly.)
(function initDesktopBridge() {
  if (typeof window === "undefined" || window.mcpDesktop) return;

  const tauriInvoke = window.__TAURI_INTERNALS__?.invoke?.bind(window.__TAURI_INTERNALS__) || null;
  let bridgeInfoPromise = null;

  const BOOT_TIPS = [
    "Tip: First launch unpacks Node & cloudflared once — subsequent launches start in ~2 seconds.",
    "Tip: Closing the window minimizes LocalMCP to your system tray so your tunnel stays online.",
    "Tip: Run with --uninstall (or --uninstall --purge) anytime for a clean removal.",
  ];

  function createBootOverlay() {
    if (!tauriInvoke || typeof document === "undefined") return null;
    let el = document.getElementById("localmcp-boot-overlay");
    if (el) return el;

    el = document.createElement("div");
    el.id = "localmcp-boot-overlay";
    el.style.cssText = [
      "position:fixed", "inset:0", "z-index:2147483647",
      "display:flex", "flex-direction:column", "align-items:center", "justify-content:center",
      "background:#0b0f17", "color:#e5e7eb", "font-family:system-ui,-apple-system,Segoe UI,sans-serif",
      "padding:24px", "text-align:center", "transition:opacity 200ms ease",
    ].join(";");

    const card = document.createElement("div");
    card.style.cssText = "width:min(420px,90vw);display:flex;flex-direction:column;gap:14px;align-items:center;";

    const title = document.createElement("div");
    title.textContent = "LocalMCP";
    title.style.cssText = "font-size:20px;font-weight:600;letter-spacing:0.01em;color:#f8fafc;";

    const msg = document.createElement("div");
    msg.id = "localmcp-boot-msg";
    msg.textContent = "Starting LocalMCP...";
    msg.style.cssText = "font-size:13px;color:#94a3b8;min-height:20px;";

    const barWrap = document.createElement("div");
    barWrap.style.cssText = "width:100%;height:6px;background:#1e293b;border-radius:999px;overflow:hidden;";
    const barFill = document.createElement("div");
    barFill.id = "localmcp-boot-bar";
    barFill.style.cssText = "width:8%;height:100%;background:#3b82f6;border-radius:999px;transition:width 180ms ease;";
    barWrap.appendChild(barFill);

    const pct = document.createElement("div");
    pct.id = "localmcp-boot-pct";
    pct.textContent = "5%";
    pct.style.cssText = "font-size:11px;color:#64748b;font-variant-numeric:tabular-nums;";

    const tip = document.createElement("div");
    tip.id = "localmcp-boot-tip";
    tip.textContent = BOOT_TIPS[0];
    tip.style.cssText = "font-size:12px;color:#64748b;margin-top:8px;line-height:1.45;max-width:380px;";

    const errBox = document.createElement("pre");
    errBox.id = "localmcp-boot-err";
    errBox.style.cssText = "display:none;width:100%;margin-top:8px;padding:10px;border-radius:8px;background:#2a1215;color:#fca5a5;font-size:11px;text-align:left;white-space:pre-wrap;word-break:break-word;max-height:160px;overflow:auto;";

    card.append(title, msg, barWrap, pct, tip, errBox);
    el.appendChild(card);

    const attach = () => {
      if (document.body && !document.getElementById("localmcp-boot-overlay")) {
        document.body.appendChild(el);
      }
    };
    if (document.body) attach();
    else window.addEventListener("DOMContentLoaded", attach, { once: true });

    let tipIdx = 0;
    const tipTimer = setInterval(() => {
      if (!document.getElementById("localmcp-boot-overlay")) {
        clearInterval(tipTimer);
        return;
      }
      tipIdx = (tipIdx + 1) % BOOT_TIPS.length;
      const tipEl = document.getElementById("localmcp-boot-tip");
      if (tipEl) tipEl.textContent = BOOT_TIPS[tipIdx];
    }, 3500);

    return el;
  }

  function updateBootOverlay({ message, percent, error }) {
    createBootOverlay();
    const msgEl = document.getElementById("localmcp-boot-msg");
    const barEl = document.getElementById("localmcp-boot-bar");
    const pctEl = document.getElementById("localmcp-boot-pct");
    const errEl = document.getElementById("localmcp-boot-err");
    if (msgEl && message) msgEl.textContent = message;
    if (barEl && typeof percent === "number") barEl.style.width = `${Math.max(5, Math.min(100, percent))}%`;
    if (pctEl && typeof percent === "number") pctEl.textContent = `${Math.max(0, Math.min(100, percent))}%`;
    if (errEl && error) {
      errEl.style.display = "block";
      errEl.textContent = String(error);
      if (barEl) barEl.style.background = "#ef4444";
    }
  }

  function removeBootOverlay() {
    const el = document.getElementById("localmcp-boot-overlay");
    if (!el) return;
    el.style.opacity = "0";
    setTimeout(() => el.remove(), 220);
  }

  async function waitForTauriBridge() {
    createBootOverlay();
    const deadline = Date.now() + 120_000;
    let consecutiveIpcErrors = 0;
    while (Date.now() < deadline) {
      let status = null;
      try {
        status = await tauriInvoke("get_boot_status");
        consecutiveIpcErrors = 0;
      } catch (err) {
        consecutiveIpcErrors += 1;
        if (consecutiveIpcErrors >= 10) {
          updateBootOverlay({ message: "Waiting for LocalMCP shell...", percent: 10, error: err?.message || String(err) });
          throw err;
        }
      }
      if (status) {
        updateBootOverlay(status);
        if (status.stage === "error") {
          throw new Error(status.error || status.message || "LocalMCP failed to start");
        }
        if (status.stage === "ready" && status.bridge?.port && status.bridge?.token) {
          const resolved = { baseUrl: `http://127.0.0.1:${status.bridge.port}`, token: status.bridge.token };
          window.__LOCALMCP_BRIDGE__ = resolved;
          removeBootOverlay();
          return resolved;
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    const err = new Error("Timed out waiting for LocalMCP bridge to start");
    updateBootOverlay({ message: "Startup timed out", percent: 100, error: err.message });
    throw err;
  }

  async function resolveBridge() {
    if (window.__LOCALMCP_BRIDGE__?.baseUrl && window.__LOCALMCP_BRIDGE__?.token) {
      return window.__LOCALMCP_BRIDGE__;
    }
    const qs = new URLSearchParams(window.location.search);
    const qPort = qs.get("bridgePort");
    const qToken = qs.get("bridgeToken");
    if (qPort && qToken) {
      return { baseUrl: `http://127.0.0.1:${qPort}`, token: qToken };
    }
    if (tauriInvoke) {
      if (!bridgeInfoPromise) {
        bridgeInfoPromise = waitForTauriBridge().catch((err) => {
          bridgeInfoPromise = null;
          throw err;
        });
      }
      return await bridgeInfoPromise;
    }
    throw new Error("LocalMCP bridge not available");
  }

  const listeners = new Map();
  let sseStarted = false;

  function addListener(eventName, cb) {
    if (!listeners.has(eventName)) listeners.set(eventName, new Set());
    listeners.get(eventName).add(cb);
    void ensureSse();
    return () => listeners.get(eventName)?.delete(cb);
  }

  function dispatch(eventName, data) {
    const set = listeners.get(eventName);
    if (!set) return;
    for (const cb of set) {
      try { cb(data); } catch {}
    }
  }

  async function ensureSse() {
    if (sseStarted) return;
    sseStarted = true;
    try {
      const { baseUrl, token } = await resolveBridge();
      const es = new EventSource(`${baseUrl}/api/events?token=${encodeURIComponent(token)}`);
      for (const ev of ["state", "audit-event", "log-line", "usage", "toast", "window-activity", "peer-event", "protocol-uri", "question-event"]) {
        es.addEventListener(ev, (msg) => {
          try { dispatch(ev, JSON.parse(msg.data)); } catch {}
        });
      }
    } catch {
      sseStarted = false;
    }
  }

  async function invoke(action, payload = {}) {
    if (tauriInvoke) {
      if (action === "winMinimize") return tauriInvoke("win_minimize");
      if (action === "winToggleMaximize") return tauriInvoke("win_toggle_maximize");
      if (action === "winClose") return tauriInvoke("win_close");
    }
    const { baseUrl, token } = await resolveBridge();
    const res = await fetch(`${baseUrl}/api/invoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-LocalMCP-Token": token,
      },
      body: JSON.stringify({ action, payload }),
    });
    const json = await res.json();
    if (!json.ok) {
      throw new Error(json.error || `Action ${action} failed`);
    }
    return json.result;
  }

  const detectedPlatform =
    typeof navigator !== "undefined" && /Mac|Darwin/i.test(navigator.platform || navigator.userAgent || "")
      ? "darwin"
      : typeof navigator !== "undefined" && /Linux/i.test(navigator.platform || navigator.userAgent || "")
      ? "linux"
      : "win32";

  window.mcpDesktop = {
    platform: detectedPlatform,
    arch: "x64",
    invoke,
    cancelUpdateDownload: () => Promise.resolve({ ok: true }),
    getTailscaleFunnelStatus: () => Promise.resolve({ installed: false, enabled: false }),
    installTailscaleFunnel: () => Promise.resolve({ ok: false }),
    removeTailscaleFunnel: () => Promise.resolve({ ok: false }),
    recheckTailscaleFunnel: () => Promise.resolve({ installed: false }),
    cancelTailscaleFunnelSetup: () => Promise.resolve({ ok: true }),
    onState: (cb) => addListener("state", cb),
    onAuditEvent: (cb) => addListener("audit-event", cb),
    onLogLine: (cb) => addListener("log-line", cb),
    onUsage: (cb) => addListener("usage", cb),
    onWindowActivity: (cb) => addListener("window-activity", cb),
    onToast: (cb) => addListener("toast", cb),
    onPeerEvent: (cb) => addListener("peer-event", cb),
    onProtocolUri: (cb) => addListener("protocol-uri", cb),
    onQuestionEvent: (cb) => addListener("question-event", cb),
  };
})();
