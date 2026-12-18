// Shim window.mcpDesktop when running inside Tauri WebView2 or a local browser
// (Electron still uses desktop/preload.cjs directly.)
(function initDesktopBridge() {
  if (typeof window === "undefined" || window.mcpDesktop) return;

  const tauriInvoke = window.__TAURI_INTERNALS__?.invoke?.bind(window.__TAURI_INTERNALS__) || null;
  let bridgeInfoPromise = null;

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
        bridgeInfoPromise = tauriInvoke("get_bridge_info");
      }
      const info = await bridgeInfoPromise;
      if (info?.port && info?.token) {
        const resolved = { baseUrl: `http://127.0.0.1:${info.port}`, token: info.token };
        window.__LOCALMCP_BRIDGE__ = resolved;
        return resolved;
      }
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

  window.mcpDesktop = {
    platform: "win32",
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
