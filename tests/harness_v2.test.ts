/** Integration tests aligning mcp2-core with aidlc-factory v1 and harness-v2-factory (`harness-mcp2.0`). */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { applyHarnessConfigs, buildClientConfigSnippets } from "../src/harness_adapters.js";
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

test("v0.3.0 coordinated features: stage_bundle, doc_outline, design_system.check, KB TTL cache, ack & token metrics", async () => {
  const ws = makeTempDir("mcp2-v030-ws-");
  const dataDir = makeTempDir("mcp2-v030-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, "aidlc-docs"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify({ name: "v030-app", dependencies: { next: "15.0.0", react: "19.0.0" } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "aidlc-docs", "architecture.md"),
    [
      "---",
      "status: Accepted",
      "owner: platform",
      "---",
      "",
      "# Architecture",
      "",
      "## Overview",
      "Core modular monolith.",
      "",
      "## Auth Flow",
      "JWT with rotating refresh tokens in Redis.",
      "",
    ].join("\n"),
    "utf8"
  );

  // Verify v6 -> v7 idempotent migration on an existing v6 database
  const v6Db = new Database(dbPath);
  v6Db.conn.exec("DELETE FROM schema_meta WHERE version > 6");
  v6Db.close();
  const migratedDb = new Database(dbPath);
  const verRow = migratedDb.conn
    .prepare("SELECT MAX(version) AS v FROM schema_meta")
    .get() as { v: number };
  assert.equal(verRow.v, 7);
  migratedDb.close();

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-v030-e2e", version: "0.3.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);

  try {
    // 1. Seed workspace (aidlc), rules, memories, KB (with ttl_days & source_ref), links, and design system
    const seedRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        response_mode: "ack",
        ops: [
          {
            op: "workspace.configure",
            docs_dir: "aidlc-docs",
            apply_preset: "aidlc",
            auto_capture: false,
          },
          {
            op: "rule.upsert",
            rule_key: "r-ts-strict",
            title: "Strict TS",
            instruction: "Enable strict TypeScript checks.",
            applies_to_harnesses: ["aidlc"],
            applies_to_extensions: ["ts"],
          },
          {
            op: "memory.upsert",
            kind: "business_decision",
            title: "B2B billing model",
            summary: "Monthly per-seat billing.",
          },
          {
            op: "memory.upsert",
            kind: "context",
            title: "Auth unit context",
            summary: "Auth unit uses JWT + Redis.",
          },
          {
            op: "knowledge.record",
            kind: "error_fix",
            title: "Auth refresh race condition",
            solution: "Lock refresh rotation per session ID.",
            language: "ts",
            framework: "nextjs",
            severity: "critical",
            source_ref: "cookbook:nextjs/auth-refresh",
            ttl_days: 7,
            tags: ["auth"],
          },
          {
            op: "knowledge.record",
            kind: "snippet_recipe",
            title: "Stale Next.js middleware cache",
            solution: "Old middleware pattern.",
            language: "ts",
            framework: "nextjs",
            severity: "low",
            source_ref: "context7:nextjs/14",
            ttl_days: 5,
            tags: ["auth"],
          },
          {
            op: "design_system.configure",
            name: "Acme UI",
            slug: "acme",
          },
          {
            op: "design_system.upsert",
            system_slug: "acme",
            category: "color",
            title: "Brand Primary",
            tokens: { "color.primary": "#2563EB", "color.surface": "#FFFFFF" },
            donts: ["Do not use inline #ff0000"],
            content: "Primary interactive blue token.",
          },
          {
            op: "doc.create",
            template: "adr",
            path: "@docs/adrs/ADR-0001-auth.md",
            vars: {
              id: "ADR-0001",
              title: "Auth Tokens",
              context: "Need stateless auth.",
              decision: "Use short-lived JWT.",
            },
          },
        ],
      },
    });
    assert.notEqual(
      seedRes.isError,
      true,
      String((seedRes.content[0] as { text?: string }).text ?? "")
    );
    const ackPayload = JSON.parse(String((seedRes.content[0] as { text?: string }).text)) as {
      ok: boolean;
      ops_count: number;
      paths: string[];
      created_ids: string[];
    };
    assert.equal(ackPayload.ok, true);
    assert.equal(ackPayload.ops_count, 9);
    assert.ok(ackPayload.paths.includes("aidlc-docs/adrs/ADR-0001-auth.md"));
    assert.ok(ackPayload.created_ids.length >= 5);

    // Link critical pitfall -> rule (enforced_by) and age the stale KB entry in SQLite
    const directDb = new Database(dbPath);
    try {
      const critRow = directDb.conn
        .prepare("SELECT id FROM code_knowledge WHERE title = ?")
        .get("Auth refresh race condition") as { id: string };
      const staleRow = directDb.conn
        .prepare("SELECT id FROM code_knowledge WHERE title = ?")
        .get("Stale Next.js middleware cache") as { id: string };
      const ruleRow = directDb.conn
        .prepare("SELECT id FROM global_rules WHERE rule_key = ?")
        .get("r-ts-strict") as { id: string };
      directDb.conn
        .prepare(
          "INSERT INTO knowledge_links (from_id, to_id, relation, created_at) VALUES (?, ?, 'enforced_by', ?)"
        )
        .run(critRow.id, ruleRow.id, new Date().toISOString());
      const oldDate = new Date(Date.now() - 20 * 86_400_000).toISOString();
      directDb.conn
        .prepare("UPDATE code_knowledge SET updated_at = ? WHERE id = ?")
        .run(oldDate, staleRow.id);
    } finally {
      directDb.close();
    }

    // 2. Test KB TTL filtering (exclude stale by default, include when include_stale=true)
    const freshKb = await client.callTool({
      name: "search",
      arguments: { target: "code_knowledge", query: "auth", language: "ts", limit: 10 },
    });
    const freshKbPayload = JSON.parse(String((freshKb.content[0] as { text?: string }).text)) as {
      hits: Array<{ title: string; source_ref?: string; ttl_days?: number }>;
    };
    assert.ok(freshKbPayload.hits.some((h) => h.title === "Auth refresh race condition"));
    assert.equal(
      freshKbPayload.hits.some((h) => h.title === "Stale Next.js middleware cache"),
      false
    );
    const critHit = freshKbPayload.hits.find((h) => h.title === "Auth refresh race condition");
    assert.equal(critHit?.source_ref, "cookbook:nextjs/auth-refresh");
    assert.equal(critHit?.ttl_days, 7);

    const allKb = await client.callTool({
      name: "search",
      arguments: {
        target: "code_knowledge",
        query: "middleware",
        include_stale: true,
        limit: 10,
      },
    });
    const allKbPayload = JSON.parse(String((allKb.content[0] as { text?: string }).text)) as {
      hits: Array<{ title: string; stale?: boolean }>;
    };
    assert.ok(allKbPayload.hits.some((h) => h.title === "Stale Next.js middleware cache" && h.stale === true));

    // 3. Test search(target="stage_bundle") for build (ui=false) and design-pass (ui=true)
    const buildBundleRes = await client.callTool({
      name: "search",
      arguments: {
        target: "stage_bundle",
        stage: "build",
        unit: "auth",
        language: "ts",
        framework: "nextjs",
        ui: false,
      },
    });
    const buildBundle = JSON.parse(
      String((buildBundleRes.content[0] as { text?: string }).text)
    ) as {
      stage: string;
      harness_profile: string;
      global_rules: Array<{ rule_key: string }>;
      active_decisions: Array<{ kind: string; title: string }>;
      pitfalls: Array<{ title: string; enforced_by?: Array<{ to_id: string }> }>;
      design_tokens: unknown[];
    };
    assert.equal(buildBundle.stage, "build");
    assert.equal(buildBundle.harness_profile, "aidlc");
    assert.ok(buildBundle.global_rules.some((r) => r.rule_key === "r-ts-strict"));
    assert.ok(buildBundle.active_decisions.some((m) => m.kind === "context"));
    assert.equal(
      buildBundle.active_decisions.some((m) => m.kind === "business_decision"),
      false
    );
    assert.equal(buildBundle.pitfalls[0]?.title, "Auth refresh race condition");
    assert.ok((buildBundle.pitfalls[0]?.enforced_by?.length ?? 0) >= 1);
    assert.equal(buildBundle.design_tokens.length, 0);

    const designBundleRes = await client.callTool({
      name: "search",
      arguments: { target: "stage_bundle", stage: "design-pass", ui: true, query: "Primary" },
    });
    const designBundle = JSON.parse(
      String((designBundleRes.content[0] as { text?: string }).text)
    ) as {
      active_decisions: Array<{ kind: string }>;
      design_tokens: Array<{ title: string }>;
    };
    assert.ok(designBundle.active_decisions.some((m) => m.kind === "business_decision"));
    assert.ok(designBundle.design_tokens.some((d) => d.title === "Brand Primary"));

    // 4. Test search(target="doc_outline") with and without section
    const outlineRes = await client.callTool({
      name: "search",
      arguments: { target: "doc_outline", path: "@docs/architecture.md", workspace_root: ws },
    });
    const outline = JSON.parse(String((outlineRes.content[0] as { text?: string }).text)) as {
      path: string;
      frontmatter: { status?: string };
      sections: Array<{ level: number; title: string; line: number; end_line: number }>;
      sha256: string;
      total_lines: number;
    };
    assert.equal(outline.path, "aidlc-docs/architecture.md");
    assert.equal(outline.frontmatter?.status, "Accepted");
    assert.ok(outline.sections.some((s) => s.title === "Auth Flow" && s.line > 6));
    assert.equal(outline.sha256.length, 64);

    const sectionRes = await client.callTool({
      name: "search",
      arguments: {
        target: "doc_outline",
        path: "@docs/architecture.md",
        section: "Auth Flow",
        workspace_root: ws,
      },
    });
    const sectionPayload = JSON.parse(
      String((sectionRes.content[0] as { text?: string }).text)
    ) as { section: string; content: string; sha256: string };
    assert.equal(sectionPayload.section, "Auth Flow");
    assert.ok(sectionPayload.content.includes("JWT with rotating refresh tokens"));
    assert.equal(sectionPayload.sha256, outline.sha256);

    // 5. Test execute(op="design_system.check")
    const checkFailRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "design_system.check",
            system_slug: "acme",
            content: '<button style={{ color: "#2563EB", borderColor: "#ff0000" }} />',
            hex_colors: ["#123456"],
          },
        ],
      },
    });
    const checkFail = JSON.parse(
      String((checkFailRes.content[0] as { text?: string }).text)
    ) as {
      results: Array<{
        op: string;
        ok: boolean;
        matched_tokens: Array<{ token: string; input: string; value: string }>;
        violations: Array<{ type: string; value: string }>;
      }>;
    };
    const c0 = checkFail.results[0]!;
    assert.equal(c0.op, "design_system.check");
    assert.equal(c0.ok, false);
    assert.ok(c0.matched_tokens.some((m) => m.token === "color.primary"));
    assert.ok(c0.violations.some((v) => v.value === "#123456"));
    assert.ok(c0.violations.some((v) => v.value === "#FF0000"));

    const checkOkRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "design_system.check",
            system_slug: "acme",
            tokens_used: ["color.primary"],
            hex_colors: ["#2563EB"],
          },
        ],
      },
    });
    const checkOk = JSON.parse(String((checkOkRes.content[0] as { text?: string }).text)) as {
      results: Array<{ ok: boolean; violations: unknown[] }>;
    };
    assert.equal(checkOk.results[0]?.ok, true);
    assert.equal(checkOk.results[0]?.violations?.length ?? 0, 0);

    // 6. Test memory://stats resource & search(target="stats")
    const statsSearchRes = await client.callTool({
      name: "search",
      arguments: { target: "stats" },
    });
    const statsSearch = JSON.parse(
      String((statsSearchRes.content[0] as { text?: string }).text)
    ) as {
      token_metrics: { ops_count: number; bytes_written: number; estimated_tokens_saved: number };
    };
    assert.ok(statsSearch.token_metrics.ops_count >= 1);
    assert.ok(statsSearch.token_metrics.bytes_written > 0);

    const statsResource = await client.readResource({ uri: "memory://stats" });
    const statsResJson = JSON.parse(String((statsResource.contents[0] as { text?: string }).text)) as {
      token_metrics: { ops_count: number };
    };
    assert.ok(statsResJson.token_metrics.ops_count >= 1);
  } finally {
    await client.close();
  }

  // 7. Test mcp2-connect --doctor includes database_stats.token_metrics
  const docRun = spawnSync(
    process.execPath,
    [path.join(settings.packageRoot, "dist", "bootstrap.js"), "--doctor", "--db", dbPath],
    { encoding: "utf8" }
  );
  assert.equal(docRun.status, 0);
  const doctorOut = JSON.parse(docRun.stdout) as {
    database_stats: { ok: boolean; token_metrics?: { ops_count: number } };
  };
  assert.equal(doctorOut.database_stats.ok, true);
  assert.ok((doctorOut.database_stats.token_metrics?.ops_count ?? 0) >= 1);
});

