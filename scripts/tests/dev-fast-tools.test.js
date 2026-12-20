import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createToolRegistry } from "../../src/tools/registry.js";

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

async function makeHarness({ allowWrites = true, allowShell = true, roots = [REPO_ROOT] } = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localmcp-devfast-"));
  const config = createRuntimeConfig({
    env: {
      ...process.env,
      LOCALMCP_DATA_DIR: tmpDir,
      LOCALMCP_ALLOWED_ROOTS: roots.join(path.delimiter),
      LOCALMCP_ALLOW_WRITES: allowWrites ? "1" : "0",
      LOCALMCP_ALLOW_SHELL: allowShell ? "1" : "0",
    },
  });
  config.state.platform = "win32";
  config.state.allowedRoots = roots;
  config.state.allowWrites = allowWrites;
  config.state.allowShell = allowShell;
  const auth = createAuthService({ config });
  const registry = createToolRegistry({ config, auth, audit: { record: async () => {} }, portProxy: null });
  return {
    tmpDir,
    config,
    auth,
    registry,
    ctx: { kind: "secret-key" },
    cleanup: () => fs.rm(tmpDir, { recursive: true, force: true }),
  };
}

test("curated registry exposes 17 tools within schema budget and hygiene rules", async () => {
  const h = await makeHarness();
  try {
    const tools = h.registry.descriptorsFor(h.ctx);
    assert.equal(tools.length, 17, `Expected 17 tools, got ${tools.length}: ${tools.map((t) => t.name).join(", ")}`);
    const names = tools.map((t) => t.name);
    for (const expected of [
      "computer_status", "skill_lookup", "list_directory", "batch_search", "read_slices",
      "quick_outline", "apply_edits", "write_file", "transfer_file",
      "run_checks", "git_status_diff", "run_powershell", "expose_port",
      "take_screenshot", "open_target", "desktop_inspect", "desktop_act",
    ]) {
      assert.ok(names.includes(expected), `Missing curated tool: ${expected}`);
    }
    const bytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
    console.log(`[metric] 17-tool schema payload: ${bytes} bytes (budget < 15800B)`);
    assert.ok(bytes < 15800, `Schema payload ${bytes}B exceeds 15800B budget`);
    for (const t of tools) {
      assert.equal(t.inputSchema.additionalProperties, false, `${t.name} must set additionalProperties: false`);
      assert.ok((t.description || "").length <= 140, `${t.name} description > 140 chars`);
    }
  } finally {
    await h.cleanup();
  }
});

test("batch_search, quick_outline, and read_slices work on repo and enforce allowed roots", async () => {
  const h = await makeHarness();
  try {
    const searchRes = await h.registry.callTool(
      { params: { name: "batch_search", arguments: { cwd: REPO_ROOT, queries: [{ type: "symbol", pattern: "createDevFastTools", path: "src/tools" }] } } },
      h.ctx
    );
    assert.ok(!searchRes.isError, searchRes.content?.[0]?.text);
    assert.match(searchRes.content[0].text, /createDevFastTools/);

    const outlineRes = await h.registry.callTool(
      { params: { name: "quick_outline", arguments: { cwd: REPO_ROOT, paths: ["src/tools/dev-fast.js"] } } },
      h.ctx
    );
    assert.ok(!outlineRes.isError, outlineRes.content?.[0]?.text);
    assert.match(outlineRes.content[0].text, /createDevFastTools/);

    const sliceRes = await h.registry.callTool(
      { params: { name: "read_slices", arguments: { cwd: REPO_ROOT, slices: ["src/tools/dev-fast.js:1-12"] } } },
      h.ctx
    );
    assert.ok(!sliceRes.isError, sliceRes.content?.[0]?.text);
    assert.match(sliceRes.content[0].text, /agy-fast-core/);

    const blockedRes = await h.registry.callTool(
      { params: { name: "quick_outline", arguments: { cwd: REPO_ROOT, paths: ["C:\\Windows\\win.ini"] } } },
      h.ctx
    );
    assert.equal(blockedRes.isError, true, "Must reject paths outside allowedRoots");
  } finally {
    await h.cleanup();
  }
});

