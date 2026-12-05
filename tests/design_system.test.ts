/** Unit and integration tests for Team Design System RAG store, schema v6 migration, and mcp2-design CLI. */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

import { loadSettings } from "../src/config.js";
import { designCliMain } from "../src/design_cli.js";
import { Database, SCHEMA_VERSION } from "../src/memory_engine/db.js";
import { DesignSystemStore } from "../src/memory_engine/design_system.js";
import {
  parseFigmaTarget,
  syncDesignSystemFromMcp,
} from "../src/memory_engine/figma_mcp_sync.js";
import { describeKnowledgeSchema } from "../src/memory_engine/schema_info.js";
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

test("DesignSystemStore manages entries, FTS5/vector RAG search, links, export/import, and delete", async () => {
  const dir = makeTempDir("mcp2-ds-store-");
  const dbPath = path.join(dir, "knowledge.db");
  const settings = loadSettings({ dbPath });
  const ctx = await createContext(settings);

  try {
    assert.equal(ctx.designSystem.getCatalogSummary().configured, false);

    const cfg = ctx.designSystem.configureSystem({
      slug: "acme-ui",
      name: "Acme Design System",
      version: "2.1.0",
      ownerTeam: "Product Design",
      description: "Sistema de diseño compartido entre Diseño y Frontend",
      principles: ["Accesibilidad WCAG AA primero", "Jerarquía visual clara"],
    });
    assert.equal(cfg.slug, "acme-ui");
    assert.equal(cfg.version, "2.1.0");
    assert.equal(cfg.action, "created");

    const colorRes = ctx.designSystem.upsertEntry({
      systemSlug: "acme-ui",
      category: "colores",
      title: "Paleta Brand Primary",
      summary: "Azul corporativo principal #2563EB para acciones primarias y enlaces clave.",
      content: "Usar brand.primary solo en una acción principal por vista y mantener contraste >= 4.5:1.",
      tokens: {
        "color.brand.primary": "#2563EB",
        "color.brand.primaryHover": "#1D4ED8",
        "color.onBrand": "#FFFFFF",
      },
      dos: ["Usar #2563EB en botones CTA principales"],
      donts: ["No usar brand.primary para textos de error destructivo"],
      tags: ["color", "brand", "contraste"],
      sourceRef: "figma://acme-ui/colors",
    });
    assert.equal(colorRes.category, "color");
    assert.equal(colorRes.action, "created");
    assert.ok(colorRes.id.startsWith("dsx_"));

    const typoRes = ctx.designSystem.upsertEntry({
      systemSlug: "acme-ui",
      category: "typography",
      title: "Escala Tipográfica Headings",
      summary: "Inter para UI y encabezados H1 32px / H2 24px con peso 600.",
      tokens: {
        "font.family.sans": "Inter, system-ui, sans-serif",
        "font.h1.size": "32px",
        "font.h2.size": "24px",
      },
      tags: ["typography", "inter", "headings"],
    });
    assert.equal(typoRes.category, "typography");

    const btnRes = ctx.designSystem.upsertEntry({
      systemSlug: "acme-ui",
      category: "component",
      title: "Botón Primario (Button Primary)",
      summary: "Altura 40px, padding horizontal 16px, radio 8px y foco visible 2px.",
      content: "El botón primario nunca debe coexistir con otro botón sólido en el mismo bloque.",
      tokens: {
        "button.primary.height": "40px",
        "button.primary.radius": "8px",
        "button.primary.bg": "{color.brand.primary}",
      },
      dos: ["Etiqueta con verbo de acción claro", "Incluir estado disabled y focus-visible"],
      donts: ["No truncar etiquetas en dos líneas"],
      tags: ["button", "cta", "a11y"],
    });
    assert.equal(btnRes.action, "created");

    // Re-upserting same category + title updates in place instead of duplicating
    const btnUpdate = ctx.designSystem.upsertEntry({
      systemSlug: "acme-ui",
      category: "component",
      title: "Botón Primario (Button Primary)",
      summary: "Altura 40px, padding horizontal 16px, radio 8px, contraste AA y foco visible.",
      tags: ["component", "focus"],
    });
    assert.equal(btnUpdate.id, btnRes.id);
    assert.equal(btnUpdate.action, "updated");

    const summary = ctx.designSystem.getCatalogSummary("acme-ui");
    assert.equal(summary.configured, true);
    assert.equal(summary.total_entries, 3);

    // Link Design System entry <-> project memory and global rule
    const memRes = ctx.memory.upsert({
      kind: "structural_decision",
      title: "Checkout adopta tokens de Acme Design System",
      summary: "Todos los botones de confirmación en checkout deben seguir Botón Primario.",
      tags: ["checkout", "ui"],
    });
    const ruleRes = ctx.rules.upsert({
      ruleKey: "ui-wcag-aa",
      category: "coding",
      title: "Contraste mínimo WCAG AA",
      instruction: "Todo botón e texto interactivo debe superar ratio 4.5:1.",
      enforcement: "required",
    });
    ctx.memory.link(memRes.id, btnRes.id, "relates_to");
    ctx.memory.link(btnRes.id, ruleRes.id, "enforced_by");

    // 1. FTS5 search with detail_level="full" & include_links=true
    const ftsRes = ctx.searchEngine.search({
      target: "design_system",
      query: "botón primario",
      detailLevel: "full",
      includeLinks: true,
      mode: "fts",
      limit: 5,
    }) as {
      hits: Array<Record<string, unknown>>;
      active_system?: Record<string, unknown>;
    };
    assert.ok(ftsRes.hits.length >= 1);
    assert.equal(ftsRes.hits[0]?.id, btnRes.id);
    assert.ok(ftsRes.hits[0]?.tokens);
    assert.ok(Array.isArray(ftsRes.hits[0]?.links));
    assert.equal((ftsRes.hits[0]?.links as unknown[]).length, 2);

    // 2. Vector-only & hybrid RAG search
    const vecRes = ctx.searchEngine.search({
      target: "design_system",
      query: "color azul brand primary #2563EB",
      detailLevel: "compact",
      mode: "vector",
      limit: 5,
    });
    assert.ok(vecRes.hits.some((h) => h.id === colorRes.id));

    const allRes = ctx.searchEngine.search({
      target: "all",
      query: "Botón Primario",
      detailLevel: "compact",
      limit: 10,
    });
    assert.ok(allRes.hits.some((h) => h.id === btnRes.id && h.source === "design_system"));
    assert.ok(allRes.hits.some((h) => h.id === memRes.id && h.source === "memory"));

    // List entries with links verified
    const listed = ctx.designSystem.listEntries({
      systemSlug: "acme-ui",
      detailLevel: "full",
      includeLinks: true,
    });
    assert.equal(listed.length, 3);
    assert.ok(listed.some((item) => item.id === btnRes.id && Array.isArray(item.links)));

    // Schema description exposes v6 tables and dsx_* prefix
    const schemaJson = JSON.stringify(describeKnowledgeSchema(ctx.db));
    assert.ok(schemaJson.includes("design_systems"));
    assert.ok(schemaJson.includes("design_system_entries"));
    assert.ok(schemaJson.includes("dsx_*"));

    // Export YAML & Markdown bundles
    const yamlBundle = ctx.designSystem.exportBundle({ systemSlug: "acme-ui", fmt: "yaml" });
    assert.equal(yamlBundle.fmt, "yaml");
    assert.equal(yamlBundle.entries_count, 3);
    assert.ok(yamlBundle.content.includes("kind: design_system_pack"));
    assert.ok(yamlBundle.content.includes("Acme Design System"));

    const mdBundle = ctx.designSystem.exportBundle({ systemSlug: "acme-ui", fmt: "md" });
    assert.equal(mdBundle.fmt, "md");
    assert.ok(mdBundle.content.includes("# Acme Design System (v2.1.0)"));
    assert.ok(mdBundle.content.includes("| color.brand.primary | #2563EB |"));

    // Re-import portable YAML pack into a separate DB (Design -> Dev handoff)
    const devDbPath = path.join(dir, "dev_knowledge.db");
    const devCtx = await createContext(loadSettings({ dbPath: devDbPath }));
    try {
      const imported = devCtx.designSystem.importContent(yamlBundle.content, {
        sourceName: "design-system.yaml",
      });
      assert.equal(imported.format_detected, "design_system_pack");
      assert.equal(imported.system_slug, "acme-ui");
      assert.equal(imported.created, 3);

      const devSearch = devCtx.searchEngine.search({
        target: "design_system",
        query: "2563EB brand primary",
        detailLevel: "full",
        limit: 3,
      });
      const devHit = devSearch.hits[0] as
        | { title?: string; tokens?: Record<string, unknown> }
        | undefined;
      assert.equal(devHit?.title, "Paleta Brand Primary");
      assert.equal(devHit?.tokens?.["color.brand.primary"], "#2563EB");
    } finally {
      devCtx.db.close();
    }

    // Delete single entry then full system
    const delSingle = ctx.designSystem.deleteTarget({ id: typoRes.id });
    assert.equal(delSingle.deleted, 1);
    assert.equal(ctx.designSystem.getCatalogSummary("acme-ui").total_entries, 2);

    const delSystem = ctx.designSystem.deleteTarget({ systemSlug: "acme-ui" });
    assert.equal(delSystem.deleted, 3); // 2 remaining entries + 1 system row
    assert.equal(ctx.designSystem.getCatalogSummary().configured, false);
  } finally {
    ctx.db.close();
  }
});