test("v0.3.1 optimizations: auto-config .factory/config/mcp.yaml without onboarding spam, outline_paths in stage_bundle, compact execute", async () => {
  const ws = makeTempDir("mcp2-v031-ws-");
  const dataDir = makeTempDir("mcp2-v031-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.mkdirSync(path.join(ws, "aidlc-docs"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "questions.md.eta"),
    "# Questions\n\n## Ronda <%= it.round %>\n<%= it.first_q %>\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "aidlc-docs", "architecture.md"),
    "---\nstatus: Accepted\n---\n\n# Arch\n\n## API\nREST + WebSockets.\n",
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-v031-e2e", version: "0.3.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    // 1. stage_bundle with outline_paths should NOT emit onboarding when .factory/config/mcp.yaml exists
    const bundleRes = await client.callTool({
      name: "search",
      arguments: {
        target: "stage_bundle",
        stage: "plan",
        workspace_root: ws,
        outline_paths: ["@docs/architecture.md", "../escape.md"],
      },
    });
    const bundle = JSON.parse(String((bundleRes.content[0] as { text?: string }).text)) as {
      harness_profile: string;
      onboarding?: unknown;
      outlines?: Record<
        string,
        { frontmatter?: { status?: string }; sections: Array<{ title: string }> }
      >;
    };
    assert.equal(bundle.harness_profile, "aidlc");
    assert.equal("onboarding" in bundle, false);
    assert.ok(bundle.outlines?.["aidlc-docs/architecture.md"]);
    assert.equal(bundle.outlines?.["aidlc-docs/architecture.md"]?.frontmatter?.status, "Accepted");
    assert.ok(
      bundle.outlines?.["aidlc-docs/architecture.md"]?.sections.some((s) => s.title === "API")
    );
    assert.equal(Object.keys(bundle.outlines ?? {}).length, 1);

    // 2. Repeat execute(response_mode="compact") should omit onboarding, bootstrapped_entries, and null/empty fields
    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        response_mode: "compact",
        ops: [{ op: "memory.upsert", kind: "context", title: "Plan", summary: "API first." }],
      },
    });
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      onboarding?: unknown;
      bootstrapped_entries?: unknown;
      results: Array<Record<string, unknown>>;
    };
    assert.equal("onboarding" in execPayload, false);
    assert.equal("bootstrapped_entries" in execPayload, false);
    const r0 = execPayload.results[0]!;
    for (const v of Object.values(r0)) {
      assert.notEqual(v, null);
      if (Array.isArray(v)) assert.ok(v.length > 0);
    }
  } finally {
    await client.close();
  }
});

