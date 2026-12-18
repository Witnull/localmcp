import "./lib/desktop-bridge.js";
import React from "react";
import { createRoot } from "react-dom/client";
import { Minus, Terminal, X } from "lucide-react";
import App from "./App.jsx";
import { ICON_CLS, ICON_SIZE, ICON_STROKE, ICON_STROKE_BRAND } from "./lib/icons.js";
import "./styles.css";

const desktopApi = typeof window !== "undefined" ? window.mcpDesktop : null;
const RELEASE_URL = "https://github.com/ssesweb/local-mcp/releases/latest";

function detectIsMac() {
  if (desktopApi?.platform) return desktopApi.platform === "darwin";
  if (typeof navigator !== "undefined") {
    return /Mac|Darwin/i.test(navigator.platform || navigator.userAgent || "");
  }
  return false;
}

function defaultCliRepairCmd(isMac) {
  if (isMac) {
    return "curl -fsSL https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.sh | bash";
  }
  return "irm https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.ps1 | iex";
}

class DesktopErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    const isMac = detectIsMac();
    this.state = {
      error: null,
      report: "",
      agentPrompt: "",
      cliRepairCmd: defaultCliRepairCmd(isMac),
      releaseUrl: RELEASE_URL,
      platform: isMac ? "darwin" : "win32",
      statusTip: "",
      busy: false,
    };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    const stack = [
      error?.stack || error?.message || String(error),
      info?.componentStack ? `Component Stack:${info.componentStack}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    if (desktopApi?.invoke) {
      desktopApi
        .invoke("getDiagnosticReport", { error: stack })
        .then((res) => {
          if (!res) return;
          this.setState({
            report: res.report || stack,
            agentPrompt: res.agentPrompt || res.report || stack,
            cliRepairCmd: res.cliRepairCmd || this.state.cliRepairCmd,
            releaseUrl: res.releaseUrl || RELEASE_URL,
            platform: res.platform || this.state.platform,
          });
        })
        .catch(() => {
          this.setState({ report: stack, agentPrompt: stack });
        });
    } else {
      this.setState({ report: stack, agentPrompt: stack });
    }
  }

  async copyTextWithTip(text, okTip) {
    try {
      if (desktopApi?.invoke) {
        await desktopApi.invoke("copyText", { text });
      } else {
        await navigator.clipboard.writeText(text);
      }
      this.setState({ statusTip: okTip });
    } catch (err) {
      this.setState({ statusTip: `Copy failed: ${err?.message || err}` });
    }
  }

  async handleRepairUpdate() {
    this.setState({ busy: true, statusTip: "Checking and fetching latest fix..." });
    try {
      const res = await desktopApi?.invoke?.("repairViaUpdate");
      if (res?.upToDate) {
        this.setState({
          busy: false,
          statusTip: "Already on the latest version. Click \"Open Download Page\" or copy the terminal command below to reinstall.",
        });
      } else {
        this.setState({ statusTip: "Latest build downloaded; installing and restarting..." });
      }
    } catch (err) {
      this.setState({
        busy: false,
        statusTip: `Online repair failed: ${err?.message || err}. Open the download page or run the terminal command to reinstall.`,
      });
    }
  }

  async handleOpenRelease() {
    const url = this.state.releaseUrl || RELEASE_URL;
    try {
      if (desktopApi?.invoke) {
        await desktopApi.invoke("openExternalUrl", { url });
      } else {
        window.open(url, "_blank", "noopener");
      }
    } catch (err) {
      this.setState({ statusTip: `Failed to open download page: ${err?.message || err}` });
    }
  }

  async handleResetDefaults() {
    this.setState({ busy: true, statusTip: "Backing up current config and resetting to defaults..." });
    try {
      if (desktopApi?.invoke) {
        await desktopApi.invoke("resetSettingsToDefaults", { reload: true });
      } else {
        window.location.reload();
      }
    } catch (err) {
      this.setState({ busy: false, statusTip: `Reset failed: ${err?.message || err}` });
    }
  }

  render() {
    if (!this.state.error) {
      return this.props.children;
    }
    const isMac = this.state.platform === "darwin" || detectIsMac();
    const msg = this.state.error?.message || String(this.state.error);
    const diagText = this.state.report || this.state.error?.stack || msg;
    const agentText = this.state.agentPrompt || diagText;
    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        <header className={`win-dragbar ${isMac ? "is-mac" : ""}`}>
          <div className="flex h-full items-center gap-2.5">
            {isMac && <span className="mac-divider" aria-hidden="true" />}
            <span className="hg-accent-chip inline-flex size-5 items-center justify-center rounded-[2px]">
              <Terminal size={12} strokeWidth={ICON_STROKE_BRAND} />
            </span>
            <span className="text-[14px] font-semibold">LocalMCP</span>
            <span className="font-mono text-[13px] text-muted-foreground">// RECOVERY</span>
          </div>
          {!isMac && (
            <div className="win-controls">
              <button
                type="button"
                className="win-btn"
                aria-label="Minimize"
                onClick={() => desktopApi?.invoke?.("winMinimize")}
              >
                <Minus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              </button>
              <button
                type="button"
                className="win-btn is-close"
                aria-label="Close"
                onClick={() => desktopApi?.invoke?.("winClose")}
              >
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              </button>
            </div>
          )}
        </header>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 overflow-y-auto p-6">
          <div className="w-full max-w-2xl rounded-[3px] border border-border border-t-2 border-t-[#e0ac42] bg-card p-5 dark:border-t-[#dfb053]">
            <div className="font-mono text-[13px] text-muted-foreground">[ UI // RECOVER ]</div>
            <div className="mt-1 text-[16px] font-semibold">UI Render Error · Recovery Mode</div>
            <div className="mt-1 break-all font-mono text-[13px] text-muted-foreground select-text">
              {msg}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              {desktopApi?.invoke && (
                <button
                  type="button"
                  disabled={this.state.busy}
                  className="cursor-pointer rounded-[2px] border border-foreground/20 bg-[#dfb053] px-3.5 py-1.5 text-[13.5px] font-semibold text-[#16130d] hover:bg-[#e7be6a] disabled:opacity-60"
                  onClick={() => this.handleRepairUpdate()}
                >
                  Download & Install Latest Fix
                </button>
              )}
              <button
                type="button"
                className="cursor-pointer rounded-[2px] border border-border bg-muted/40 px-3.5 py-1.5 text-[13.5px] font-medium text-foreground hover:bg-muted/70"
                onClick={() =>
                  this.copyTextWithTip(
                    agentText,
                    "Copied! Send this to your AI assistant to diagnose and fix."
                  )
                }
              >
                Copy Diagnostics for AI Assistant
              </button>
              <button
                type="button"
                className="cursor-pointer rounded-[2px] border border-border bg-muted/40 px-3.5 py-1.5 text-[13.5px] font-medium text-foreground hover:bg-muted/70"
                onClick={() => this.handleOpenRelease()}
              >
                Open Download Page
              </button>
              <button
                type="button"
                disabled={this.state.busy}
                className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3.5 py-1.5 text-[13.5px] font-medium text-muted-foreground hover:text-foreground"
                onClick={() => window.location.reload()}
              >
                Reload UI
              </button>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3 py-1 text-[13px] font-medium text-foreground/90 hover:bg-muted/50"
                onClick={() =>
                  this.copyTextWithTip(
                    this.state.cliRepairCmd,
                    "Terminal command copied; paste and run to reinstall (keeps your config)."
                  )
                }
              >
                Copy Terminal Command
              </button>
              <button
                type="button"
                disabled={this.state.busy}
                className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3 py-1 text-[13px] font-medium text-muted-foreground hover:text-foreground"
                onClick={() => this.handleResetDefaults()}
              >
                Reset to Default Config
              </button>
              {desktopApi?.invoke && (
                <button
                  type="button"
                  className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3 py-1 text-[13px] font-medium text-muted-foreground hover:text-foreground"
                  onClick={() => desktopApi.invoke("openDataDir")}
                >
                  Open Config Folder
                </button>
              )}
            </div>

            {this.state.statusTip && (
              <div className="mt-2.5 text-[13px] text-[#b8821e] dark:text-[#dfb053]">
                {this.state.statusTip}
              </div>
            )}

            <details className="mt-3">
              <summary className="cursor-pointer text-[13px] text-muted-foreground select-none hover:text-foreground">
                查看终端一键重装命令
              </summary>
              <div className="mt-2 rounded-[2px] border border-border bg-background px-2.5 py-2 font-mono text-[12px] break-all text-muted-foreground select-all">
                {this.state.cliRepairCmd}
              </div>
            </details>

            <textarea
              readOnly
              value={diagText}
              className="mt-2.5 h-40 w-full resize-y rounded-[2px] border border-border bg-background p-2.5 font-mono text-[12.5px] text-muted-foreground"
            />
          </div>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <DesktopErrorBoundary>
      <App />
    </DesktopErrorBoundary>
  </React.StrictMode>
);
