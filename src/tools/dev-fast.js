import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { childEnvironment } from "../core/config.js";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";
import {
  runApplyEdits,
  runBatchSearch,
  runChecks,
  runQuickOutline,
  runReadSlices,
} from "./agy-fast-core.js";

const execFileAsync = promisify(execFile);

const inFlightReads = new Map();
const fileEditLocks = new Map();
const readCache = new Map();
const READ_CACHE_TTL_MS = 2000;
const READ_CACHE_MAX_ENTRIES = 64;
const READ_CACHE_MAX_CHARS = 2_000_000;
let readCacheChars = 0;
let readCacheGen = 0;

function pruneReadCache(now = Date.now()) {
  for (const [k, v] of readCache) {
    if (now - v.ts >= READ_CACHE_TTL_MS) {
      readCache.delete(k);
      readCacheChars = Math.max(0, readCacheChars - v.size);
    }
  }
  while (readCache.size > READ_CACHE_MAX_ENTRIES || readCacheChars > READ_CACHE_MAX_CHARS) {
    const oldestKey = readCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = readCache.get(oldestKey);
    readCache.delete(oldestKey);
    readCacheChars = Math.max(0, readCacheChars - (oldest?.size || 0));
  }
}

export function invalidateReadCache() {
  readCacheGen += 1;
  readCache.clear();
  readCacheChars = 0;
  inFlightReads.clear();
}

function dedupeInFlight(key, fn) {
  const now = Date.now();
  const cached = readCache.get(key);
  if (cached && now - cached.ts < READ_CACHE_TTL_MS) {
    return Promise.resolve(cached.value);
  }
  const existing = inFlightReads.get(key);
  if (existing) return existing;
  const startGen = readCacheGen;
  const promise = Promise.resolve()
    .then(fn)
    .then((value) => {
      if (readCacheGen === startGen && value && !value.isError) {
        const size = String(value.text || "").length;
        if (size <= READ_CACHE_MAX_CHARS / 2) {
          readCache.set(key, { ts: Date.now(), size, value });
          readCacheChars += size;
          pruneReadCache();
        }
      }
      return value;
    })
    .finally(() => {
      if (inFlightReads.get(key) === promise) {
        inFlightReads.delete(key);
      }
    });
  inFlightReads.set(key, promise);
  return promise;
}

async function withFileLocks(filePaths, fn) {
  const uniqueSorted = [...new Set(filePaths.map((p) => path.resolve(p).toLowerCase()))].sort();
  if (uniqueSorted.length === 0) return fn();
  const releases = [];
  for (const key of uniqueSorted) {
    const prev = fileEditLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    fileEditLocks.set(key, chained);
    await prev;
    releases.push(() => {
      release();
      if (fileEditLocks.get(key) === chained) {
        fileEditLocks.delete(key);
      }
    });
  }
  try {
    return await fn();
  } finally {
    for (let i = releases.length - 1; i >= 0; i -= 1) {
      releases[i]();
    }
  }
}

function wrapAgyResult(res) {
  const text = String(res?.text ?? "");
  if (res?.isError) {
    return {
      isError: true,
      content: [{ type: "text", text: text || "Operation failed." }],
    };
  }
  return okResult(text);
}

function extractShorthandPath(entry) {
  if (typeof entry !== "string") return null;
  const trimmed = entry.trim();
  if (!trimmed) return null;
  // Formats: "src/foo.ts:10-40,80-100" or "src/foo.ts:MyClass,myFn"
  // Preserve Windows drive prefix like "E:\..."
  const colonIdx = trimmed.indexOf(":", /^[a-zA-Z]:[\\/]/.test(trimmed) ? 2 : 0);
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

async function validateSubPath(config, baseCwd, rawPath, accessMode) {
  if (!rawPath || typeof rawPath !== "string") return;
  const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(baseCwd, rawPath);
  await config.resolveAllowedPath(resolved, { mustExist: false, accessMode });
}

async function execGit(args, cwd, timeoutMs = 15_000) {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...childEnvironment(), GIT_TERMINAL_PROMPT: "0" },
      windowsHide: true,
    });
    return { ok: true, stdout: stdout || "", stderr: stderr || "" };
  } catch (err) {
    return {
      ok: false,
      stdout: err?.stdout || "",
      stderr: err?.stderr || String(err?.message || err),
    };
  }
}

