function summarizeAuditArgs(toolName, args) {
  if (!args || typeof args !== "object") return {};
  const redact = (s) =>
    String(s || "")
      .replace(/(secret-key=|x-secret-key[=: ]+|token\s*[=:]\s*["']?|password\s*[=:]\s*["']?)[^\s&"']+/gi, "$1[REDACTED]")
      .replace(/\s+/g, " ")
      .trim();
  const clip = (s, max = 160) => {
    const clean = redact(s);
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  const out = {};
  if (typeof args.cwd === "string" && args.cwd.trim()) out.cwd = clip(args.cwd, 120);
  if (typeof args.path === "string" && args.path.trim()) out.path = clip(args.path, 140);
  else if (typeof args.filePath === "string" && args.filePath.trim()) out.path = clip(args.filePath, 140);
  else if (typeof args.target === "string" && args.target.trim()) out.path = clip(args.target, 140);
  if (Array.isArray(args.command) && args.command.length) out.command = args.command.slice(0, 8).map((c) => clip(c, 40));
  const detailParts = [];
  if (typeof args.script === "string" && args.script.trim()) {
    const rawLen = args.script.length;
    const firstLines = args.script.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).slice(0, 2).join(" ; ");
    if (firstLines) {
      const snippet = clip(firstLines, 120);
      out.command = `${snippet} [len=${rawLen}]`;
      detailParts.push(snippet);
    }
  } else if (typeof args.command === "string" && args.command.trim()) {
    detailParts.push(clip(args.command, 160));
  }
  if (typeof args.pattern === "string" && args.pattern.trim()) detailParts.push("pattern=" + clip(args.pattern, 60));
  if (typeof args.query === "string" && args.query.trim()) detailParts.push("query=" + clip(args.query, 80));
  if (toolName === "skill_lookup" && typeof args.name === "string" && args.name.trim()) detailParts.push("name=" + clip(args.name, 80));
  if (typeof args.content === "string" && args.content.trim() && toolName === "search_files") detailParts.push("content=" + clip(args.content, 60));
  if (Array.isArray(args.queries) && args.queries.length) {
    const qPreview = args.queries.slice(0, 3).map((q) => `${q?.type || "?"}:${clip(q?.pattern || "", 32)}`).join(", ");
    detailParts.push(`queries(${args.queries.length})=[${qPreview}]`);
  }
  if (Array.isArray(args.edits) && args.edits.length) {
    const ePreview = args.edits.slice(0, 3).map((e) => clip(e?.path || "", 40)).join(", ");
    detailParts.push(`edits(${args.edits.length})=[${ePreview}]${args.dryRun ? " dryRun" : ""}`);
  }
  if (Array.isArray(args.commands) && args.commands.length) {
    const cPreview = args.commands.slice(0, 2).map((c) => clip(typeof c === "string" ? c : c?.name || c?.command || "", 45)).join(" ; ");
    detailParts.push(`checks(${args.commands.length})=[${cPreview}]`);
  }
  if (Array.isArray(args.paths) && args.paths.length) {
    const pPreview = args.paths.slice(0, 3).map((p) => clip(p, 36)).join(", ");
    detailParts.push(`paths(${args.paths.length})=[${pPreview}]`);
  }
  if (Array.isArray(args.slices) && args.slices.length) {
    const sPreview = args.slices.slice(0, 3).map((s) => clip(typeof s === "string" ? s : s?.path || "", 36)).join(", ");
    detailParts.push(`slices(${args.slices.length})=[${sPreview}]`);
  }
  if (Array.isArray(args.symbols) && args.symbols.length) {
    const symPreview = args.symbols.slice(0, 3).map((s) => clip(typeof s === "string" ? s : s?.path || "", 36)).join(", ");
    detailParts.push(`symbols(${args.symbols.length})=[${symPreview}]`);
  }
  if (typeof args.action === "string" && args.action.trim()) detailParts.push("action=" + clip(args.action, 40));
  if (typeof args.app === "string" && args.app.trim()) detailParts.push("app=" + clip(args.app, 50));
  if (typeof args.url === "string" && args.url.trim()) detailParts.push("url=" + clip(args.url, 100));
  if (args.x !== undefined && args.y !== undefined) detailParts.push(`(${args.x},${args.y})`);
  if (Array.isArray(args.keys) && args.keys.length) detailParts.push("keys=" + args.keys.join("+"));
  if (detailParts.length) out.detail = detailParts.join(" · ");
  return out;
}

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { errorResult } from "../core/protocol.js";
import { buildServerInstructions } from "../core/context-discovery.js";
import {
  attachUpdateNoticeToToolResult,
  consumeMcpResultNotice,
} from "../core/updater-client.js";
import { createDesktopCuaTools } from "./desktop-cua.js";
import { createDevFastTools } from "./dev-fast.js";
import { createFilesystemTools } from "./filesystem.js";
import { createPortProxyTools } from "./port-proxy.js";
import { createSystemTools } from "./system.js";

const WIN_ONLY_TOOLS = new Set(["run_powershell"]);

function stripControlPinFromSchema(schema) {
  if (!schema || typeof schema !== "object" || !schema.properties?.control_pin) {
    return schema;
  }
  const { control_pin: _pin, ...restProps } = schema.properties;
  return { ...schema, properties: restProps };
}

export function createToolRegistry({
  config,
  auth,
  audit,
  agentHub = null,
  getAgentHub = null,
  getLoadedAgentHub = null,
  ensureRoomService = null,
  portProxy,
  onToolsChanged,
  peerGateway = null,
}) {
  const resolveLoadedHub = () =>
    typeof getLoadedAgentHub === "function" ? getLoadedAgentHub() : agentHub;
  let getToolMetaImpl = () => ({ toolCount: 0, toolsHash: "" });
  const systemTools = createSystemTools({
    config,
    auth,
    audit,
    agentHub,
    getToolMeta: (authContext) => getToolMetaImpl(authContext),
    onToolsChanged,
    peerGateway,
  });
  const devFastTools = createDevFastTools({ config, auth });
  const fsTools = createFilesystemTools({ config, auth });
  const cuaTools = createDesktopCuaTools({ config, auth });
  const proxyTools = createPortProxyTools({ config, auth, portProxy });

  const byName = new Map();
  for (const tool of [...systemTools, ...devFastTools, ...fsTools, ...cuaTools, ...proxyTools]) {
    byName.set(tool.name, tool);
  }

  // Deterministic ordering keeps LLM prompt caches stable across stateless requests.
  // Curated 17-tool Windows dev & UI toolset (batched agy-fast core + skill_lookup + git_status_diff).
  const orderedNames = [
    "computer_status",
    "skill_lookup",
    "list_directory",
    "batch_search",
    "read_slices",
    "quick_outline",
    "apply_edits",
    "write_file",
    "transfer_file",
    "run_checks",
    "git_status_diff",
    "run_powershell",
    "expose_port",
    "take_screenshot",
    "open_target",
    "desktop_inspect",
    "desktop_act",
  ];

  const orderedTools = orderedNames.map((name) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`Missing required tool registration: ${name}`);
    return tool;
  });

  const descriptors = orderedTools.map(({ handler: _handler, ...descriptor }) => descriptor);
  const descriptorCache = new Map();
  if (peerGateway?.onChange) {
    peerGateway.onChange(() => {
      descriptorCache.clear();
      onToolsChanged?.();
    });
  }

  function isToolVisibleOnPlatform(name, platform) {
    if (platform !== "win32" && WIN_ONLY_TOOLS.has(name)) return false;
    return true;
  }

  function descriptorsFor(authContext) {
    const platform = config.state.platform;
    const allowAgents = config.state.allowAgents !== false;
    const isOAuth = Boolean(authContext?.kind === "oauth" && config.getCapabilities().oauth);
    const showPin = Boolean(
      authContext?.kind !== "secret-key" &&
        authContext?.kind !== "secret" &&
        (config.state.controlPin || config.state.requireOAuthApprovalPin)
    );
    const peerVersion = peerGateway ? peerGateway.getSchemaVersion() : "0";

    const cacheKey = `${platform}|${allowAgents ? 1 : 0}|${isOAuth ? 1 : 0}|${showPin ? 1 : 0}|${peerVersion}`;
    const hit = descriptorCache.get(cacheKey);
    if (hit) return hit;

    const filtered = descriptors
      .filter((d) => isToolVisibleOnPlatform(d.name, platform, allowAgents))
      .map((descriptor) => {
        const inputSchema = showPin ? descriptor.inputSchema : stripControlPinFromSchema(descriptor.inputSchema);
        if (isOAuth) {
          return inputSchema === descriptor.inputSchema ? descriptor : { ...descriptor, inputSchema };
        }
        // Non-OAuth sessions omit ChatGPT-only _meta, title, and false boolean annotation hints to keep tool schemas lean.
        const { _meta: _omitMeta, title: _omitTitle, annotations: rawAnn, ...lean } = descriptor;
        const compactAnn = {};
        if (rawAnn?.readOnlyHint) compactAnn.readOnlyHint = true;
        if (rawAnn?.destructiveHint) compactAnn.destructiveHint = true;
        return {
          ...lean,
          ...(Object.keys(compactAnn).length > 0 ? { annotations: compactAnn } : {}),
          inputSchema,
        };
      });

    const finalTools = peerGateway ? peerGateway.getInjectedDescriptors(filtered) : filtered;
    if (descriptorCache.size >= 32) {
      descriptorCache.clear();
    }
    descriptorCache.set(cacheKey, finalTools);
    return finalTools;
  }

  let instructionsCache = { key: "", at: 0, text: "" };

  function getInstructions() {
    const now = Date.now();
    let guideMtime = 0;
    try {
      if (config.state.guideFilePath) guideMtime = statSync(config.state.guideFilePath).mtimeMs || 0;
    } catch {}
    const peerVersion = peerGateway ? peerGateway.getSchemaVersion() : "0";
    const loadedHub = resolveLoadedHub();
    const roomCount = loadedHub?.roomService?.listRooms?.().length || 0;
    const key = `${config.state.configGeneration || 0}|${guideMtime}|${config.state.platform}|${config.state.defaultShell || "auto"}|${config.state.serverName}|${config.state.uiLanguage}|${config.state.primarySkillDir}|${(config.state.disabledSkills || []).join(",")}|${(config.state.pinnedSkills || []).join(",")}|${config.state.allowedRoots.join(";")}|${peerVersion}|r${roomCount}`;
    if (instructionsCache.key === key && now - instructionsCache.at < 5000) {
      return instructionsCache.text;
    }
    const text = buildServerInstructions({ config, peerGateway, roomService: loadedHub?.roomService || null });
    instructionsCache = { key, at: now, text };
    return text;
  }

  function computeToolsHash(authContext) {
    const list = descriptorsFor(authContext);
    return createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16);
  }

  getToolMetaImpl = (authContext) => {
    const list = descriptorsFor(authContext);
    return {
      toolCount: list.length,
      toolsHash: createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16),
    };
  };

  let mcpSdkPromise = null;
  function loadMcpSdk() {
    if (!mcpSdkPromise) {
      mcpSdkPromise = Promise.all([
        import("@modelcontextprotocol/sdk/server/index.js"),
        import("@modelcontextprotocol/sdk/types.js"),
      ]).then(([serverMod, typesMod]) => ({
        Server: serverMod.Server,
        CallToolRequestSchema: typesMod.CallToolRequestSchema,
        ListToolsRequestSchema: typesMod.ListToolsRequestSchema,
      }));
    }
    return mcpSdkPromise;
  }

  async function createStatelessMcpServer(authContext, { includeInstructions = true } = {}) {
    const { Server, CallToolRequestSchema, ListToolsRequestSchema } = await loadMcpSdk();
    const server = new Server(
      { name: config.state.serverName, version: config.state.version },
      {
        capabilities: { tools: { listChanged: true } },
        ...(includeInstructions ? { instructions: getInstructions() } : {}),
      }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: descriptorsFor(authContext) }));
    server.setRequestHandler(CallToolRequestSchema, (request) => callTool(request, authContext));

    return server;
  }

  let ajvPromise = null;
  const validators = new Map();
  async function getToolValidator(tool) {
    const cached = validators.get(tool.name);
    if (cached) return cached;
    if (!ajvPromise) {
      ajvPromise = import("ajv").then(({ default: Ajv }) => new Ajv({ strict: false }));
    }
    const ajv = await ajvPromise;
    const compiled = ajv.compile(tool.inputSchema);
    validators.set(tool.name, compiled);
    return compiled;
  }

  function formatAjvValidationError(toolName, errors) {
    if (!Array.isArray(errors) || errors.length === 0) {
      return `Invalid arguments for ${toolName}.`;
    }
    const parts = errors.map((e) => {
      const loc = e.instancePath ? `args${e.instancePath.replace(/\//g, ".")}` : "args";
      if (e.keyword === "additionalProperties" && e.params?.additionalProperty) {
        return `${loc} has unknown property '${e.params.additionalProperty}'`;
      }
      if (e.keyword === "required" && e.params?.missingProperty) {
        return `${loc} missing required property '${e.params.missingProperty}'`;
      }
      return `${loc} ${e.message || "is invalid"}`.trim();
    });
    return `Invalid arguments for ${toolName}: ${parts.join("; ")}`;
  }

  async function callTool(request, authContext) {
    const toolName = String(request.params?.name || "");
    const args = request.params?.arguments === undefined ? {} : request.params.arguments;
    const tool = byName.get(toolName);
    if (!tool) {
      return errorResult(new Error(`Unknown tool: ${toolName}`));
    }

    const started = Date.now();
    const callerId = authContext?.caller?.id ? String(authContext.caller.id) : undefined;

    const peersActive = Boolean(peerGateway?.hasPeers?.());
    const isListDevicesCall =
      Boolean(peerGateway) &&
      toolName === "localmcp_info" &&
      args &&
      typeof args === "object" &&
      typeof args.device === "string" &&
      args.device.trim().toLowerCase() === "list";
    const hasAtPrefixDispatch =
      Boolean(peerGateway) &&
      (toolName === "agent_dispatch" || toolName === "agent_notify") &&
      args &&
      typeof args === "object" &&
      String((toolName === "agent_dispatch" ? args.target : args.to_agent) || "").startsWith("@");

    let argsToValidate = args;
    if (peerGateway && (peersActive || isListDevicesCall || hasAtPrefixDispatch)) {
      const route = peerGateway.resolveCallRoute(toolName, args);
      if (route.mode === "error") {
        await audit?.record?.({
          tool: toolName,
          ok: false,
          authKind: authContext?.kind || "anonymous",
          durationMs: Date.now() - started,
          ...(callerId ? { caller: callerId } : {}),
        });
        return route.errorResult;
      }
      if (route.mode === "devices_list") {
        auth.requireReadAuth(authContext);
        return peerGateway.callTool(toolName, args, authContext, null);
      }
      argsToValidate = route.cleanArgs;
    }

    const validate = await getToolValidator(tool);
    if (!validate(argsToValidate)) {
      const msg = formatAjvValidationError(toolName, validate.errors);
      await audit?.record?.({
        tool: toolName,
        ok: false,
        authKind: authContext?.kind || "anonymous",
        durationMs: Date.now() - started,
        ...(callerId ? { caller: callerId } : {}),
        error: String(msg || "").slice(0, 160),
      });
      return errorResult(new Error(msg));
    }

    if (peerGateway && (peersActive || hasAtPrefixDispatch)) {
      const route = peerGateway.resolveCallRoute(toolName, args);
      if (route.mode === "remote") {
        return peerGateway.callTool(toolName, args, authContext, null);
      }
    }

    try {
      const rawResult = await tool.handler(argsToValidate, { authContext });
      let result = rawResult;
      if (rawResult && !rawResult.isError) {
        let workbenchUrl = "";
        try {
          if (config?.state?.publicMcpUrl) {
            workbenchUrl = new URL("/remote/chat", config.state.publicMcpUrl).toString();
          }
        } catch {}
        const updateNotice = consumeMcpResultNotice({ config, agentHub: resolveLoadedHub(), workbenchUrl });
        if (updateNotice) {
          result = attachUpdateNoticeToToolResult(rawResult, updateNotice, toolName);
        }
      }
      const auditExtra = summarizeAuditArgs(toolName, argsToValidate);
      const resultError = result?.isError
        ? String(result?.content?.find((c) => c?.type === "text")?.text || "Tool returned error").slice(0, 160)
        : "";
      await audit.record({
        tool: toolName,
        ok: !result?.isError,
        authKind: authContext.kind,
        durationMs: Date.now() - started,
        ...(callerId ? { caller: callerId } : {}),
        ...auditExtra,
        ...(resultError ? { error: resultError } : {}),
      });
      return result;
    } catch (error) {
      const auditExtra = summarizeAuditArgs(toolName, argsToValidate);
      await audit.record({
        tool: toolName,
        ok: false,
        authKind: authContext.kind,
        durationMs: Date.now() - started,
        ...(callerId ? { caller: callerId } : {}),
        ...auditExtra,
        error: String(error instanceof Error ? error.message : error).slice(0, 160),
      });
      return errorResult(error);
    }
  }

  return {
    tools: orderedTools,
    callTool,
    descriptors,
    descriptorsFor,
    computeToolsHash,
    getInstructions,
    createStatelessMcpServer,
  };
}