test("cross-audit alignment: canonical state-machine stage aliases, outline budget pruning, approval blocks & harness template names", async () => {
  // 1. FilePolicy blocks approval.*.yaml while allowing questions/*.md
  const aidlcPreset = getHarnessPreset("aidlc");
  const aidlcPolicy = extractFilePolicy({
    harness_profile: "aidlc",
    docs_dir: "aidlc-docs",
    managed_extensions: aidlcPreset.managed_extensions,
    blocked_extensions: aidlcPreset.blocked_extensions,
    allowed_paths: aidlcPreset.allowed_paths,
    blocked_paths: aidlcPreset.blocked_paths,
    preferred_format: aidlcPreset.preferred_format,
  });
  const approvalVerdict = resolveDocWritePolicy(
    "aidlc-docs/runs/r-1/approval.spec.yaml",
    aidlcPolicy
  );
  assert.equal(approvalVerdict.allowed, false);
  assert.equal(approvalVerdict.rule, "blocked_paths");

  const nestedApprovalVerdict = resolveDocWritePolicy(
    "custom/sub/approval.design.yaml",
    aidlcPolicy
  );
  assert.equal(nestedApprovalVerdict.allowed, false);

  const questionsVerdict = resolveDocWritePolicy(
    "aidlc-docs/runs/r-1/questions/spec.md",
    aidlcPolicy
  );
  assert.equal(questionsVerdict.allowed, true);

  // 2. rulesMarkdown mentions real harness-v2-factory template names
  const rulesWs = makeTempDir("mcp2-rules-ws-");
  applyHarnessConfigs({
    workspaceRoot: rulesWs,
    projectId: "hv2-test",
    dbPath: path.join(rulesWs, "test.db"),
    harness: "claude",
    filePolicy: aidlcPolicy,
    serverPackageRoot: process.cwd(),
  });
  const claudeMd = fs.readFileSync(path.join(rulesWs, "CLAUDE.md"), "utf8");
  for (const tpl of ["spec", "product", "design", "architecture", "unit-plan", "qa-report", "adr"]) {
    assert.ok(claudeMd.includes(tpl), `rulesMarkdown should mention ${tpl}`);
  }

  // 3. enforceSearchBudget prunes outlines before pitfalls and global_rules
  const heavyOutlinesPayload = {
    global_rules: [{ rule_key: "r-critical", title: "Critical Rule" }],
    pitfalls: [{ id: "ck_1", title: "Critical Pitfall", severity: "critical" }],
    outlines: {
      "aidlc-docs/a.md": {
        frontmatter: { status: "Accepted" },
        sections: [
          { level: 1, title: "A", line: 1, end_line: 2 },
          { level: 2, title: "Overview", line: 3, end_line: 10 },
          { level: 3, title: "Deep Detail 1", line: 11, end_line: 20 },
        ],
      },
      "aidlc-docs/b.md": {
        frontmatter: { status: "Draft" },
        sections: Array.from({ length: 12 }, (_, idx) => ({
          level: idx % 2 === 0 ? 2 : 3,
          title: `Section ${idx + 1} with long descriptive title for budget`,
          line: idx * 10 + 1,
          end_line: idx * 10 + 9,
        })),
      },
    },
  };
  const budgeted = enforceSearchBudget(heavyOutlinesPayload, 420) as {
    global_rules: unknown[];
    pitfalls: unknown[];
    outlines_truncated?: boolean;
    budget_truncated?: boolean;
  };
  assert.ok(JSON.stringify(budgeted).length <= 420);
  assert.equal(budgeted.outlines_truncated, true);
  assert.equal(budgeted.budget_truncated, true);
  assert.equal(budgeted.global_rules.length, 1);
  assert.equal(budgeted.pitfalls.length, 1);

  // 4. E2E stdio: canonical state-machine stage names in search(target="stage_bundle")
  const ws = makeTempDir("mcp2-cross-ws-");
  const dataDir = makeTempDir("mcp2-cross-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "spec.md.eta"),
    "# <%= it.title %>\n\nIntent: <%= it.intent %>\n",
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-cross-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        response_mode: "ack",
        ops: [
          { op: "memory.upsert", kind: "business_decision", title: "Biz", summary: "B2B SaaS" },
          { op: "memory.upsert", kind: "context", title: "Ctx", summary: "Unit auth" },
          { op: "memory.upsert", kind: "convention", title: "Conv", summary: "Strict lint" },
        ],
      },
    });

    const reqRes = await client.callTool({
      name: "search",
      arguments: { target: "stage_bundle", stage: "requirements-analyst", workspace_root: ws },
    });
    const reqBundle = JSON.parse(String((reqRes.content[0] as { text?: string }).text)) as {
      stage: string;
      active_decisions: Array<{ kind: string }>;
    };
    assert.equal(reqBundle.stage, "requirements-analyst");
    assert.ok(reqBundle.active_decisions.some((d) => d.kind === "business_decision"));
    assert.ok(reqBundle.active_decisions.some((d) => d.kind === "context"));

    const revEngRes = await client.callTool({
      name: "search",
      arguments: { target: "stage_bundle", stage: "reverse-engineer", workspace_root: ws },
    });
    const revEngBundle = JSON.parse(String((revEngRes.content[0] as { text?: string }).text)) as {
      stage: string;
      active_decisions: Array<{ kind: string }>;
    };
    assert.equal(revEngBundle.stage, "reverse-engineer");
    assert.ok(revEngBundle.active_decisions.some((d) => d.kind === "context"));
    assert.equal(revEngBundle.active_decisions.some((d) => d.kind === "business_decision"), false);

    const builderRes = await client.callTool({
      name: "search",
      arguments: { target: "stage_bundle", stage: "builder-check", workspace_root: ws },
    });
    const builderBundle = JSON.parse(String((builderRes.content[0] as { text?: string }).text)) as {
      stage: string;
      active_decisions: Array<{ kind: string }>;
    };
    assert.equal(builderBundle.stage, "builder-check");
    assert.ok(builderBundle.active_decisions.some((d) => d.kind === "business_decision"));
    assert.ok(builderBundle.active_decisions.some((d) => d.kind === "context"));

    const revRes = await client.callTool({
      name: "search",
      arguments: { target: "stage_bundle", stage: "reviewer-pool", workspace_root: ws },
    });
    const revBundle = JSON.parse(String((revRes.content[0] as { text?: string }).text)) as {
      stage: string;
      active_decisions: Array<{ kind: string }>;
    };
    assert.equal(revBundle.stage, "reviewer-pool");
    assert.ok(revBundle.active_decisions.some((d) => d.kind === "convention"));
    assert.ok(revBundle.active_decisions.some((d) => d.kind === "business_decision"));
    assert.ok(revBundle.active_decisions.some((d) => d.kind === "context"));
  } finally {
    await client.close();
  }
});