test("DesignSystemStore.importContent auto-detects Figma/W3C JSON tokens and Markdown guides", async () => {
  const dir = makeTempDir("mcp2-ds-import-");
  const ctx = await createContext(loadSettings({ dbPath: path.join(dir, "knowledge.db") }));

  try {
    // 1. W3C / Figma Design Tokens JSON
    const figmaTokens = JSON.stringify({
      color: {
        brand: {
          primary: { $value: "#0F766E", $type: "color" },
          accent: { $value: "#F59E0B", $type: "color" },
        },
        surface: {
          canvas: { $value: "#F8FAFC", $type: "color" },
        },
      },
      typography: {
        body: {
          size: { $value: "16px", $type: "dimension" },
          family: { $value: "Plus Jakarta Sans", $type: "fontFamily" },
        },
      },
    });

    const jsonRes = ctx.designSystem.importContent(figmaTokens, {
      sourceName: "figma-tokens.json",
      systemSlug: "nova-ui",
      name: "Nova UI",
      version: "3.0.0",
      ownerTeam: "Design Ops",
    });
    assert.equal(jsonRes.format_detected, "design_tokens_json");
    assert.equal(jsonRes.system_slug, "nova-ui");
    assert.equal(jsonRes.created, 2);

    const jsonHits = ctx.searchEngine.search({
      target: "design_system",
      query: "Plus Jakarta Sans",
      detailLevel: "full",
      limit: 5,
    });
    const firstJsonHit = jsonHits.hits[0] as
      | { category?: string; tokens?: Record<string, unknown> }
      | undefined;
    assert.equal(firstJsonHit?.category, "typography");
    assert.equal(firstJsonHit?.tokens?.["typography.body.family"], "Plus Jakarta Sans");

    // 2. Markdown guide with nested headings (no duplicate parent body)
    const mdGuide = [
      "# Orbit UI Guide",
      "",
      "## Colores Semánticos",
      "",
      "Usa verde esmeralda #10B981 exclusivamente para confirmaciones de éxito.",
      "",
      "### Estados de Alerta",
      "",
      "Los banners warning usan fondo ámbar suave #FEF3C7.",
      "",
      "## Accesibilidad Formularios",
      "",
      "Cada input debe tener label visible asociado y mensaje aria-describedby en error.",
    ].join("\n");

    const mdRes = ctx.designSystem.importContent(mdGuide, {
      sourceName: "design-guide.md",
      systemSlug: "orbit-ui",
    });
    assert.equal(mdRes.format_detected, "markdown_guide");
    assert.equal(mdRes.system_name, "Orbit UI Guide");
    assert.equal(mdRes.created, 3);

    const orbitEntries = ctx.designSystem.listEntries({
      systemSlug: "orbit-ui",
      detailLevel: "full",
    });
    const colorsParent = orbitEntries.find((e) => e.title === "Colores Semánticos");
    assert.ok(colorsParent);
    assert.ok(!String(colorsParent.content ?? "").includes("banners warning"));
  } finally {
    ctx.db.close();
  }
});