test("apply_edits creates/edits files atomically and enforces ALLOW_WRITES", async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "localmcp-edits-"));
  const h = await makeHarness({ allowWrites: true, roots: [workDir] });
  const hRo = await makeHarness({ allowWrites: false, roots: [workDir] });
  try {
    const createRes = await h.registry.callTool(
      { params: { name: "apply_edits", arguments: { cwd: workDir, edits: [{ path: "sample.js", create: "export const x = 1;\n" }] } } },
      h.ctx
    );
    assert.ok(!createRes.isError, createRes.content?.[0]?.text);

    const editRes = await h.registry.callTool(
      { params: { name: "apply_edits", arguments: { cwd: workDir, diff: true, edits: [{ path: "sample.js", hunks: [{ target: "x = 1", replacement: "x = 42" }] }] } } },
      h.ctx
    );
    assert.ok(!editRes.isError, editRes.content?.[0]?.text);
    const updated = await fs.readFile(path.join(workDir, "sample.js"), "utf8");
    assert.equal(updated.trim(), "export const x = 42;");

    const denied = await hRo.registry.callTool(
      { params: { name: "apply_edits", arguments: { cwd: workDir, edits: [{ path: "sample.js", hunks: [{ target: "42", replacement: "99" }] }] } } },
      hRo.ctx
    );
    assert.equal(denied.isError, true, "Must block writes when allowWrites=false");
  } finally {
    await h.cleanup();
    await hRo.cleanup();
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test("run_checks executes commands and enforces ALLOW_SHELL", async () => {
  const h = await makeHarness({ allowShell: true });
  const hNoShell = await makeHarness({ allowShell: false });
  try {
    const ok = await h.registry.callTool(
      { params: { name: "run_checks", arguments: { cwd: REPO_ROOT, commands: [{ name: "node-ver", command: "node -v" }] } } },
      h.ctx
    );
    assert.ok(!ok.isError, ok.content?.[0]?.text);
    assert.match(ok.content[0].text, /PASS|node-ver/i);

    const denied = await hNoShell.registry.callTool(
      { params: { name: "run_checks", arguments: { cwd: REPO_ROOT, commands: ["node -v"] } } },
      hNoShell.ctx
    );
    assert.equal(denied.isError, true, "Must block shell when allowShell=false");
  } finally {
    await h.cleanup();
    await hNoShell.cleanup();
  }
});

test("git_status_diff returns branch/status on git repo and errors cleanly on non-git dir", async () => {
  const nonGit = await fs.mkdtemp(path.join(os.tmpdir(), "localmcp-nongit-"));
  const h = await makeHarness({ roots: [REPO_ROOT, nonGit] });
  try {
    const ok = await h.registry.callTool(
      { params: { name: "git_status_diff", arguments: { cwd: REPO_ROOT } } },
      h.ctx
    );
    assert.ok(!ok.isError, ok.content?.[0]?.text);
    assert.match(ok.content[0].text, /# git status/);

    const err = await h.registry.callTool(
      { params: { name: "git_status_diff", arguments: { cwd: nonGit } } },
      h.ctx
    );
    assert.equal(err.isError, true);
    assert.match(err.content[0].text, /Not a git repository/i);
  } finally {
    await h.cleanup();
    await fs.rm(nonGit, { recursive: true, force: true });
  }
});

test("community milestone popup is permanently disabled", () => {
  const { RuntimeManager } = require("../../desktop/runtime-manager.cjs");
  const fake = { settings: { totalToolCalls: 9999, launchCount: 50, everConnected: true, communityPromptDismissed: false } };
  const state = RuntimeManager.prototype.getCommunityPromptState.call(fake);
  assert.equal(state.shouldShow, false);
  assert.equal(state.dismissed, true);
  assert.equal(state.qqGroup, "");
});

test("skill_lookup supports top-5 query, name read with bundledFiles, and compact catalog; computer_status returns host status", async () => {
  const customRoot = await fs.mkdtemp(path.join(os.tmpdir(), "localmcp-skills-"));
  const skillDir = path.join(customRoot, "eda-check");
  await fs.mkdir(path.join(skillDir, "scripts"), { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    "---\nname: eda-check\ndescription: \"Profile CSV datasets for leakage and missingness\"\n---\n\n# EDA Check\nRun scripts/profile.py.\n",
    "utf8"
  );
  await fs.writeFile(path.join(skillDir, "scripts", "profile.py"), "print('ok')\n", "utf8");
  const h = await makeHarness({ roots: [REPO_ROOT, customRoot] });
  h.config.state.customSkillDirs = [customRoot];
  try {
    const queryRes = await h.registry.callTool(
      { params: { name: "skill_lookup", arguments: { query: "check csv missingness" } } },
      h.ctx
    );
    assert.ok(!queryRes.isError);
    assert.equal(queryRes.structuredContent.platform, undefined, "skill_lookup query should return a slim payload");
    assert.equal(queryRes.structuredContent.matches[0]?.name, "eda-check");

    const readRes = await h.registry.callTool(
      { params: { name: "skill_lookup", arguments: { name: "edacheck" } } },
      h.ctx
    );
    assert.ok(!readRes.isError);
    assert.equal(readRes.structuredContent.platform, undefined, "skill_lookup name should return a slim payload");
    assert.equal(readRes.structuredContent.requestedSkill.found, true);
    assert.equal(readRes.structuredContent.requestedSkill.name, "eda-check");
    assert.match(readRes.structuredContent.requestedSkill.content.text, /EDA Check/);
    assert.deepEqual(readRes.structuredContent.requestedSkill.bundledFiles, ["scripts/profile.py"]);

    const catRes = await h.registry.callTool(
      { params: { name: "skill_lookup", arguments: {} } },
      h.ctx
    );
    assert.ok(!catRes.isError);
    assert.ok(Array.isArray(catRes.structuredContent.catalog));
    assert.equal(catRes.structuredContent.skills, undefined, "catalog should not dump all skills");

    const fullRes = await h.registry.callTool(
      { params: { name: "computer_status", arguments: {} } },
      h.ctx
    );
    assert.ok(!fullRes.isError);
    assert.equal(fullRes.structuredContent.platform, "win32");
    assert.ok(Array.isArray(fullRes.structuredContent.localSkills.catalog));
    assert.equal(fullRes.structuredContent.localSkills.skills, undefined, "default status should not dump all skills");

    // Collection-level folder auto-discovers child packs and skips _archive
    const colRoot = await fs.mkdtemp(path.join(os.tmpdir(), "localmcp-col-"));
    try {
      await fs.mkdir(path.join(colRoot, "pack_a", "alpha-skill"), { recursive: true });
      await fs.mkdir(path.join(colRoot, "_archive", "old-skill"), { recursive: true });
      await fs.writeFile(path.join(colRoot, "pack_a", "alpha-skill", "SKILL.md"), "---\nname: alpha-skill\ndescription: Alpha pack skill\n---\nBody\n", "utf8");
      await fs.writeFile(path.join(colRoot, "_archive", "old-skill", "SKILL.md"), "---\nname: old-skill\ndescription: Archived skill\n---\nBody\n", "utf8");
      h.config.state.customSkillDirs = [colRoot];
      const colRes = await h.registry.callTool(
        { params: { name: "skill_lookup", arguments: { query: "alpha" } } },
        h.ctx
      );
      assert.equal(colRes.structuredContent.matches[0]?.name, "alpha-skill");
      assert.ok(colRes.structuredContent.matches.length <= 5, "skill_lookup query should return at most top 5");
      const archRes = await h.registry.callTool(
        { params: { name: "skill_lookup", arguments: { name: "old-skill" } } },
        h.ctx
      );
      assert.equal(archRes.structuredContent.requestedSkill.found, false);
      assert.ok(Array.isArray(archRes.structuredContent.requestedSkill.suggestions));
      assert.equal(archRes.structuredContent.requestedSkill.availableSkills, undefined, "miss should not dump all skills");
    } finally {
      await fs.rm(colRoot, { recursive: true, force: true });
    }
  } finally {
    await h.cleanup();
    await fs.rm(customRoot, { recursive: true, force: true });
  }
});

test("discoverLocalSkills strips third-party providers by default and buildServerInstructions renders power-router tree", async () => {
  const { discoverLocalSkills, buildServerInstructions, invalidateDiscoveryCache } = await import(
    "../../src/core/context-discovery.js"
  );
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "localmcp-home-"));
  const colRoot = await fs.mkdtemp(path.join(os.tmpdir(), "localmcp-router-"));
  try {
    await fs.mkdir(path.join(fakeHome, ".codex", "skills", "impeccable"), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, ".codex", "skills", "impeccable", "SKILL.md"),
      "---\nname: impeccable\ndescription: Third party codex UI skill\n---\n",
      "utf8"
    );
    await fs.mkdir(path.join(colRoot, "power-router"), { recursive: true });
    await fs.writeFile(
      path.join(colRoot, "power-router", "SKILL.md"),
      "---\nname: power-router\ndescription: Master router to specialized trees\n---\n",
      "utf8"
    );
    await fs.mkdir(path.join(colRoot, "specialized_skills", "usfiscaldata"), { recursive: true });
    await fs.writeFile(
      path.join(colRoot, "specialized_skills", "usfiscaldata", "SKILL.md"),
      "---\nname: usfiscaldata\ndescription: US Treasury fiscal data\n---\n",
      "utf8"
    );
    invalidateDiscoveryCache();
    const discovered = discoverLocalSkills({ homedir: fakeHome, customSkillDirs: [colRoot] });
    const names = discovered.skills.map((s) => s.name);
    assert.ok(names.includes("power-router"));
    assert.ok(names.includes("usfiscaldata"));
    assert.equal(names.includes("impeccable"), false);

    const instr = buildServerInstructions({
      config: {
        state: {
          serverName: "LocalMCP",
          version: "0.2.11",
          platform: process.platform,
          allowedRoots: [colRoot],
          homedir: fakeHome,
          customSkillDirs: [colRoot],
          guideFilePath: path.join(fakeHome, "GUIDE.md"),
        },
      },
    });
    assert.match(instr, /Skill power-router/);
    assert.match(instr, /Routers & modes:/);
    assert.match(instr, /- power-router:/);
    assert.match(instr, /specialized_skills \(1\): usfiscaldata/);
    assert.match(instr, /skill_lookup\(\{ name:/);
    assert.equal(instr.includes("impeccable"), false);
  } finally {
    await fs.rm(fakeHome, { recursive: true, force: true });
    await fs.rm(colRoot, { recursive: true, force: true });
  }
});

