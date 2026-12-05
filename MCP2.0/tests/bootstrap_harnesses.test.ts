/** Tests for automatic stack scanning and per-harness Node config/hook generation. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { bootstrapWorkspace } from "../src/bootstrap.js";
import { loadSettings } from "../src/config.js";
import {
  applyHarnessConfigs,
  buildClientConfigSnippets,
  getGlobalClientConfigPath,
  inspectEnvironment,
} from "../src/harness_adapters.js";
import { Database } from "../src/memory_engine/db.js";
import { HybridSearchEngine } from "../src/memory_engine/hybrid_search.js";
import { MemoryStore } from "../src/memory_engine/memory_store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("bootstrap scans stack, seeds SQLite, and configures all harnesses in pure Node", () => {
  const dir = makeTempDir("mcp2-boot-");
  const ws = path.join(dir, "sample-app");
  fs.mkdirSync(ws, { recursive: true });

  fs.writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify({
      name: "sample-app",
      dependencies: { hono: "^4.0.0", zod: "^4.2.0" },
      devDependencies: { typescript: "^5.9.0", vitest: "^3.0.0" },
      scripts: { test: "vitest", build: "tsc" },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "docker-compose.yml"),
    "services:\n  api:\n    image: node:24-alpine\n  redis:\n    image: redis:7\n",
    "utf8"
  );

  // Existing VS Code mcp.json entry must be preserved during merge
  fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".vscode", "mcp.json"),
    JSON.stringify({ servers: { "existing-tool": { command: "echo" } } }),
    "utf8"
  );

  const settings = loadSettings({ dbPath: path.join(dir, "knowledge.db"), workspace: ws });
  const db = new Database(settings.dbPath);

  try {
    const mem = new MemoryStore(db);
    const res = bootstrapWorkspace({
      db,
      memory: mem,
      workspaceRoot: ws,
      serverPackageRoot: settings.packageRoot,
      harness: "all",
    });

    assert.equal(res.status, "ok");
    const stackSet = new Set(res.stack as string[]);
    for (const expected of ["node", "typescript", "hono", "zod", "vitest", "docker"]) {
      assert.ok(stackSet.has(expected), `Expected stack to contain ${expected}`);
    }
    assert.equal((res.seeded_entries as string[]).length, 1);

    const search = new HybridSearchEngine(db);
    const hits = search.search({
      target: "memory",
      projectId: String(res.project_id),
      query: "hono",
    });
    assert.equal(hits.total, 1);

    // Claude Code .mcp.json, settings.json, and Node PreToolUse hook (.mjs)
    assert.ok(fs.existsSync(path.join(ws, ".mcp.json")));
    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(ws, ".claude", "settings.json"), "utf8")
    ) as { hooks: Record<string, unknown> };
    assert.ok("SessionStart" in claudeSettings.hooks);
    assert.ok("PreToolUse" in claudeSettings.hooks);

    const hookScript = path.join(ws, ".claude", "hooks", "mcp2_pretool.mjs");
    const mdBlock = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: "docs/SPEC.md" } }),
      encoding: "utf8",
    });
    assert.equal(mdBlock.status, 2);
    assert.ok(mdBlock.stderr.includes("mcp2-core"));

    const tsAllow = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: "src/index.ts" } }),
      encoding: "utf8",
    });
    assert.equal(tsAllow.status, 0);

    // Cursor .mdc rules
    const memMdc = fs.readFileSync(path.join(ws, ".cursor", "rules", "mcp2-memory.mdc"), "utf8");
    const docsMdc = fs.readFileSync(path.join(ws, ".cursor", "rules", "mcp2-docs.mdc"), "utf8");
    assert.ok(memMdc.includes("alwaysApply: true"));
    assert.ok(docsMdc.includes('globs: "*.md, *.yaml, *.yml, *.json"'));

    // VS Code preserved existing entry under "servers"
    const vscodeMcp = JSON.parse(
      fs.readFileSync(path.join(ws, ".vscode", "mcp.json"), "utf8")
    ) as { servers: Record<string, unknown> };
    assert.ok("existing-tool" in vscodeMcp.servers);
    assert.ok("mcp2-core" in vscodeMcp.servers);

    // Antigravity AGENTS.md & skill
    assert.ok(fs.existsSync(path.join(ws, "AGENTS.md")));
    assert.ok(fs.existsSync(path.join(ws, "skills", "mcp2-core", "SKILL.md")));
  } finally {
    db.close();
  }
});

test("global client adapters configure Claude Desktop, Copilot, Cursor, OpenCode JSONC, Windsurf without pinning workspace", () => {
  const dir = makeTempDir("mcp2-global-");
  const fakeHome = path.join(dir, "home");
  const fakeAppData = path.join(dir, "appdata");
  const fakeXdg = path.join(dir, "xdg");
  const ws = path.join(dir, "workspace");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(fakeXdg, "opencode"), { recursive: true });

  // Existing opencode.jsonc with comments & trailing comma
  const ocJsonc = path.join(fakeXdg, "opencode", "opencode.jsonc");
  fs.writeFileSync(
    ocJsonc,
    `{
      // Comentario de OpenCode
      "model": "google/gemini-2.5-flash",
      "mcp": {
        "servers": {
          "existing": { "type": "local", "command": ["echo"], },
        },
      },
    }`,
    "utf8"
  );

  const platformEnv = {
    homeDir: fakeHome,
    appDataDir: fakeAppData,
    xdgConfigHome: fakeXdg,
    platform: "win32" as const,
  };
  const settings = loadSettings({ dbPath: path.join(dir, "knowledge.db"), workspace: ws });

  const res = applyHarnessConfigs({
    workspaceRoot: ws,
    serverPackageRoot: settings.packageRoot,
    dbPath: settings.dbPath,
    projectId: "demo-proj",
    harness: "claude-desktop,claude,cursor,copilot,opencode,windsurf",
    scope: "global",
    platformEnv,
  });

  assert.equal(res.status, "ok");
  assert.equal(res.scope, "global");

  // Claude Desktop config (no MCP2_DEFAULT_WORKSPACE)
  const cdCfg = JSON.parse(
    fs.readFileSync(getGlobalClientConfigPath("claude-desktop", platformEnv), "utf8")
  ) as { mcpServers: Record<string, { env: Record<string, string> }> };
  assert.ok("mcp2-core" in cdCfg.mcpServers);
  assert.equal(cdCfg.mcpServers["mcp2-core"]!.env.MCP2_DEFAULT_WORKSPACE, undefined);

  // Copilot / VS Code global config includes type: "stdio" under "servers"
  const vsCfg = JSON.parse(
    fs.readFileSync(getGlobalClientConfigPath("vscode", platformEnv), "utf8")
  ) as { servers: Record<string, { type: string; env: Record<string, string> }> };
  assert.equal(vsCfg.servers["mcp2-core"]!.type, "stdio");
  assert.equal(vsCfg.servers["mcp2-core"]!.env.MCP2_DEFAULT_WORKSPACE, undefined);

  // OpenCode JSONC preserved existing key & merged mcp2-core under mcp.servers
  const ocCfg = JSON.parse(fs.readFileSync(ocJsonc, "utf8")) as {
    model: string;
    mcp: { servers: Record<string, { type: string; protocol: string }> };
  };
  assert.equal(ocCfg.model, "google/gemini-2.5-flash");
  assert.ok("existing" in ocCfg.mcp.servers);
  assert.equal(ocCfg.mcp.servers["mcp2-core"]!.type, "local");
  assert.equal(ocCfg.mcp.servers["mcp2-core"]!.protocol, "auto");

  const doctor = inspectEnvironment({
    serverPackageRoot: settings.packageRoot,
    dbPath: settings.dbPath,
    platformEnv,
  }) as { clients: Record<string, { configured: boolean }> };
  assert.equal(doctor.clients["claude-desktop"]!.configured, true);
  assert.equal(doctor.clients["vscode"]!.configured, true);
  assert.equal(doctor.clients["opencode"]!.configured, true);
  assert.equal(doctor.clients["windsurf"]!.configured, true);

  const snippets = buildClientConfigSnippets({
    serverPackageRoot: settings.packageRoot,
    dbPath: settings.dbPath,
    workspaceRoot: ws,
    portable: true,
    platformEnv,
  });
  assert.ok("claude_desktop" in snippets);
  assert.ok("vscode_copilot" in snippets);
  assert.ok("streamable_http_server" in snippets);
});