test("Database migrates schema v5 -> v6 preserving embeddings and allowing design_system_entries", () => {
  const dir = makeTempDir("mcp2-ds-mig-");
  const dbPath = path.join(dir, "legacy_v5.db");

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE schema_meta (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    INSERT INTO schema_meta (version, applied_at) VALUES (5, '2026-01-01T00:00:00Z');

    CREATE TABLE embeddings (
      entry_id TEXT NOT NULL,
      source_table TEXT NOT NULL CHECK (source_table IN ('memory_entries', 'code_knowledge')),
      model_name TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector_blob BLOB NOT NULL,
      content_hash TEXT NOT NULL,
      embedded_at TEXT NOT NULL,
      PRIMARY KEY (entry_id, model_name)
    );
    INSERT INTO embeddings (entry_id, source_table, model_name, dims, vector_blob, content_hash, embedded_at)
    VALUES ('mem_legacy_1', 'memory_entries', 'tfidf-hash-512-v1', 4, X'0000803F000000000000000000000000', 'abc123', '2026-01-01T00:00:00Z');
  `);
  legacy.close();

  const db = new Database(dbPath);
  try {
    const versionRow = db.conn
      .prepare("SELECT MAX(version) AS v FROM schema_meta")
      .get() as { v: number };
    assert.equal(versionRow.v, SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 6);

    const existingEmb = db.conn
      .prepare("SELECT entry_id, source_table, content_hash FROM embeddings WHERE entry_id = 'mem_legacy_1'")
      .get() as { entry_id: string; source_table: string; content_hash: string } | undefined;
    assert.equal(existingEmb?.source_table, "memory_entries");
    assert.equal(existingEmb?.content_hash, "abc123");

    const store = new DesignSystemStore(db);
    const created = store.upsertEntry({
      systemSlug: "migrated-ui",
      category: "color",
      title: "Surface Default",
      summary: "Fondo claro #FFFFFF",
    });

    const dsEmb = db.conn
      .prepare("SELECT source_table FROM embeddings WHERE entry_id = ?")
      .get(created.id) as { source_table: string } | undefined;
    assert.equal(dsEmb?.source_table, "design_system_entries");
  } finally {
    db.close();
  }
});

test("mcp2-design CLI handles --help, file/URL import, status, and Markdown export", async () => {
  const dir = makeTempDir("mcp2-ds-cli-");
  const dbPath = path.join(dir, "cli_design.db");
  const tokensPath = path.join(dir, "tokens.json");
  const outMdPath = path.join(dir, "exported-design.md");

  fs.writeFileSync(
    tokensPath,
    JSON.stringify({
      spacing: {
        sm: { $value: "8px", $type: "dimension" },
        md: { $value: "16px", $type: "dimension" },
      },
    }),
    "utf8"
  );

  const captureLogs = async (fn: () => Promise<number>): Promise<{ code: number; out: string }> => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((a) => String(a)).join(" "));
    };
    try {
      const code = await fn();
      return { code, out: lines.join("\n") };
    } finally {
      console.log = origLog;
    }
  };

  const helpRun = await captureLogs(() => designCliMain(["--help"]));
  assert.equal(helpRun.code, 0);
  assert.ok(helpRun.out.includes("mcp2-design <status|export|import|sync-figma>"));

  const fileImport = await captureLogs(() =>
    designCliMain(["import", tokensPath, "--db", dbPath, "--system", "cli-ui", "--name", "CLI UI"])
  );
  assert.equal(fileImport.code, 0);
  const fileJson = JSON.parse(fileImport.out) as { status: string; format_detected: string };
  assert.equal(fileJson.status, "ok");
  assert.equal(fileJson.format_detected, "design_tokens_json");

  // Loopback HTTP URL import of design_system_pack YAML
  const packYaml = [
    "kind: design_system_pack",
    "schema_version: 1",
    "system:",
    "  slug: remote-ui",
    "  name: Remote UI System",
    "  version: 1.4.0",
    "  owner_team: Core Design",
    "entries:",
    "  - category: accessibility",
    "    title: Foco de Teclado Global",
    "    summary: Outline 2px sólido con offset 2px en cualquier control interactivo.",
  ].join("\n");

  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/yaml; charset=utf-8" });
    res.end(packYaml);
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));

  try {
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    const url = `http://127.0.0.1:${addr.port}/design-system.yaml`;

    const urlImport = await captureLogs(() => designCliMain(["import", url, "--db", dbPath]));
    assert.equal(urlImport.code, 0);
    const urlJson = JSON.parse(urlImport.out) as {
      format_detected: string;
      system_slug: string;
      created: number;
    };
    assert.equal(urlJson.format_detected, "design_system_pack");
    assert.equal(urlJson.system_slug, "remote-ui");
    assert.equal(urlJson.created, 1);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  const statusRun = await captureLogs(() =>
    designCliMain(["status", "--db", dbPath, "--system", "remote-ui"])
  );
  assert.equal(statusRun.code, 0);
  const statusJson = JSON.parse(statusRun.out) as {
    configured: boolean;
    active_system: { slug: string; version: string };
    total_entries: number;
  };
  assert.equal(statusJson.configured, true);
  assert.equal(statusJson.active_system.slug, "remote-ui");
  assert.equal(statusJson.active_system.version, "1.4.0");
  assert.equal(statusJson.total_entries, 1);

  const exportRun = await captureLogs(() =>
    designCliMain(["export", outMdPath, "--db", dbPath, "--system", "remote-ui", "--fmt", "md"])
  );
  assert.equal(exportRun.code, 0);
  assert.ok(fs.existsSync(outMdPath));
  const exportedMd = fs.readFileSync(outMdPath, "utf8");
  assert.ok(exportedMd.includes("# Remote UI System (v1.4.0)"));
  assert.ok(exportedMd.includes("Foco de Teclado Global"));
});

test("syncDesignSystemFromMcp connects to Figma MCP HTTP endpoint, handles dedup re-sync, OAuth errors, and CLI sync-figma", async () => {
  // 1. parseFigmaTarget helper
  const parsedTarget = parseFigmaTarget(
    "https://www.figma.com/design/FIG99ABC/Aurora-Design-System?node-id=12-34"
  );
  assert.equal(parsedTarget.fileKey, "FIG99ABC");
  assert.equal(parsedTarget.fileTitle, "Aurora Design System");
  assert.equal(parsedTarget.nodeId, "12:34");

  const capturedCalls: Array<{ tool: string; nodeId?: string; auth?: string }> = [];
  const createMockFigmaMcp = () => {
    const srv = new McpServer({ name: "figma-desktop-mock", version: "1.0.0" });
    srv.registerTool(
      "get_variable_defs",
      {
        description: "Mock Figma get_variable_defs",
        inputSchema: z.object({ nodeId: z.string().optional() }),
      },
      async (args) => {
        capturedCalls.push({ tool: "get_variable_defs", nodeId: args.nodeId });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                nodeId: args.nodeId ?? "0:1",
                collections: [
                  {
                    name: "Aurora Core",
                    modes: {
                      Default: {
                        "color/brand/primary": "#6D28D9",
                        "color/surface/base": "#FFFFFF",
                        "spacing/md": "16px",
                      },
                    },
                  },
                ],
                usedVariables: [
                  {
                    type: "FLOAT",
                    field: "cornerRadius",
                    name: "radius/button",
                    resolvedValue: "10px",
                  },
                ],
              }),
            },
          ],
        };
      }
    );

    srv.registerTool(
      "get_design_context",
      {
        description: "Mock Figma get_design_context",
        inputSchema: z.object({ nodeId: z.string().optional() }),
      },
      async (args) => {
        capturedCalls.push({ tool: "get_design_context", nodeId: args.nodeId });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                nodeId: args.nodeId ?? "0:1",
                name: "PrimaryButton",
                type: "COMPONENT",
                layout: { display: "flex", gap: 8, padding: { left: 16, right: 16 } },
                styles: { backgroundColor: "var(--color-brand-primary)", borderRadius: "10px" },
                codeSnippet:
                  '<button className="rounded-[10px] bg-[var(--color-brand-primary)]">Continuar</button>',
              }),
            },
          ],
        };
      }
    );
    return srv;
  };

  const nodeHandler = toNodeHandler(createMcpHandler(() => createMockFigmaMcp()));
  const httpServer = http.createServer((req, res) => {
    if (req.url?.startsWith("/oauth-required")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    void nodeHandler(req, res);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));

  const dir = makeTempDir("mcp2-figma-sync-");
  try {
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");
    const figmaMcpUrl = `http://127.0.0.1:${addr.port}/mcp`;
    const figmaFileUrl =
      "https://www.figma.com/design/FIG99ABC/Aurora-Design-System?node-id=12-34";

    const ctx = await createContext(loadSettings({ dbPath: path.join(dir, "sync.db") }));
    try {
      // Reject non-loopback plain HTTP endpoints
      await assert.rejects(
        () =>
          syncDesignSystemFromMcp(ctx.designSystem, {
            mcpUrl: "http://evil-remote.example.com/mcp",
          }),
        /HTTPS \(or loopback HTTP/
      );

      // Helpful OAuth / Agente Puente error when remote returns 401
      await assert.rejects(
        () =>
          syncDesignSystemFromMcp(ctx.designSystem, {
            mcpUrl: `http://127.0.0.1:${addr.port}/oauth-required`,
          }),
        /Agente Puente|OAuth|401/i
      );

      // Sync from mock Figma MCP
      const firstSync = await syncDesignSystemFromMcp(ctx.designSystem, {
        mcpUrl: figmaMcpUrl,
        figmaUrl: figmaFileUrl,
        ownerTeam: "Design Platform",
      });
      assert.equal(firstSync.node_id, "12:34");
      assert.equal(firstSync.file_key, "FIG99ABC");
      assert.equal(firstSync.system_name, "Aurora Design System");
      assert.deepEqual(firstSync.tools_called, ["get_variable_defs", "get_design_context"]);
      assert.ok(firstSync.created >= 4);
      assert.equal(firstSync.updated, 0);
      assert.ok(capturedCalls.every((c) => c.nodeId === "12:34"));

      // RAG query retrieves synced Figma tokens and component context cleanly
      const ragSearch = ctx.searchEngine.search({
        target: "design_system",
        query: "PrimaryButton #6D28D9",
        detailLevel: "full",
        limit: 5,
      });
      assert.ok(ragSearch.hits.some((h) => h.title === "PrimaryButton"));
      const colorHit = ragSearch.hits.find((h) => h.category === "color") as
        | { tokens?: Record<string, unknown>; source_ref?: string }
        | undefined;
      assert.equal(colorHit?.tokens?.["color/brand/primary"], "#6D28D9");
      assert.equal(colorHit?.source_ref, figmaFileUrl);

      // Re-sync deduplicates cleanly (updated > 0, created === 0)
      const secondSync = await syncDesignSystemFromMcp(ctx.designSystem, {
        mcpUrl: figmaMcpUrl,
        figmaUrl: figmaFileUrl,
        systemSlug: firstSync.system_slug,
      });
      assert.equal(secondSync.created, 0);
      assert.ok(secondSync.updated >= 4);
    } finally {
      ctx.db.close();
    }

    // Also test CLI `mcp2-design sync-figma` end-to-end into a fresh DB
    const cliDb = path.join(dir, "cli_figma.db");
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(" "));
    try {
      const code = await designCliMain([
        "sync-figma",
        figmaFileUrl,
        "--mcp-url",
        figmaMcpUrl,
        "--db",
        cliDb,
        "--system",
        "aurora-cli",
      ]);
      assert.equal(code, 0);
    } finally {
      console.log = origLog;
    }

    const cliJson = JSON.parse(logs.join("\n")) as {
      status: string;
      op: string;
      system_slug: string;
      created: number;
    };
    assert.equal(cliJson.status, "ok");
    assert.equal(cliJson.op, "sync-figma");
    assert.equal(cliJson.system_slug, "aurora-cli");
    assert.ok(cliJson.created >= 4);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