test("factory-spec improvements: required rules + pitfalls fallback in stage_bundle, and typed business_decision auto-capture on doc.create(template='spec')", async () => {
  const ws = makeTempDir("mcp2-spec-ws-");
  const dataDir = makeTempDir("mcp2-spec-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "spec.md.eta"),
    "# <%= it.title %>\n\nIntent: <%= it.intent %>\n",
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-spec-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    // 1. Seed a required global rule + guideline rule + critical pitfall with unrelated keywords
    await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        response_mode: "ack",
        ops: [
          {
            op: "rule.upsert",
            rule_key: "r-req-security",
            title: "Mandatory Audit Logging",
            instruction: "All mutations must emit an audit event.",
            enforcement: "required",
            applies_to_harnesses: ["aidlc"],
          },
          {
            op: "rule.upsert",
            rule_key: "r-guide-style",
            title: "Prefer named exports",
            instruction: "Use named exports in TypeScript modules.",
            enforcement: "guideline",
            applies_to_harnesses: ["aidlc"],
          },
          {
            op: "knowledge.record",
            kind: "error_fix",
            title: "Unindexed tenant query timeout",
            solution: "Add composite index on (tenant_id, created_at).",
            severity: "critical",
            language: "ts",
          },
        ],
      },
    });

    // 2. Query stage_bundle(stage="requirements-analyst") with unrelated prompt words
    const specBundleRes = await client.callTool({
      name: "search",
      arguments: {
        target: "stage_bundle",
        stage: "requirements-analyst",
        workspace_root: ws,
        language: "ts",
        query: "build a brand new invoice dashboard",
      },
    });
    const specBundle = JSON.parse(
      String((specBundleRes.content[0] as { text?: string }).text)
    ) as {
      global_rules: Array<{ rule_key: string; enforcement?: string }>;
      pitfalls: Array<{ title: string; severity?: string }>;
    };
    assert.ok(specBundle.global_rules.some((r) => r.rule_key === "r-req-security"));
    assert.ok(specBundle.pitfalls.some((p) => p.title === "Unindexed tenant query timeout"));

    // 3. doc.create(template="spec") auto-captures typed business_decision + markdown map
    const createSpecRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "doc.create",
            template: "spec",
            path: "@docs/spec.md",
            vars: {
              title: "Invoice Portal Spec",
              intent: "Multi-tenant invoicing portal with automated PDF receipts",
              project_type: "greenfield",
              tier: "standard",
              last_run: "r-spec-1",
              approaches: ["Modular monolith (selected)", "Microservices (rejected)"],
              anti_goals: ["No custom auth cryptography"],
              agent_defaults: ["Use PostgreSQL + Prisma"],
              functional_reqs: ["FR-1 Create invoice", "FR-2 Export PDF"],
              nfrs: ["NFR-1 p95 < 200ms"],
              premortem: ["PDF worker queue backlog"],
              scalability: "Stateless API + S3 storage",
              rule_conflicts: ["None"],
            },
          },
        ],
      },
    });
    assert.notEqual(createSpecRes.isError, true);
    const createSpecPayload = JSON.parse(
      String((createSpecRes.content[0] as { text?: string }).text)
    ) as { results: Array<{ captured_memory_ids?: string[] }> };
    assert.equal(createSpecPayload.results[0]?.captured_memory_ids?.length, 1);

    // 4. Subsequent product-pass inherits the spec business_decision automatically
    const productBundleRes = await client.callTool({
      name: "search",
      arguments: {
        target: "stage_bundle",
        stage: "product-pass",
        workspace_root: ws,
      },
    });
    const productBundle = JSON.parse(
      String((productBundleRes.content[0] as { text?: string }).text)
    ) as {
      active_decisions: Array<{
        kind: string;
        title: string;
        summary: string;
        details?: string | null;
        tags?: string[];
      }>;
    };
    const specMem = productBundle.active_decisions.find((d) => d.title === "Invoice Portal Spec");
    assert.ok(specMem, "Expected typed business_decision from spec template");
    assert.equal(specMem?.kind, "business_decision");
    assert.ok(specMem?.summary.includes("Multi-tenant invoicing portal"));
    assert.ok(specMem?.tags?.includes("spec"));
    assert.ok(specMem?.tags?.includes("greenfield"));
    assert.ok(specMem?.tags?.includes("standard"));
    assert.ok(specMem?.tags?.includes("r-spec-1"));

    // Verify details capture approaches, anti_goals & agent_defaults via detail_level="full"
    const specFullRes = await client.callTool({
      name: "search",
      arguments: {
        target: "memory",
        query: "Invoice Portal Spec",
        detail_level: "full",
        workspace_root: ws,
      },
    });
    const specFullPayload = JSON.parse(
      String((specFullRes.content[0] as { text?: string }).text)
    ) as { hits: Array<{ title: string; details?: string }> };
    const fullSpecHit = specFullPayload.hits.find((h) => h.title === "Invoice Portal Spec");
    assert.ok(fullSpecHit?.details?.includes("approaches:"));
    assert.ok(fullSpecHit?.details?.includes("anti_goals:"));
    assert.ok(fullSpecHit?.details?.includes("agent_defaults:"));
  } finally {
    await client.close();
  }
});

test("token-saver round: UI_DESIGN_STAGES gating, builder-check required rules, excerpt_paths pruning & questions skip auto-capture", async () => {
  // 1. enforceSearchBudget prunes excerpts before outlines/pitfalls/global_rules
  const budgetRes = enforceSearchBudget(
    {
      global_rules: [{ rule_key: "r-req", title: "Required" }],
      pitfalls: [{ id: "ck_1", title: "Critical Pitfall", severity: "critical" }],
      outlines: {
        "aidlc-docs/spec.md": { frontmatter: null, sections: [{ level: 2, title: "Intent", line: 1, end_line: 3 }] },
      },
      excerpts: {
        "aidlc-docs/a.md": "A".repeat(700),
        "aidlc-docs/b.md": "B".repeat(700),
      },
    },
    450
  ) as {
    global_rules: unknown[];
    pitfalls: unknown[];
    excerpts_truncated?: boolean;
    budget_truncated?: boolean;
    excerpts?: Record<string, string>;
  };
  assert.equal(budgetRes.excerpts_truncated, true);
  assert.equal(budgetRes.budget_truncated, true);
  assert.equal(budgetRes.global_rules.length, 1);
  assert.equal(budgetRes.pitfalls.length, 1);

  const ws = makeTempDir("mcp2-tsaver-ws-");
  const dataDir = makeTempDir("mcp2-tsaver-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.mkdirSync(path.join(ws, "aidlc-docs"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "questions.md.eta"),
    "# Questions\n\n## Ronda <%= it.round %>\n<%= it.first_q %>\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "aidlc-docs", "notes.md"),
    `---\nstatus: Draft\n---\n\n${"Body line.\n".repeat(200)}`,
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-tsaver-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    // Seed required rule + design system + questions doc (should NOT auto-capture)
    const qRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "rule.upsert",
            rule_key: "r-builder-req",
            title: "Verify build before ship",
            instruction: "Always verify build.",
            enforcement: "required",
            applies_to_harnesses: ["aidlc"],
          },
          { op: "design_system.configure", name: "Acme", slug: "acme" },
          {
            op: "design_system.upsert",
            system_slug: "acme",
            category: "color",
            title: "Primary Blue",
            tokens: { "color.primary": "#2563EB" },
          },
          {
            op: "doc.create",
            template: "questions",
            path: "@docs/runs/r1/questions/spec.md",
            vars: { round: 1, first_q: "Scope?" },
          },
        ],
      },
    });
    const qPayload = JSON.parse(String((qRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; captured_memory_ids?: string[] }>;
    };
    const qCreate = qPayload.results.find((r) => r.op === "doc.create");
    assert.equal(qCreate?.captured_memory_ids?.length ?? 0, 0);

    // Patching questions/spec.md via md.section must also skip auto-capture
    const qPatchRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "md.section",
            path: "@docs/runs/r1/questions/spec.md",
            section: "Ronda 2",
            content: "- Question 2?",
            mode: "upsert",
            level: 2,
          },
        ],
      },
    });
    const qPatchPayload = JSON.parse(String((qPatchRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; captured_memory_ids?: string[] }>;
    };
    assert.equal(qPatchPayload.results[0]?.captured_memory_ids?.length ?? 0, 0);

    // 2. ui=true in spec/plan skips design_tokens; ui=true in code-generator includes design_tokens
    const specBundle = JSON.parse(
      String(
        (
          (
            await client.callTool({
              name: "search",
              arguments: {
                target: "stage_bundle",
                stage: "spec",
                ui: true,
                query: "Primary",
                excerpt_paths: ["@docs/notes.md"],
                workspace_root: ws,
              },
            })
          ).content[0] as { text?: string }
        ).text
      )
    ) as {
      design_tokens: unknown[];
      excerpts?: Record<string, string>;
    };
    assert.equal(specBundle.design_tokens.length, 0);
    assert.ok(specBundle.excerpts?.["aidlc-docs/notes.md"]);
    assert.equal(specBundle.excerpts?.["aidlc-docs/notes.md"]?.includes("status: Draft"), false);
    assert.ok((specBundle.excerpts?.["aidlc-docs/notes.md"]?.length ?? 0) <= 1400);

    const cgBundle = JSON.parse(
      String(
        (
          (
            await client.callTool({
              name: "search",
              arguments: {
                target: "stage_bundle",
                stage: "code-generator",
                ui: true,
                query: "Primary",
                workspace_root: ws,
              },
            })
          ).content[0] as { text?: string }
        ).text
      )
    ) as { design_tokens: Array<{ title: string }> };
    assert.ok(cgBundle.design_tokens.some((d) => d.title === "Primary Blue"));

    // 3. builder-check guarantees required rules even with unrelated query
    const builderBundle = JSON.parse(
      String(
        (
          (
            await client.callTool({
              name: "search",
              arguments: {
                target: "stage_bundle",
                stage: "builder-check",
                query: "unrelated prompt words",
                workspace_root: ws,
              },
            })
          ).content[0] as { text?: string }
        ).text
      )
    ) as { global_rules: Array<{ rule_key: string }> };
    assert.ok(builderBundle.global_rules.some((r) => r.rule_key === "r-builder-req"));
  } finally {
    await client.close();
  }
});

