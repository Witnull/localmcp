import "./lib/desktop-bridge.js";
import React from "react";
import { createRoot } from "react-dom/client";
import { Minus, Terminal, X } from "lucide-react";
import App from "./App.jsx";
import { ICON_CLS, ICON_SIZE, ICON_STROKE, ICON_STROKE_BRAND } from "./lib/icons.js";
import "./styles.css";

const desktopApi = typeof window !== "undefined" ? window.mcpDesktop : null;

function detectIsMac() {
  if (desktopApi?.platform) return desktopApi.platform === "darwin";
  if (typeof navigator !== "undefined") {
    return /Mac|Darwin/i.test(navigator.platform || navigator.userAgent || "");
  }
  return false;
}

class DesktopErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      error: null,
      componentStack: "",
      statusTip: "",
      busy: false,
    };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(_error, info) {
    if (info?.componentStack) {
      this.setState({ componentStack: String(info.componentStack).trim() });
    }
  }

  buildErrorDetails() {
    const err = this.state.error;
    const parts = [];
    if (err?.stack) parts.push(String(err.stack));
    else if (err?.message) parts.push(String(err.message));
    else if (err) parts.push(String(err));
    if (this.state.componentStack) {
      parts.push(`Component Stack:\n${this.state.componentStack}`);
    }
    return parts.join("\n\n");
  }

  async copyError() {
    const text = this.buildErrorDetails();
    try {
      if (desktopApi?.invoke) {
        await desktopApi.invoke("copyText", { text });
      } else {
        await navigator.clipboard.writeText(text);
      }
      this.setState({ statusTip: "Error details copied to clipboard." });
    } catch (err) {
      this.setState({ statusTip: `Copy failed: ${err?.message || err}` });
    }
  }

  async handleResetDefaults() {
    this.setState({ busy: true, statusTip: "Resetting settings to defaults..." });
    try {
      if (desktopApi?.invoke) {
        await desktopApi.invoke("resetSettingsToDefaults", { reload: true });
      }
      window.location.reload();
    } catch (err) {
      this.setState({ busy: false, statusTip: `Reset failed: ${err?.message || err}` });
    }
  }

  render() {
    if (!this.state.error) {
      return this.props.children;
    }
    const isMac = detectIsMac();
    const msg = this.state.error?.message || String(this.state.error);
    const details = this.buildErrorDetails();

    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        <header data-tauri-drag-region className={`win-dragbar ${isMac ? "is-mac" : ""}`}>
          <div data-tauri-drag-region className="flex h-full items-center gap-2.5">
            {isMac && <span className="mac-divider" aria-hidden="true" />}
            <span className="hg-accent-chip inline-flex size-5 items-center justify-center rounded-[2px]">
              <Terminal size={12} strokeWidth={ICON_STROKE_BRAND} />
            </span>
            <span className="text-[14px] font-semibold">LocalMCP</span>
            <span className="font-mono text-[13px] text-muted-foreground">// ERROR</span>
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
        <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto p-6">
          <div className="w-full max-w-2xl rounded-[3px] border border-border border-t-2 border-t-[#ef4444] bg-card p-5">
            <div className="font-mono text-[12px] text-[#f87171]">[ UI // RENDER ERROR ]</div>
            <div className="mt-1 text-[16px] font-semibold break-words select-text">{msg}</div>

            <pre className="mt-3 max-h-72 overflow-auto rounded-[2px] border border-border bg-muted/40 p-3 font-mono text-[12px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-words select-text">
              {details}
            </pre>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="cursor-pointer rounded-[2px] border border-foreground/20 bg-[#dfb053] px-3.5 py-1.5 text-[13.5px] font-semibold text-[#16130d] hover:bg-[#e7be6a]"
                onClick={() => this.copyError()}
              >
                Copy Error
              </button>
              <button
                type="button"
                disabled={this.state.busy}
                className="cursor-pointer rounded-[2px] border border-border bg-muted/40 px-3.5 py-1.5 text-[13.5px] font-medium text-foreground hover:bg-muted/70 disabled:opacity-60"
                onClick={() => window.location.reload()}
              >
                Reload UI
              </button>
              <button
                type="button"
                disabled={this.state.busy}
                className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3.5 py-1.5 text-[13.5px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-60"
                onClick={() => this.handleResetDefaults()}
              >
                Reset Settings &amp; Reload
              </button>
            </div>

            {this.state.statusTip && (
              <div className="mt-2.5 text-[12.5px] text-muted-foreground">{this.state.statusTip}</div>
            )}
          </div>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById("root")).render(
  <DesktopErrorBoundary>
    <App />
  </DesktopErrorBoundary>
);
