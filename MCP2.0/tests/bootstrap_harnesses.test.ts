/** Tests for automatic stack scanning and per-harness Node config/hook generation. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { bootstrapWorkspace } from "../src/bootstrap.js";
import { loadSettings } from "../src/config.js";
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