test("factory-product-pass: typed business_decision auto-capture on product template, product-pass-agent/story-writer aliases & required rules", async () => {
  const ws = makeTempDir("mcp2-prod-ws-");
  const dataDir = makeTempDir("mcp2-prod-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "product.md.eta"),
    "# <%= it.title %>\n\nGoal: <%= it.goal %>\n",
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-prod-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    // 1. Seed required rule + design system + doc.create(template="product")
    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "rule.upsert",
            rule_key: "r-prod-req",
            title: "Product Acceptance Criteria",
            instruction: "Every story must define testable acceptance criteria.",
            enforcement: "required",
            applies_to_harnesses: ["aidlc"],
          },
          { op: "design_system.configure", name: "Acme", slug: "acme" },
          {
            op: "design_system.upsert",
            system_slug: "acme",
            category: "color",
            title: "Brand Accent",
            tokens: { "color.accent": "#10B981" },
          },
          {
            op: "doc.create",
            template: "product",
            path: "@docs/product.md",
            vars: {
              title: "Billing Product Brief",
              problem: "Manual invoicing delays monthly close",
              goal: "Automate recurring SaaS billing",
              metrics: ["Time to invoice < 5s", "Churn < 2%"],
              out_of_scope: ["Crypto payments"],
              stories: [
                { id: "US-1", title: "Generate invoice PDF", priority: "P0", slice: "core" },
                { id: "US-2", title: "Webhook retries", priority: "P1", slice: "reliability" },
              ],
              agile_plan: "2-week sprint with vertical slice US-1 first",
              premortem: ["Stripe webhook out-of-order delivery"],
              last_run: "r-prod-1",
            },
          },
        ],
      },
    });
    assert.notEqual(execRes.isError, true);
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; captured_memory_ids?: string[] }>;
    };
    const docCreateRes = execPayload.results.find((r) => r.op === "doc.create");
    assert.equal(docCreateRes?.captured_memory_ids?.length, 1);

    // 2. product-pass-agent & story-writer get required rules, business_decision, and empty design_tokens
    for (const stage of ["product-pass-agent", "story-writer"] as const) {
      const res = await client.callTool({
        name: "search",
        arguments: {
          target: "stage_bundle",
          stage,
          ui: true,
          query: "completely unrelated keywords",
          workspace_root: ws,
        },
      });
      const bundle = JSON.parse(String((res.content[0] as { text?: string }).text)) as {
        stage: string;
        global_rules: Array<{ rule_key: string }>;
        active_decisions: Array<{ kind: string; title: string; summary: string; tags?: string[] }>;
        design_tokens: unknown[];
      };
      assert.equal(bundle.stage, stage);
      assert.ok(bundle.global_rules.some((r) => r.rule_key === "r-prod-req"));
      assert.equal(bundle.design_tokens.length, 0);
      const prodMem = bundle.active_decisions.find((d) => d.title === "Billing Product Brief");
      assert.ok(prodMem);
      assert.equal(prodMem?.kind, "business_decision");
      assert.ok(prodMem?.tags?.includes("product"));
      assert.ok(prodMem?.tags?.includes("r-prod-1"));
    }

    // 3. Verify full details contain stories, metrics, out_of_scope, agile_plan, premortem
    const fullRes = await client.callTool({
      name: "search",
      arguments: {
        target: "memory",
        query: "Billing Product Brief",
        detail_level: "full",
        workspace_root: ws,
      },
    });
    const fullPayload = JSON.parse(String((fullRes.content[0] as { text?: string }).text)) as {
      hits: Array<{ title: string; details?: string }>;
    };
    const hit = fullPayload.hits.find((h) => h.title === "Billing Product Brief");
    assert.ok(hit?.details?.includes("US-1 Generate invoice PDF (P0/core)"));
    assert.ok(hit?.details?.includes("metrics:"));
    assert.ok(hit?.details?.includes("out_of_scope:"));
    assert.ok(hit?.details?.includes("agile_plan:"));
    assert.ok(hit?.details?.includes("premortem:"));
  } finally {
    await client.close();
  }
});

test("factory-arch-pass: typed structural_decision auto-capture on architecture template, arch-pass/arch-pass-agent context & required rules", async () => {
  const ws = makeTempDir("mcp2-arch-ws-");
  const dataDir = makeTempDir("mcp2-arch-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "architecture.md.eta"),
    "# <%= it.title %>\n\nMode: <%= it.mode %>\n",
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-arch-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "rule.upsert",
            rule_key: "r-arch-req",
            title: "Strict Module Boundaries",
            instruction: "Domain modules must not import infrastructure adapters directly.",
            enforcement: "required",
            applies_to_harnesses: ["aidlc"],
          },
          {
            op: "memory.upsert",
            kind: "context",
            title: "Brownfield codebase map",
            summary: "Existing Express API + Prisma PostgreSQL schema.",
          },
          { op: "design_system.configure", name: "Acme", slug: "acme" },
          {
            op: "design_system.upsert",
            system_slug: "acme",
            category: "color",
            title: "Brand Ink",
            tokens: { "color.ink": "#111827" },
          },
          {
            op: "doc.create",
            template: "architecture",
            path: "@docs/architecture.md",
            vars: {
              title: "Modular Monolith Architecture",
              mode: "brownfield",
              tech_stack: [
                { layer: "API", tech: "Fastify" },
                { layer: "DB", tech: "PostgreSQL" },
              ],
              components: [
                { name: "billing", owns: "invoices & ledger", delta: "new" },
                { name: "auth", owns: "JWT sessions", delta: "modified" },
              ],
              boundary_rules: ["billing -> auth via port interface only"],
              interfaces: ["POST /api/invoices"],
              data_models: ["invoices(id, tenant_id, total_cents)"],
              cookbook_patterns: ["outbox-pattern"],
              chosen_shape_rationale: "Minimal operational overhead for single team.",
              last_run: "r-arch-1",
            },
          },
        ],
      },
    });
    assert.notEqual(execRes.isError, true);
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; captured_memory_ids?: string[] }>;
    };
    const docCreateRes = execPayload.results.find((r) => r.op === "doc.create");
    assert.equal(docCreateRes?.captured_memory_ids?.length, 1);

    for (const stage of ["arch-pass", "arch-pass-agent"] as const) {
      const res = await client.callTool({
        name: "search",
        arguments: {
          target: "stage_bundle",
          stage,
          ui: true,
          query: "completely unrelated keywords",
          workspace_root: ws,
        },
      });
      const bundle = JSON.parse(String((res.content[0] as { text?: string }).text)) as {
        stage: string;
        global_rules: Array<{ rule_key: string }>;
        active_decisions: Array<{ kind: string; title: string; tags?: string[] }>;
        design_tokens: unknown[];
      };
      assert.equal(bundle.stage, stage);
      assert.ok(bundle.global_rules.some((r) => r.rule_key === "r-arch-req"));
      assert.equal(bundle.design_tokens.length, 0);
      assert.ok(bundle.active_decisions.some((d) => d.kind === "context" && d.title === "Brownfield codebase map"));
      const archMem = bundle.active_decisions.find((d) => d.title === "Modular Monolith Architecture");
      assert.ok(archMem);
      assert.equal(archMem?.kind, "structural_decision");
      assert.ok(archMem?.tags?.includes("architecture"));
      assert.ok(archMem?.tags?.includes("brownfield"));
      assert.ok(archMem?.tags?.includes("r-arch-1"));
    }

    const fullRes = await client.callTool({
      name: "search",
      arguments: {
        target: "memory",
        query: "Modular Monolith Architecture",
        detail_level: "full",
        workspace_root: ws,
      },
    });
    const fullPayload = JSON.parse(String((fullRes.content[0] as { text?: string }).text)) as {
      hits: Array<{ title: string; details?: string }>;
    };
    const hit = fullPayload.hits.find((h) => h.title === "Modular Monolith Architecture");
    assert.ok(hit?.details?.includes("API: Fastify"));
    assert.ok(hit?.details?.includes("billing (invoices & ledger / new)"));
    assert.ok(hit?.details?.includes("boundary_rules:"));
    assert.ok(hit?.details?.includes("interfaces:"));
    assert.ok(hit?.details?.includes("data_models:"));
    assert.ok(hit?.details?.includes("cookbook_patterns:"));
    assert.ok(hit?.details?.includes("chosen_shape_rationale:"));
  } finally {
    await client.close();
  }
});

