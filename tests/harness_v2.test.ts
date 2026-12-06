/** Integration tests aligning mcp2-core with aidlc-factory v1 and harness-v2-factory (`harness-mcp2.0`). */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { bootstrapWorkspace, scanWorkspaceStack } from "../src/bootstrap.js";
import { deriveProjectId, loadSettings } from "../src/config.js";
import {
  extractFilePolicy,
  getHarnessPreset,
  normalizeHarnessProfile,
  resolveDocWritePolicy,
} from "../src/file_policy.js";
import { buildClientConfigSnippets } from "../src/harness_adapters.js";
import { Database } from "../src/memory_engine/db.js";
import { MemoryStore } from "../src/memory_engine/memory_store.js";
import { createContext } from "../src/server.js";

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

test("detects harness-v2-factory layout (.factory, core/config/mcp.yaml), protects factory CLI artifacts, and renders living-doc + unit-plan", async () => {
  const dir = makeTempDir("mcp2-hv2-");
  const ws = path.join(dir, "harness-v2-repo");
  const dbPath = path.join(dir, "knowledge.db");

  fs.mkdirSync(path.join(ws, ".factory", "runtime"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, "core", "config", "mcp.yaml"), "servers: {}\n", "utf8");
  fs.writeFileSync(path.join(ws, "core", "templates", "custom.md"), "# Custom\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify({ name: "harness-v2-sample", dependencies: { zod: "^4.0.0" } }),
    "utf8"
  );

  // 1. Profile aliases & workspace scan
  assert.equal(normalizeHarnessProfile("harness-v2"), "aidlc");
  assert.equal(normalizeHarnessProfile("factory"), "aidlc");
  const scan = scanWorkspaceStack(ws);
  assert.equal(scan.harness_profile, "aidlc");
  assert.equal(scan.suggested_docs_dir, "aidlc-docs");
  assert.ok(scan.template_dirs.some((d) => d.endsWith(path.join("core", "templates"))));

  // 2. Policy blocks factory-owned runtime/journal/audit/known-errors files while allowing aidlc-docs living docs
  const preset = getHarnessPreset("aidlc");
  const policy = extractFilePolicy({
    harness_profile: "aidlc",
    docs_dir: "aidlc-docs",
    managed_extensions: preset.managed_extensions,
    blocked_extensions: preset.blocked_extensions,
    allowed_paths: preset.allowed_paths,
    blocked_paths: preset.blocked_paths,
    preferred_format: preset.preferred_format,
  });

  for (const blockedTarget of [
    ".factory/runtime/r1/manifest.yaml",
    ".aidlc-orchestrator/runs/r1/manifest.yaml",
    "aidlc-docs/runs/r1/journal.yaml",
    "aidlc-docs/runs/r1/audit.yaml",
    "aidlc-docs/runs/r1/journal.lock",
    "aidlc-docs/audit.md",
    "aidlc-docs/known-errors.md",
    ".caveman.json",
    ".mcp.json",
  ]) {
    const verdict = resolveDocWritePolicy(blockedTarget, policy);
    assert.equal(verdict.allowed, false, `Expected ${blockedTarget} to be blocked`);
  }

  for (const allowedTarget of [
    "aidlc-docs/spec.md",
    "aidlc-docs/design.md",
    "aidlc-docs/runs/r1/plan/auth.plan.md",
    "aidlc-docs/operations/adrs/0001-rag.yaml",
  ]) {
    const verdict = resolveDocWritePolicy(allowedTarget, policy);
    assert.equal(verdict.allowed, true, `Expected ${allowedTarget} to be allowed`);
  }

  // 3. Bootstrap generates harness rules protecting factory artifacts + snippets include core/config/mcp.yaml
  const db = new Database(dbPath);
  try {
    const mem = new MemoryStore(db);
    const settings = loadSettings({ dbPath, workspace: ws });
    bootstrapWorkspace({
      db,
      memory: mem,
      workspaceRoot: ws,
      serverPackageRoot: settings.packageRoot,
      harness: "claude,cursor",
    });

    const claudeMd = fs.readFileSync(path.join(ws, "CLAUDE.md"), "utf8");
    assert.ok(claudeMd.includes("journal.yaml"));
    assert.ok(claudeMd.includes("known-errors.md"));
    assert.ok(claudeMd.includes("design_system"));

    const snippets = buildClientConfigSnippets({
      serverPackageRoot: settings.packageRoot,
      dbPath,
      workspaceRoot: ws,
    }) as {
      harness_v2_mcp_yaml?: { target_file: string; entry: Record<string, unknown> };
    };
    assert.equal(snippets.harness_v2_mcp_yaml?.target_file, "core/config/mcp.yaml");
    assert.ok("mcp2-core" in (snippets.harness_v2_mcp_yaml?.entry ?? {}));
  } finally {
    db.close();
  }

  // 4. TemplateEngine renders living-doc & unit-plan into aidlc-docs/ and auto-captures into SQLite FTS
  const ctx = await createContext(loadSettings({ dbPath, workspace: ws }));
  try {
    const specRes = ctx.templates.createFile({
      workspaceRoot: ws,
      path: "aidlc-docs/spec.md",
      template: "living-doc",
      vars: {
        kind: "spec",
        title: "Especificación Sistema Auth",
        last_run: "2026-12-06T12-00-00Z-auth",
        version: 2,
        sections: {
          Objetivo: "Autenticación JWT stateless con rotación.",
          Restricciones: ["Sin sesiones en memoria", "Rate limit en login"],
        },
      },
    });
    assert.equal(specRes.status, "ok");

    const planRes = ctx.templates.createFile({
      workspaceRoot: ws,
      path: "aidlc-docs/runs/r1/plan/auth.plan.md",
      template: "unit-plan",
      vars: {
        unit: "auth",
        run_id: "2026-12-06T12-00-00Z-auth",
        wave: 1,
        shared_design: "aidlc-docs/architecture.md#tokens-jwt",
        files: ["src/auth/jwt.ts", "tests/auth.test.ts"],
        tasks: ["[ ] Escribir test unitario de expiración JWT", "[ ] Implementar firma HS256"],
      },
    });
    assert.equal(planRes.status, "ok");

    const specBody = fs.readFileSync(path.join(ws, "aidlc-docs", "spec.md"), "utf8");
    assert.ok(specBody.includes("Especificación Sistema Auth"));
    assert.ok(specBody.includes("2026-12-06T12-00-00Z-auth"));

    const planBody = fs.readFileSync(
      path.join(ws, "aidlc-docs", "runs", "r1", "plan", "auth.plan.md"),
      "utf8"
    );
    assert.ok(planBody.includes("[ ] Escribir test unitario de expiración JWT"));
    assert.ok(planBody.includes("aidlc-docs/architecture.md#tokens-jwt"));

    ctx.autoCapture.captureDocCreate({
      projectId: deriveProjectId(ws),
      workspaceRoot: ws,
      relPath: "aidlc-docs/spec.md",
      template: "living-doc",
      variables: {
        kind: "spec",
        title: "Especificación Sistema Auth",
        sections: { Objetivo: "Autenticación JWT stateless con rotación." },
      },
    });

    const hits = ctx.searchEngine.search({
      target: "memory",
      projectId: deriveProjectId(ws),
      query: "Autenticación JWT stateless",
      detailLevel: "full",
      limit: 5,
    });
    assert.ok(hits.hits.length >= 1);
  } finally {
    ctx.db.close();
  }
});