export function createDevFastTools({ config, auth }) {
  return [
    {
      name: "batch_search",
      title: "Batch Search",
      description:
        "Run multiple text/regex/glob/fuzzy/git/symbol/related code searches in one parallel call.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["queries"],
        properties: {
          cwd: { type: "string", description: "Workspace root directory." },
          queries: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["type", "pattern"],
              properties: {
                type: {
                  type: "string",
                  enum: ["text", "regex", "glob", "fuzzy", "git", "symbol", "related"],
                },
                pattern: { type: "string", minLength: 1 },
                path: { type: "string" },
                glob: { type: "string" },
                fileType: { type: "string" },
                multiline: { type: "boolean" },
                enclosing: { type: "boolean" },
                outputMode: {
                  type: "string",
                  enum: ["content", "files_with_matches", "count"],
                },
                sortBy: { type: "string", enum: ["path", "mtime"] },
                caseSensitive: { type: "boolean" },
                contextLines: { type: "integer", minimum: 0, maximum: 20 },
                maxResults: { type: "integer", minimum: 1, maximum: 500 },
              },
            },
          },
          maxChars: { type: "integer", minimum: 500, maximum: 60000 },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
      _meta: toolMeta("Running batch search...", "Batch search completed", CONTROL_SECURITY_SCHEMES),
      async handler(args) {
        const baseCwd = await config.resolveAllowedPath(args.cwd || ".", {
          mustExist: true,
          accessMode: "read",
        });
        for (const q of args.queries || []) {
          if (q?.path) {
            await validateSubPath(config, baseCwd, q.path, "read");
          }
        }
        const res = await runBatchSearch({ ...args, cwd: baseCwd });
        return wrapAgyResult(res);
      },
    },

    {
      name: "read_slices",
      title: "Read Slices",
      description:
        "Batch-read exact line ranges, named symbols, and outlines across multiple files in one call.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          cwd: { type: "string", description: "Workspace root directory." },
          outlines: {
            type: "array",
            maxItems: 40,
            items: { type: "string" },
          },
          symbols: {
            type: "array",
            maxItems: 30,
            items: {
              anyOf: [
                { type: "string" },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["path", "names"],
                  properties: {
                    path: { type: "string", minLength: 1 },
                    names: { type: "array", minItems: 1, items: { type: "string" } },
                  },
                },
              ],
            },
          },
          slices: {
            type: "array",
            maxItems: 30,
            items: {
              anyOf: [
                { type: "string" },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["path", "ranges"],
                  properties: {
                    path: { type: "string", minLength: 1 },
                    ranges: {
                      type: "array",
                      minItems: 1,
                      items: {
                        type: "array",
                        minItems: 2,
                        maxItems: 2,
                        items: { type: "integer", minimum: 1 },
                      },
                    },
                  },
                },
              ],
            },
          },
          lineRanges: {
            type: "array",
            maxItems: 30,
            items: { type: "string" },
          },
          maxChars: { type: "integer", minimum: 500, maximum: 60000 },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
      _meta: toolMeta("Reading file slices...", "File slices read", CONTROL_SECURITY_SCHEMES),
      async handler(args) {
        const baseCwd = await config.resolveAllowedPath(args.cwd || ".", {
          mustExist: true,
          accessMode: "read",
        });
        for (const p of args.outlines || []) {
          await validateSubPath(config, baseCwd, p, "read");
        }
        for (const s of args.symbols || []) {
          const p = typeof s === "string" ? extractShorthandPath(s) : s?.path;
          await validateSubPath(config, baseCwd, p, "read");
        }
        for (const s of args.slices || []) {
          const p = typeof s === "string" ? extractShorthandPath(s) : s?.path;
          await validateSubPath(config, baseCwd, p, "read");
        }
        for (const lr of args.lineRanges || []) {
          await validateSubPath(config, baseCwd, extractShorthandPath(lr), "read");
        }
        const readKey = `slices:${JSON.stringify({ ...args, cwd: baseCwd })}`;
        const res = await dedupeInFlight(readKey, () => runReadSlices({ ...args, cwd: baseCwd }));
        return wrapAgyResult(res);
      },
    },

    {
      name: "quick_outline",
      title: "Quick Outline",
      description:
        "Extract compact symbol outlines or code skeletons across multiple source files.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["paths"],
        properties: {
          cwd: { type: "string", description: "Workspace root directory." },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: 40,
            items: { type: "string", minLength: 1 },
          },
          mode: { type: "string", enum: ["outline", "skeleton"] },
          maxChars: { type: "integer", minimum: 500, maximum: 60000 },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
      _meta: toolMeta("Extracting outlines...", "Outlines extracted", CONTROL_SECURITY_SCHEMES),
      async handler(args) {
        const baseCwd = await config.resolveAllowedPath(args.cwd || ".", {
          mustExist: true,
          accessMode: "read",
        });
        for (const p of args.paths || []) {
          await validateSubPath(config, baseCwd, p, "read");
        }
        const outlineKey = `outline:${JSON.stringify({ ...args, cwd: baseCwd })}`;
        const res = await dedupeInFlight(outlineKey, () => runQuickOutline({ ...args, cwd: baseCwd }));
        return wrapAgyResult(res);
      },
    },

    {
      name: "apply_edits",
      title: "Apply Edits",
      description:
        "Atomically apply multi-file hunk edits or file creations with optional dryRun, diff, and verify command.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["edits"],
        properties: {
          cwd: { type: "string", description: "Workspace root directory." },
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 40,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["path"],
              properties: {
                path: { type: "string", minLength: 1 },
                create: { type: "string" },
                overwrite: { type: "boolean" },
                hunks: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["target", "replacement"],
                    properties: {
                      target: { type: "string", minLength: 1 },
                      replacement: { type: "string" },
                      startLine: { type: "integer", minimum: 1 },
                      endLine: { type: "integer", minimum: 1 },
                      replaceAll: { type: "boolean" },
                    },
                  },
                },
              },
            },
          },
          dryRun: { type: "boolean" },
          bestEffort: { type: "boolean" },
          diff: { type: "boolean" },
          verify: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                additionalProperties: false,
                required: ["command"],
                properties: {
                  command: { type: "string", minLength: 1 },
                  cwd: { type: "string" },
                  timeoutSec: { type: "integer", minimum: 1, maximum: 120 },
                },
              },
            ],
          },
          verifyTimeoutSec: { type: "integer", minimum: 1, maximum: 120 },
          maxVerifyChars: { type: "integer", minimum: 500, maximum: 30000 },
          control_pin: { type: "string" },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
        idempotentHint: false,
      },
      _meta: toolMeta("Applying edits...", "Edits applied", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        if (args.verify) {
          auth.requireCapability("ALLOW_SHELL", config.state.allowShell, args.control_pin, authContext);
        }
        const baseCwd = await config.resolveAllowedPath(args.cwd || ".", {
          mustExist: true,
          accessMode: "write",
        });
        for (const edit of args.edits || []) {
          await validateSubPath(config, baseCwd, edit?.path, "write");
        }
        if (args.verify && typeof args.verify === "object" && args.verify.cwd) {
          await validateSubPath(config, baseCwd, args.verify.cwd, "read");
        }
        const { control_pin: _pin, ...cleanArgs } = args;
        const lockTargets = (args.edits || [])
          .map((e) => (e?.path ? (path.isAbsolute(e.path) ? e.path : path.resolve(baseCwd, e.path)) : null))
          .filter(Boolean);
        const res = await withFileLocks(lockTargets, async () => {
          const out = await runApplyEdits({ ...cleanArgs, cwd: baseCwd });
          if (!cleanArgs.dryRun && !out?.isError) {
            invalidateReadCache();
          }
          return out;
        });
        return wrapAgyResult(res);
      },
    },

    {
      name: "run_checks",
      title: "Run Checks",
      description:
        "Run build, lint, typecheck, or test commands in parallel with compact error-hydrated output.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["commands"],
        properties: {
          cwd: { type: "string", description: "Workspace root directory." },
          commands: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              anyOf: [
                { type: "string", minLength: 1 },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["command"],
                  properties: {
                    name: { type: "string" },
                    command: { type: "string", minLength: 1 },
                    cwd: { type: "string" },
                    timeoutSec: { type: "integer", minimum: 1, maximum: 120 },
                  },
                },
              ],
            },
          },
          concurrency: { type: "integer", minimum: 1, maximum: 12 },
          timeoutSec: { type: "integer", minimum: 1, maximum: 120 },
          outputMode: { type: "string", enum: ["compact", "full"] },
          maxChars: { type: "integer", minimum: 500, maximum: 60000 },
          failFast: { type: "boolean" },
          control_pin: { type: "string" },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: false,
      },
      _meta: toolMeta("Running checks...", "Checks completed", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_SHELL", config.state.allowShell, args.control_pin, authContext);
        const baseCwd = await config.resolveAllowedPath(args.cwd || ".", {
          mustExist: true,
          accessMode: "read",
        });
        for (const cmd of args.commands || []) {
          if (cmd && typeof cmd === "object" && cmd.cwd) {
            await validateSubPath(config, baseCwd, cmd.cwd, "read");
          }
        }
        const { control_pin: _pin, ...cleanArgs } = args;
        const res = await runChecks({ ...cleanArgs, cwd: baseCwd });
        return wrapAgyResult(res);
      },
    },

    {
      name: "git_status_diff",
      title: "Git Status & Diff",
      description:
        "Inspect git branch, short status, diff stat, and optional unified diff for a repo or paths.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          cwd: { type: "string", description: "Git repository path." },
          paths: {
            type: "array",
            maxItems: 20,
            items: { type: "string", minLength: 1 },
          },
          staged: { type: "boolean", description: "Inspect staged (--cached) diff." },
          includeDiff: { type: "boolean", description: "Include unified patch text." },
          maxChars: { type: "integer", minimum: 500, maximum: 50000 },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
      _meta: toolMeta("Checking git status...", "Git status checked", CONTROL_SECURITY_SCHEMES),
      async handler(args) {
        const baseCwd = await config.resolveAllowedPath(args.cwd || ".", {
          mustExist: true,
          accessMode: "read",
        });
        const pathArgs = [];
        for (const p of args.paths || []) {
          await validateSubPath(config, baseCwd, p, "read");
          pathArgs.push(p);
        }
        const pathFilter = pathArgs.length ? ["--", ...pathArgs] : [];
        const diffFlag = args.staged ? ["--cached"] : [];

        const [statusRes, statRes, diffRes] = await Promise.all([
          execGit(["status", "--short", "--branch", ...pathFilter], baseCwd),
          execGit(["diff", ...diffFlag, "--stat", ...pathFilter], baseCwd),
          args.includeDiff || pathArgs.length
            ? execGit(["diff", ...diffFlag, "--no-color", ...pathFilter], baseCwd)
            : Promise.resolve(null),
        ]);

        if (!statusRes.ok && /not a git repository/i.test(statusRes.stderr)) {
          return {
            isError: true,
            content: [{ type: "text", text: `Not a git repository: ${baseCwd}` }],
          };
        }

        const sections = [];
        sections.push(`# git status (${baseCwd})\n${statusRes.stdout.trim() || "(clean)"}`);
        if (statRes.stdout.trim()) {
          sections.push(`# diff --stat${args.staged ? " --cached" : ""}\n${statRes.stdout.trim()}`);
        }
        if (diffRes && diffRes.stdout.trim()) {
          const maxChars = args.maxChars || 12000;
          let patch = diffRes.stdout;
          if (patch.length > maxChars) {
            patch = patch.slice(0, maxChars) + `\n... [truncated ${diffRes.stdout.length - maxChars} chars]`;
          }
          sections.push(`# diff${args.staged ? " --cached" : ""}\n${patch}`);
        }
        return okResult(sections.join("\n\n"));
      },
    },
  ];
}