test("factory-plan: compact context auto-capture on plan-index & unit-plan, workflow-planner/unit-decomposer aliases & required rules", async () => {
  const ws = makeTempDir("mcp2-plan-ws-");
  const dataDir = makeTempDir("mcp2-plan-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "plan-index.md.eta"),
    "# Plan <%= it.run_id %>\nMode: <%= it.mode %>\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "core", "templates", "unit-plan.md.eta"),
    "# Unit <%= it.unit %>\n- [ ] Task 1\n",
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-plan-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "rule.upsert",
            rule_key: "r-plan-req",
            title: "Wave Dependency Verification",
            instruction: "Each unit plan must list explicit file ownership and interfaces.",
            enforcement: "required",
            applies_to_harnesses: ["aidlc"],
          },
          {
            op: "memory.upsert",
            kind: "business_decision",
            title: "Product Checkout Goal",
            summary: "Zero-downtime checkout migration.",
          },
          { op: "design_system.configure", name: "Acme", slug: "acme" },
          {
            op: "design_system.upsert",
            system_slug: "acme",
            category: "color",
            title: "Brand Slate",
            tokens: { "color.slate": "#334155" },
          },
          {
            op: "doc.create",
            template: "plan-index",
            path: "@docs/runs/r-plan-1/plan/index.md",
            vars: {
              run_id: "r-plan-1",
              mode: "greenfield",
              wave_count: 2,
              max_parallel: 3,
              orchestration_mode: "swarm",
              units: [
                { name: "auth", wave: 1, model_role: "coder", size: "M" },
                { name: "billing", wave: 2, model_role: "coder", size: "L" },
              ],
              global_constraints: ["No breaking DB migrations"],
              review_focus: ["Auth token rotation"],
            },
          },
          {
            op: "doc.create",
            template: "unit-plan",
            path: "@docs/runs/r-plan-1/plan/auth.plan.md",
            vars: {
              run_id: "r-plan-1",
              unit: "auth",
              wave: 1,
              model_role: "coder",
              size: "M",
              orchestration: "swarm",
              files: ["src/auth/jwt.ts", "src/auth/session.ts"],
              interfaces: ["AuthService.issueToken"],
              tasks: [
                { id: "T1", title: "Implement JWT signer" },
                { id: "T2", title: "Add refresh token rotation" },
              ],
            },
          },
        ],
      },
    });
    assert.notEqual(execRes.isError, true);
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; path?: string; captured_memory_ids?: string[] }>;
    };
    const docCreates = execPayload.results.filter((r) => r.op === "doc.create");
    assert.equal(docCreates.length, 2);
    assert.equal(docCreates[0]?.captured_memory_ids?.length, 1);
    assert.equal(docCreates[1]?.captured_memory_ids?.length, 1);

    for (const stage of ["workflow-planner", "unit-decomposer"] as const) {
      const res = await client.callTool({
        name: "search",
        arguments: {
          target: "stage_bundle",
          stage,
          ui: true,
          query: "completely unrelated keywords",
          workspace_root: ws,
        },
      });
      const bundle = JSON.parse(String((res.content[0] as { text?: string }).text)) as {
        stage: string;
        global_rules: Array<{ rule_key: string }>;
        active_decisions: Array<{ kind: string; title: string; tags?: string[] }>;
        design_tokens: unknown[];
      };
      assert.equal(bundle.stage, stage);
      assert.ok(bundle.global_rules.some((r) => r.rule_key === "r-plan-req"));
      assert.equal(bundle.design_tokens.length, 0);
      assert.ok(
        bundle.active_decisions.some(
          (d) => d.kind === "business_decision" && d.title === "Product Checkout Goal"
        )
      );
      const idxMem = bundle.active_decisions.find((d) => d.tags?.includes("plan_index"));
      assert.ok(idxMem);
      assert.equal(idxMem?.kind, "context");
      assert.ok(idxMem?.tags?.includes("r-plan-1"));

      const unitMem = bundle.active_decisions.find((d) => d.tags?.includes("unit_plan"));
      assert.ok(unitMem);
      assert.equal(unitMem?.kind, "context");
      assert.ok(unitMem?.tags?.includes("auth"));
    }

    const fullUnitRes = await client.callTool({
      name: "search",
      arguments: {
        target: "memory",
        query: "Unit Plan auth",
        detail_level: "full",
        workspace_root: ws,
      },
    });
    const fullUnitPayload = JSON.parse(
      String((fullUnitRes.content[0] as { text?: string }).text)
    ) as { hits: Array<{ title: string; details?: string }> };
    const unitHit = fullUnitPayload.hits.find((h) => h.title === "Unit Plan: auth");
    assert.ok(unitHit?.details?.includes("src/auth/jwt.ts"));
    assert.ok(unitHit?.details?.includes("AuthService.issueToken"));
    assert.ok(unitHit?.details?.includes("Implement JWT signer"));
    assert.ok((unitHit?.details?.length ?? 0) <= 1500);
  } finally {
    await client.close();
  }
});

