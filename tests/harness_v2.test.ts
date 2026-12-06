/** Integration tests aligning mcp2-core with aidlc-factory v1 and harness-v2-factory (`harness-mcp2.0`). */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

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
import { createContext, enforceSearchBudget } from "../src/server.js";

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

test("compact search omits null/empty fields, truncates long summaries, and respects max_chars budget", async () => {
  const dir = makeTempDir("mcp2-budget-");
  const dbPath = path.join(dir, "knowledge.db");
  const ctx = await createContext(loadSettings({ dbPath }));
  try {
    for (let i = 0; i < 6; i += 1) {
      ctx.memory.upsert({
        kind: "structural_decision",
        title: `Decisión compacta número ${i}`,
        summary: `Resumen largo ${i}: ` + "detalle repetido ".repeat(25),
      });
    }

    const compactRes = ctx.searchEngine.search({
      target: "memory",
      query: "Decisión compacta",
      detailLevel: "compact",
      limit: 6,
    });
    assert.equal(compactRes.hits.length, 6);
    const firstHit = compactRes.hits[0]!;
    assert.equal("project_id" in firstHit, false);
    assert.equal("tags" in firstHit, false);
    assert.ok(String(firstHit.summary).length <= 240);

    const fullRes = ctx.searchEngine.search({
      target: "memory",
      query: "Decisión compacta",
      detailLevel: "full",
      limit: 1,
    });
    assert.ok(String(fullRes.hits[0]?.summary).length > 300);

    const trimmed = enforceSearchBudget(compactRes, 450) as {
      hits: unknown[];
      budget_truncated?: boolean;
      omitted_count?: number;
    };
    assert.equal(trimmed.budget_truncated, true);
    assert.ok((trimmed.omitted_count ?? 0) >= 1);
    assert.ok(trimmed.hits.length >= 1 && trimmed.hits.length < 6);
  } finally {
    ctx.db.close();
  }
});

test("TemplateEngine catalog handles .md.eta & ignores README.md, scopes ADR status default, and md.section renders template+vars", async () => {
  const dir = makeTempDir("mcp2-tpl-mdeta-");
  const ws = path.join(dir, "hv2-proj");
  const tplDir = path.join(ws, "core", "templates");
  fs.mkdirSync(path.join(ws, ".factory"), { recursive: true });
  fs.mkdirSync(tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, "README.md"), "# Templates guide (informative)\n", "utf8");

  fs.writeFileSync(
    path.join(tplDir, "qa-report.md.eta"),
    [
      "<%",
      "const qaStatus = it.qa_status ?? it.status ?? 'pass';",
      "const rows = (it.checks ?? []).map(c => `| ${c.name} | ${c.result} |`).join('\\n');",
      "_%>---",
      "kind: qa_report",
      "status: <%= qaStatus %>",
      "---",
      "",
      "| Paso | Resultado |",
      "|---|---|",
      "<%= rows %>",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(tplDir, "questions.md.eta"),
    [
      "# Preguntas",
      "",
      "## Ronda <%= Number(it.round ?? 1) %>",
      "### Question: <%= it.first_q ?? 'Confirmar' %>",
      "[Answer]: ",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(tplDir, "questions-round.md.eta"),
    [
      "<%",
      "const blocks = (it.questions ?? []).map(q => `### Question: ${q.title}\\n[Answer]: ${q.answer ?? ''}`).join('\\n\\n');",
      "_%>",
      "<%= blocks %>",
      "",
    ].join("\n"),
    "utf8"
  );

  const dbPath = path.join(dir, "knowledge.db");
  const settings = loadSettings({ dbPath, workspace: ws });
  const ctx = await createContext(settings);
  try {
    // 1. catalog includes .md.eta, excludes README.md, and extracts Eta vars
    const items = ctx.templates.catalog([tplDir]);
    assert.equal(items.some((t) => String(t.template).toLowerCase() === "readme.md"), false);
    const qaMeta = items.find((t) => t.template === "qa-report") as
      | { ext?: string; optional?: string[]; source?: string }
      | undefined;
    assert.equal(qaMeta?.ext, ".md");
    assert.equal(qaMeta?.source, "workspace");
    assert.ok(qaMeta?.optional?.includes("checks"));

    // 2. status: "Accepted" does NOT leak into qa-report, and GFM table has no blank lines
    ctx.templates.createFile({
      workspaceRoot: ws,
      path: "aidlc-docs/runs/r1/qa/auth.md",
      template: "qa-report",
      extraDirs: [tplDir],
      vars: {
        checks: [
          { name: "unit", result: "PASS" },
          { name: "lint", result: "PASS" },
        ],
      },
    });
    const qaText = fs.readFileSync(path.join(ws, "aidlc-docs", "runs", "r1", "qa", "auth.md"), "utf8");
    assert.ok(qaText.includes("status: pass"));
    assert.equal(qaText.includes("status: Accepted"), false);
    assert.ok(qaText.includes("| unit | PASS |\n| lint | PASS |"));

    // 3. recommended_templates on aidlc preset covers harness-v2-factory writable templates
    const aidlcPreset = getHarnessPreset("aidlc");
    assert.ok(aidlcPreset.recommended_templates.includes("questions-round"));
    assert.ok(aidlcPreset.recommended_templates.includes("qa-report"));
    assert.equal(aidlcPreset.recommended_templates.includes("known-errors"), false);
  } finally {
    ctx.db.close();
  }

  // 4. E2E stdio: compact search(target="templates") & md.section with template+vars
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-tpl-e2e", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    const tplRes = await client.callTool({
      name: "search",
      arguments: { target: "templates", query: "qa-report", detail_level: "compact" },
    });
    const tplPayload = JSON.parse(String((tplRes.content[0] as { text?: string }).text)) as {
      templates: Array<Record<string, unknown>>;
    };
    assert.equal(tplPayload.templates[0]?.template, "qa-report");
    assert.equal("description" in (tplPayload.templates[0] ?? {}), false);

    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "doc.create",
            template: "questions",
            path: "@docs/runs/r1/questions/spec.md",
            vars: { round: 1, first_q: "¿Usar JWT?" },
          },
          {
            op: "md.section",
            path: "@docs/runs/r1/questions/spec.md",
            section: "Ronda 2",
            template: "questions-round",
            vars: { questions: [{ title: "¿Rotar refresh tokens?" }] },
            mode: "upsert",
            level: 2,
          },
        ],
      },
    });
    assert.notEqual(execRes.isError, true);
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; template?: string; section?: string }>;
    };
    assert.equal(execPayload.results[1]?.op, "md.section");
    assert.equal(execPayload.results[1]?.template, "questions-round");

    const qFile = fs.readFileSync(
      path.join(ws, "aidlc-docs", "runs", "r1", "questions", "spec.md"),
      "utf8"
    );
    assert.ok(qFile.includes("## Ronda 1"));
    assert.ok(qFile.includes("## Ronda 2"));
    assert.ok(qFile.includes("### Question: ¿Rotar refresh tokens?"));
  } finally {
    await client.close();
  }
});