test("factory-build: compact qa-report auto-capture, implementer/task-reviewer/fix-escalation aliases, required rules & UI gating", async () => {
  const ws = makeTempDir("mcp2-build-ws-");
  const dataDir = makeTempDir("mcp2-build-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "qa-report.md.eta"),
    "# QA <%= it.unit %>\nStatus: <%= it.qa_status %>\n",
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-build-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "rule.upsert",
            rule_key: "r-build-req",
            title: "No Unhandled Rejections",
            instruction: "Wrap async handlers and validate inputs at boundaries.",
            enforcement: "required",
            applies_to_harnesses: ["aidlc"],
          },
          {
            op: "memory.upsert",
            kind: "convention",
            title: "ESM .js imports",
            summary: "Always use .js extensions in relative TypeScript imports.",
          },
          { op: "design_system.configure", name: "Acme", slug: "acme" },
          {
            op: "design_system.upsert",
            system_slug: "acme",
            category: "color",
            title: "Build Primary",
            tokens: { "color.primary": "#2563EB" },
          },
          {
            op: "doc.create",
            template: "qa-report",
            path: "@docs/runs/r-bld-1/qa/auth.md",
            vars: {
              run_id: "r-bld-1",
              unit: "auth",
              qa_status: "fail",
              static_status: "pass",
              trivy_status: "pass",
              checks: [
                { name: "typecheck", result: "pass" },
                { name: "unit-tests", result: "fail" },
              ],
              repro_commands: ["npm test -- --test-name-pattern=auth"],
            },
          },
        ],
      },
    });
    assert.notEqual(execRes.isError, true);
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; captured_memory_ids?: string[] }>;
    };
    const qaCreate = execPayload.results.find((r) => r.op === "doc.create");
    assert.equal(qaCreate?.captured_memory_ids?.length, 1);

    // 1. implementer, task-reviewer, code-generator: required rules + convention + design_tokens when ui=true
    for (const stage of ["implementer", "task-reviewer", "code-generator"] as const) {
      const res = await client.callTool({
        name: "search",
        arguments: {
          target: "stage_bundle",
          stage,
          ui: true,
          query: "Primary",
          workspace_root: ws,
        },
      });
      const bundle = JSON.parse(String((res.content[0] as { text?: string }).text)) as {
        stage: string;
        global_rules: Array<{ rule_key: string }>;
        active_decisions: Array<{ kind: string; title: string }>;
        design_tokens: Array<{ title: string }>;
      };
      assert.equal(bundle.stage, stage);
      assert.ok(bundle.global_rules.some((r) => r.rule_key === "r-build-req"));
      assert.ok(bundle.design_tokens.some((d) => d.title === "Build Primary"));
    }

    // 1b. implementer with unit="auth" (non-matching token name) still gets design_tokens via query="" fallback
    const implFallbackRes = await client.callTool({
      name: "search",
      arguments: {
        target: "stage_bundle",
        stage: "implementer",
        unit: "auth",
        ui: true,
        workspace_root: ws,
      },
    });
    const implFallbackBundle = JSON.parse(
      String((implFallbackRes.content[0] as { text?: string }).text)
    ) as { design_tokens: Array<{ title: string }> };
    assert.ok(implFallbackBundle.design_tokens.some((d) => d.title === "Build Primary"));

    // 2. fix-escalation & build-test-agent: required rules, qa-report context, and build-test-agent keeps design_tokens=[]
    const btRes = await client.callTool({
      name: "search",
      arguments: {
        target: "stage_bundle",
        stage: "build-test-agent",
        ui: true,
        query: "completely unrelated keywords",
        workspace_root: ws,
      },
    });
    const btBundle = JSON.parse(String((btRes.content[0] as { text?: string }).text)) as {
      global_rules: Array<{ rule_key: string }>;
      active_decisions: Array<{ kind: string; tags?: string[] }>;
      design_tokens: unknown[];
    };
    assert.ok(btBundle.global_rules.some((r) => r.rule_key === "r-build-req"));
    assert.equal(btBundle.design_tokens.length, 0);
    assert.ok(btBundle.active_decisions.some((d) => d.tags?.includes("qa_report")));

    const escRes = await client.callTool({
      name: "search",
      arguments: {
        target: "stage_bundle",
        stage: "fix-escalation",
        query: "completely unrelated keywords",
        workspace_root: ws,
      },
    });
    const escBundle = JSON.parse(String((escRes.content[0] as { text?: string }).text)) as {
      stage: string;
      global_rules: Array<{ rule_key: string }>;
      active_decisions: Array<{ kind: string; title: string }>;
    };
    assert.equal(escBundle.stage, "fix-escalation");
    assert.ok(escBundle.global_rules.some((r) => r.rule_key === "r-build-req"));
    assert.ok(escBundle.active_decisions.some((d) => d.kind === "convention"));

    // 3. Verify full QA Report details
    const qaFull = JSON.parse(
      String(
        (
          (
            await client.callTool({
              name: "search",
              arguments: { target: "memory", query: "QA Report auth", detail_level: "full", workspace_root: ws },
            })
          ).content[0] as { text?: string }
        ).text
      )
    ) as { hits: Array<{ title: string; details?: string }> };
    const qaHit = qaFull.hits.find((h) => h.title === "QA Report: auth");
    assert.ok(qaHit?.details?.includes("typecheck:pass"));
    assert.ok(qaHit?.details?.includes("unit-tests:fail"));
    assert.ok(qaHit?.details?.includes("repro_commands:"));
    assert.ok((qaHit?.details?.length ?? 0) <= 1500);
  } finally {
    await client.close();
  }
});

test("factory-review & factory-ship: compact review-issues/changelog auto-capture, reviewer-* & ship-agent stage_bundle + UI gating", async () => {
  const ws = makeTempDir("mcp2-revship-ws-");
  const dataDir = makeTempDir("mcp2-revship-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "review-issues.md.eta"),
    "# Review <%= it.run_id %> (<%= it.verdict %>)\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "core", "templates", "changelog.md.eta"),
    "## [<%= it.release_version %>] - <%= it.date %>\n",
    "utf8"
  );
  fs.writeFileSync(path.join(ws, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n", "utf8");

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-revship-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "rule.upsert",
            rule_key: "r-revship-req",
            title: "Verify Security & Changelog",
            instruction: "Reviewers and ship-agent must verify required checks.",
            enforcement: "required",
            applies_to_harnesses: ["aidlc"],
          },
          {
            op: "memory.upsert",
            kind: "business_decision",
            title: "Release SLA",
            summary: "Zero P0 issues before release.",
          },
          { op: "design_system.configure", name: "Acme", slug: "acme" },
          {
            op: "design_system.upsert",
            system_slug: "acme",
            category: "color",
            title: "Ship Primary",
            tokens: { "color.primary": "#2563EB" },
          },
          {
            op: "doc.create",
            template: "review-issues",
            path: "@docs/runs/r-rev-1/review/issues.md",
            vars: {
              run_id: "r-rev-1",
              verdict: "PASS_WITH_WARNINGS",
              reviewers: [
                {
                  name: "reviewer-security",
                  findings: [
                    {
                      severity: "P1",
                      unit: "auth",
                      file: "src/auth.ts",
                      line: 42,
                      recommendation: "Enforce audience claim in JWT verify",
                    },
                  ],
                },
                {
                  name: "reviewer-performance",
                  findings: [
                    {
                      severity: "P2",
                      unit: "billing",
                      file: "src/ledger.ts",
                      line: 18,
                      recommendation: "Batch SQLite inserts inside transaction",
                    },
                  ],
                },
              ],
              unverified: ["edge-cache"],
            },
          },
          {
            op: "md.section",
            path: "CHANGELOG.md",
            section: "[1.0.0] - 2026-12-07",
            template: "changelog",
            vars: {
              release_version: "1.0.0",
              date: "2026-12-07",
              added: ["Multi-tenant invoicing"],
              changed: ["Faster search bundle"],
              fixed: ["JWT audience validation"],
              removed: ["Legacy v1 adapter"],
              adrs: ["ADR-0001"],
            },
            mode: "upsert",
            level: 2,
          },
        ],
      },
    });
    assert.notEqual(execRes.isError, true);
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; captured_memory_ids?: string[] }>;
    };
    const revCreate = execPayload.results.find((r) => r.op === "doc.create");
    const chgPatch = execPayload.results.find((r) => r.op === "md.section");
    assert.equal(revCreate?.captured_memory_ids?.length, 1);
    assert.equal(chgPatch?.captured_memory_ids?.length, 1);

    // 1. reviewer-code (with ui=true) gets required rules, business_decision, review context & design_tokens
    const codeRevBundle = JSON.parse(
      String(
        (
          (
            await client.callTool({
              name: "search",
              arguments: {
                target: "stage_bundle",
                stage: "reviewer-code",
                ui: true,
                query: "completely unrelated keywords",
                workspace_root: ws,
              },
            })
          ).content[0] as { text?: string }
        ).text
      )
    ) as {
      stage: string;
      global_rules: Array<{ rule_key: string }>;
      active_decisions: Array<{ kind: string; title: string }>;
      design_tokens: Array<{ title: string }>;
    };
    assert.equal(codeRevBundle.stage, "reviewer-code");
    assert.ok(codeRevBundle.global_rules.some((r) => r.rule_key === "r-revship-req"));
    assert.ok(codeRevBundle.active_decisions.some((d) => d.kind === "business_decision"));
    assert.ok(codeRevBundle.active_decisions.some((d) => d.title === "Review r-rev-1: PASS_WITH_WARNINGS"));
    assert.ok(codeRevBundle.design_tokens.some((d) => d.title === "Ship Primary"));

    // 2. reviewer-security & ship-agent (even with ui=true) get required rules & context, but keep design_tokens=[]
    for (const stage of ["reviewer-security", "ship-agent"] as const) {
      const bundle = JSON.parse(
        String(
          (
            (
              await client.callTool({
                name: "search",
                arguments: {
                  target: "stage_bundle",
                  stage,
                  ui: true,
                  query: "completely unrelated keywords",
                  workspace_root: ws,
                },
              })
            ).content[0] as { text?: string }
          ).text
        )
      ) as {
        stage: string;
        global_rules: Array<{ rule_key: string }>;
        active_decisions: Array<{ kind: string; title: string }>;
        design_tokens: unknown[];
      };
      assert.equal(bundle.stage, stage);
      assert.ok(bundle.global_rules.some((r) => r.rule_key === "r-revship-req"));
      assert.equal(bundle.design_tokens.length, 0);
      assert.ok(bundle.active_decisions.some((d) => d.kind === "context"));
    }

    // 3. Verify compact details on review-issues & changelog entries
    const revFull = JSON.parse(
      String(
        (
          (
            await client.callTool({
              name: "search",
              arguments: { target: "memory", query: "Review r-rev-1", detail_level: "full", workspace_root: ws },
            })
          ).content[0] as { text?: string }
        ).text
      )
    ) as { hits: Array<{ title: string; details?: string }> };
    const revHit = revFull.hits.find((h) => h.title === "Review r-rev-1: PASS_WITH_WARNINGS");
    assert.ok(revHit?.details?.includes("P0=0 P1=1 P2=1 P3=0"));
    assert.ok(revHit?.details?.includes("[P1] auth src/auth.ts:42"));
    assert.ok((revHit?.details?.length ?? 0) <= 1800);

    const chgFull = JSON.parse(
      String(
        (
          (
            await client.callTool({
              name: "search",
              arguments: { target: "memory", query: "Changelog 1.0.0", detail_level: "full", workspace_root: ws },
            })
          ).content[0] as { text?: string }
        ).text
      )
    ) as { hits: Array<{ title: string; details?: string }> };
    const chgHit = chgFull.hits.find((h) => h.title === "Changelog 1.0.0");
    assert.ok(chgHit?.details?.includes("Multi-tenant invoicing"));
    assert.ok(chgHit?.details?.includes("ADR-0001"));
    assert.ok((chgHit?.details?.length ?? 0) <= 1500);
  } finally {
    await client.close();
  }
});

test("factory-design-pass: compact design auto-capture, design-pass-agent/application-designer aliases, required rules & automatic design_tokens", async () => {
  const ws = makeTempDir("mcp2-design-ws-");
  const dataDir = makeTempDir("mcp2-design-data-");
  const dbPath = path.join(dataDir, "memory.db");
  fs.mkdirSync(path.join(ws, ".factory", "config"), { recursive: true });
  fs.mkdirSync(path.join(ws, "core", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".factory", "config", "mcp.yaml"), "profiles: {}\n", "utf8");
  fs.writeFileSync(
    path.join(ws, "core", "templates", "design.md.eta"),
    "# Design: <%= it.title %>\nMode: <%= it.mode %>\n",
    "utf8"
  );

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "hv2-design-e2e", version: "0.3.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });
  await client.connect(transport);
  try {
    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        workspace_root: ws,
        ops: [
          {
            op: "rule.upsert",
            rule_key: "r-design-req",
            title: "WCAG AA Contrast",
            instruction: "All interactive components must meet WCAG 2.2 AA contrast.",
            enforcement: "required",
            applies_to_harnesses: ["aidlc"],
          },
          {
            op: "memory.upsert",
            kind: "context",
            title: "Product flows context",
            summary: "Onboarding + Billing Portal.",
          },
          { op: "design_system.configure", name: "Acme", slug: "acme" },
          {
            op: "design_system.upsert",
            system_slug: "acme",
            category: "color",
            title: "Design Surface Token",
            tokens: { "color.surface": "#F8FAFC" },
          },
          {
            op: "doc.create",
            template: "design",
            path: "@docs/design.md",
            vars: {
              title: "Billing Portal UI",
              mode: "greenfield",
              ui: true,
              ds_system_slug: "acme",
              flows: [
                { id: "F1", name: "Invoice Checkout" },
                { id: "F2", name: "Subscription Settings" },
              ],
              screens: [
                { name: "CheckoutView", type: "page" },
                { name: "CardModal", type: "modal" },
              ],
              ds_mappings: [
                { component: "PrimaryButton", primitive: "Button/Primary" },
                { component: "InvoiceTable", ds_ref: "DataGrid/Compact" },
              ],
              a11y: ["WCAG 2.2 AA focus rings", "Keyboard navigation"],
              last_run: "r-des-1",
            },
          },
        ],
      },
    });
    assert.notEqual(execRes.isError, true);
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; captured_memory_ids?: string[] }>;
    };
    const desCreate = execPayload.results.find((r) => r.op === "doc.create");
    assert.equal(desCreate?.captured_memory_ids?.length, 1);

    // stage_bundle(stage="design-pass-agent" | "application-designer") with ui omitted still returns design_tokens + required rules + context + structural_decision
    for (const stage of ["design-pass-agent", "application-designer"] as const) {
      const bundle = JSON.parse(
        String(
          (
            (
              await client.callTool({
                name: "search",
                arguments: {
                  target: "stage_bundle",
                  stage,
                  query: "completely unrelated keywords",
                  workspace_root: ws,
                },
              })
            ).content[0] as { text?: string }
          ).text
        )
      ) as {
        stage: string;
        global_rules: Array<{ rule_key: string }>;
        active_decisions: Array<{ kind: string; title: string; tags?: string[] }>;
        design_tokens: Array<{ title: string }>;
      };
      assert.equal(bundle.stage, stage);
      assert.ok(bundle.global_rules.some((r) => r.rule_key === "r-design-req"));
      assert.ok(bundle.design_tokens.some((d) => d.title === "Design Surface Token"));
      assert.ok(bundle.active_decisions.some((d) => d.kind === "context"));
      const desMem = bundle.active_decisions.find((d) => d.title === "Design: Billing Portal UI");
      assert.ok(desMem);
      assert.equal(desMem?.kind, "structural_decision");
      assert.ok(desMem?.tags?.includes("design"));
      assert.ok(desMem?.tags?.includes("ui"));
      assert.ok(desMem?.tags?.includes("r-des-1"));
    }

    const fullDes = JSON.parse(
      String(
        (
          (
            await client.callTool({
              name: "search",
              arguments: { target: "memory", query: "Design Billing Portal UI", detail_level: "full", workspace_root: ws },
            })
          ).content[0] as { text?: string }
        ).text
      )
    ) as { hits: Array<{ title: string; details?: string }> };
    const desHit = fullDes.hits.find((h) => h.title === "Design: Billing Portal UI");
    assert.ok(desHit?.details?.includes("F1:Invoice Checkout"));
    assert.ok(desHit?.details?.includes("CheckoutView (page)"));
    assert.ok(desHit?.details?.includes("PrimaryButton->Button/Primary"));
    assert.ok(desHit?.details?.includes("InvoiceTable->DataGrid/Compact"));
    assert.ok(desHit?.details?.includes("a11y:"));
    assert.ok((desHit?.details?.length ?? 0) <= 1800);
  } finally {
    await client.close();
  }
});
