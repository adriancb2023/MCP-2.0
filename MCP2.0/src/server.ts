/** MCP 2.0 server factory (`mcp2-core`) using @modelcontextprotocol/server v2 + Skills. */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { z } from "zod";

import {
  bootstrapWorkspace,
  ensureProjectBootstrapped,
  scanWorkspaceStack,
} from "./bootstrap.js";
import { loadSettings, type Settings, type SettingsOverrides } from "./config.js";
import { patchMarkdownSection } from "./docs_engine/md_patcher.js";
import { TemplateEngine } from "./docs_engine/templates.js";
import { patchJsonFile, type PatchChange, patchYamlFile } from "./docs_engine/yaml_patcher.js";
import { AutoCapture } from "./memory_engine/auto_capture.js";
import { CodeKnowledgeBase } from "./memory_engine/code_kb.js";
import { Database } from "./memory_engine/db.js";
import { countPendingEmbeddings, queryVectorsLazily } from "./memory_engine/embedders.js";
import { MemoryExporter } from "./memory_engine/exporter.js";
import { HybridSearchEngine } from "./memory_engine/hybrid_search.js";
import { MemoryStore } from "./memory_engine/memory_store.js";

export const CAPABILITIES_CATALOG: Array<{ op: string; args: string }> = [
  { op: "doc.create", args: "template, path, vars, overwrite?" },
  { op: "yaml.patch", args: "path, changes[{action,key,value?,unique?}], validate_schema?" },
  { op: "md.section", args: "path, section, content, mode?, level?" },
  { op: "json.patch", args: "path, changes[{action,key,value?,unique?}], validate_schema?" },
  {
    op: "memory.upsert",
    args: "kind, title, summary, project_id?, details?, tags?, source_files?",
  },
  { op: "memory.supersede", args: "old_id, title, summary, kind?, tags?" },
  { op: "memory.link", args: "from_id, to_id, relation" },
  {
    op: "knowledge.record",
    args: "kind, title, solution, scope?, language?, framework?, severity?, symptom?, root_cause?, verified_with?, tags?",
  },
  { op: "knowledge.bump", args: "id" },
  { op: "memory.export_docs", args: "path, dataset?, project_id?, fmt?" },
  {
    op: "workspace.configure",
    args: "docs_dir?, managed_extensions?, auto_capture?, harness_profile?",
  },
  { op: "workspace.bootstrap", args: "harness?, project_id?, npx_package?" },
  { op: "knowledge.reindex_embeddings", args: "provider?, model?, force?, wait?" },
];

const HARNESS_SYNC_TARGETS = [
  ".cursor/rules/mcp2-memory.mdc",
  "CLAUDE.md",
  ".github/copilot-instructions.md",
  "AGENTS.md",
];

export interface MCP2Context {
  settings: Settings;
  db: Database;
  memory: MemoryStore;
  kb: CodeKnowledgeBase;
  templates: TemplateEngine;
  exporter: MemoryExporter;
  autoCapture: AutoCapture;
  searchEngine: HybridSearchEngine;
  skillsCatalog: SkillCatalog | null;
}

export async function createContext(overrides: SettingsOverrides = {}): Promise<MCP2Context> {
  const settings = loadSettings(overrides);
  const db = new Database(settings.dbPath);
  const memory = new MemoryStore(db);
  const kb = new CodeKnowledgeBase(db);
  const templates = new TemplateEngine(settings.templatesDir, settings.customTemplatesDir);
  const exporter = new MemoryExporter(db, templates);
  const autoCapture = new AutoCapture(memory, kb);

  const searchEngine = new HybridSearchEngine(db, {
    vectorSearchFn: (conn, target, query, limit) =>
      queryVectorsLazily(conn, {
        dbPath: db.dbPath,
        target,
        query,
        limit,
        provider: settings.embedProvider,
        modelName: settings.embedModel,
      }),
    maxLimit: settings.maxSearchLimit,
  });

  let skillsCatalog: SkillCatalog | null = null;
  if (fs.existsSync(settings.skillsDir)) {
    skillsCatalog = await loadSkills(settings.skillsDir);
  }

  return {
    settings,
    db,
    memory,
    kb,
    templates,
    exporter,
    autoCapture,
    searchEngine,
    skillsCatalog,
  };
}

function resolveDocPath(rawPath: string, docsDir: string): string {
  if (rawPath.startsWith("@docs/")) {
    const cleanDocs = docsDir === "." ? "" : docsDir.replace(/\/+$/, "");
    const suffix = rawPath.slice("@docs/".length).replace(/^\/+/, "");
    return cleanDocs ? `${cleanDocs}/${suffix}` : suffix;
  }
  return rawPath;
}

function maybeAutoCapture(
  ctx: MCP2Context,
  item: Record<string, unknown>,
  wsRoot: string,
  pid: string,
  dryRun: boolean,
  autoCaptureEnabled: boolean,
  res: Record<string, unknown>,
  docMeta?: { template: string; variables: Record<string, unknown> }
): Record<string, unknown> {
  if (dryRun || !autoCaptureEnabled || item.auto_capture === false) return res;
  const targetPid = String(item.project_id ?? pid);
  const captured = docMeta
    ? ctx.autoCapture.captureDocCreate({
        workspaceRoot: wsRoot,
        projectId: targetPid,
        relPath: String(res.path),
        template: docMeta.template,
        variables: docMeta.variables,
      })
    : ctx.autoCapture.captureFileUpdate({
        workspaceRoot: wsRoot,
        projectId: targetPid,
        relPath: String(res.path),
      });

  if (captured.length > 0) {
    res.captured_memory_ids = captured;
  }
  return res;
}

function runOp(
  ctx: MCP2Context,
  item: Record<string, unknown>,
  wsRoot: string,
  pid: string,
  prefs: Record<string, unknown>,
  extraTemplateDirs: string[],
  dryRun: boolean
): Record<string, unknown> {
  const opName = String(item.op ?? "").trim();
  const docsDir = String(prefs.docs_dir ?? "docs");
  const autoCaptureEnabled = Boolean(prefs.auto_capture ?? true);

  switch (opName) {
    case "doc.create": {
      const template = String(item.template ?? "");
      const variables = (item.vars as Record<string, unknown>) ?? {};
      const res = ctx.templates.createFile({
        workspaceRoot: wsRoot,
        path: resolveDocPath(String(item.path ?? ""), docsDir),
        template,
        vars: variables,
        extraDirs: extraTemplateDirs,
        overwrite: Boolean(item.overwrite ?? false),
        dryRun,
      });
      return maybeAutoCapture(
        ctx,
        item,
        wsRoot,
        pid,
        dryRun,
        autoCaptureEnabled,
        res,
        { template, variables }
      );
    }

    case "yaml.patch": {
      const res = patchYamlFile({
        workspaceRoot: wsRoot,
        path: resolveDocPath(String(item.path ?? ""), docsDir),
        changes: (item.changes as PatchChange[]) ?? [],
        createIfMissing: item.create_if_missing !== false,
        validateSchema: (item.validate_schema as string | undefined) ?? null,
        dryRun,
      });
      return maybeAutoCapture(ctx, item, wsRoot, pid, dryRun, autoCaptureEnabled, res);
    }

    case "json.patch": {
      const res = patchJsonFile({
        workspaceRoot: wsRoot,
        path: resolveDocPath(String(item.path ?? ""), docsDir),
        changes: (item.changes as PatchChange[]) ?? [],
        createIfMissing: item.create_if_missing !== false,
        validateSchema: (item.validate_schema as string | undefined) ?? null,
        dryRun,
      });
      return maybeAutoCapture(ctx, item, wsRoot, pid, dryRun, autoCaptureEnabled, res);
    }

    case "md.section": {
      const res = patchMarkdownSection({
        workspaceRoot: wsRoot,
        path: resolveDocPath(String(item.path ?? ""), docsDir),
        section: String(item.section ?? ""),
        content: String(item.content ?? ""),
        mode: String(item.mode ?? "upsert"),
        level: Number(item.level ?? 2),
        createIfMissing: item.create_if_missing !== false,
        dryRun,
      });
      return maybeAutoCapture(ctx, item, wsRoot, pid, dryRun, autoCaptureEnabled, res);
    }

    case "memory.upsert": {
      if (dryRun) {
        return { op: "memory.upsert", status: "dry_run", title: item.title };
      }
      const scope = item.scope;
      const resolvedPid =
        scope === "global" ? null : ((item.project_id as string | undefined) ?? pid);
      const res = ctx.memory.upsert({
        projectId: resolvedPid,
        kind: String(item.kind ?? ""),
        title: String(item.title ?? ""),
        summary: String(item.summary ?? ""),
        details: (item.details as string | undefined) ?? null,
        status: String(item.status ?? "active"),
        supersedesId: (item.supersedes_id as string | undefined) ?? null,
        tags: (item.tags as string[] | undefined) ?? null,
        sourceFiles: (item.source_files as string[] | undefined) ?? null,
        projectRoot: resolvedPid ? wsRoot : null,
      });
      return { op: "memory.upsert", status: "ok", ...res };
    }

    case "memory.supersede": {
      if (dryRun) {
        return { op: "memory.supersede", status: "dry_run", old_id: item.old_id };
      }
      const res = ctx.memory.supersede({
        oldId: String(item.old_id ?? ""),
        title: String(item.title ?? ""),
        summary: String(item.summary ?? ""),
        kind: (item.kind as string | undefined) ?? null,
        projectId: (item.project_id as string | undefined) ?? pid,
        details: (item.details as string | undefined) ?? null,
        tags: (item.tags as string[] | undefined) ?? null,
        sourceFiles: (item.source_files as string[] | undefined) ?? null,
      });
      return { op: "memory.supersede", status: "ok", ...res };
    }

    case "memory.link": {
      if (dryRun) {
        return { op: "memory.link", status: "dry_run" };
      }
      const res = ctx.memory.link(
        String(item.from_id ?? ""),
        String(item.to_id ?? ""),
        String(item.relation ?? "")
      );
      return { op: "memory.link", status: "ok", ...res };
    }

    case "knowledge.record": {
      if (dryRun) {
        return { op: "knowledge.record", status: "dry_run", title: item.title };
      }
      const res = ctx.kb.record({
        kind: String(item.kind ?? ""),
        title: String(item.title ?? ""),
        solution: String(item.solution ?? ""),
        scope: String(item.scope ?? "global"),
        originProjectId: (item.origin_project_id as string | undefined) ?? pid,
        language: (item.language as string | undefined) ?? null,
        framework: (item.framework as string | undefined) ?? null,
        severity: String(item.severity ?? "medium"),
        symptom: (item.symptom as string | undefined) ?? null,
        rootCause: (item.root_cause as string | undefined) ?? null,
        badExample: (item.bad_example as string | undefined) ?? null,
        goodExample: (item.good_example as string | undefined) ?? null,
        verifiedWith: (item.verified_with as string | undefined) ?? null,
        tags: (item.tags as string[] | undefined) ?? null,
      });
      return { op: "knowledge.record", status: "ok", ...res };
    }

    case "knowledge.bump": {
      if (dryRun) {
        return { op: "knowledge.bump", status: "dry_run", id: item.id };
      }
      const res = ctx.kb.bump(String(item.id ?? ""));
      return { op: "knowledge.bump", status: "ok", ...res };
    }

    case "memory.export_docs":
      return ctx.exporter.exportDocs({
        workspaceRoot: wsRoot,
        path: String(item.path ?? ""),
        dataset: String(item.dataset ?? "decisions"),
        projectId: item.project_id === undefined ? pid : (item.project_id as string | null),
        fmt: String(item.fmt ?? "md"),
        dryRun,
      });

    case "workspace.configure": {
      if (dryRun) {
        return { op: "workspace.configure", status: "dry_run", project_id: pid };
      }
      const updatedPrefs = ctx.db.upsertWorkspacePrefs({
        projectId: String(item.project_id ?? pid),
        workspaceRoot: wsRoot,
        harnessProfile: item.harness_profile as string | undefined,
        docsDir: item.docs_dir as string | undefined,
        managedExtensions: Array.isArray(item.managed_extensions)
          ? item.managed_extensions.map((x) => String(x))
          : undefined,
        autoCapture:
          typeof item.auto_capture === "boolean" ? item.auto_capture : undefined,
        configured: true,
      });
      return { op: "workspace.configure", status: "ok", prefs: updatedPrefs };
    }

    case "workspace.bootstrap":
      return bootstrapWorkspace({
        db: ctx.db,
        memory: ctx.memory,
        workspaceRoot: wsRoot,
        serverPackageRoot: ctx.settings.packageRoot,
        projectId: (item.project_id as string | undefined) ?? pid,
        harness: String(item.harness ?? "auto"),
        npxPackage: (item.npx_package as string | undefined) ?? ctx.settings.npxPackage,
        dryRun,
      });

    case "knowledge.reindex_embeddings":
      return runReindexOp(ctx, item, dryRun);

    default:
      throw new Error(`Unsupported execute operation: ${JSON.stringify(opName)}`);
  }
}

function runReindexOp(
  ctx: MCP2Context,
  item: Record<string, unknown>,
  dryRun: boolean
): Record<string, unknown> {
  const rawProvider = String(item.provider ?? ctx.settings.embedProvider).trim().toLowerCase();
  const provider = rawProvider === "transformers" ? "transformers" : "tfidf";
  const defaultModel = provider === "tfidf" ? "tfidf-hash-512" : ctx.settings.embedModel;
  const model = String(item.model ?? defaultModel);
  const pending = countPendingEmbeddings(ctx.db, model);

  if (dryRun) {
    return {
      op: "knowledge.reindex_embeddings",
      status: "dry_run",
      provider,
      model,
      pending_count: pending,
    };
  }

  const cliJsPath = path.join(ctx.settings.packageRoot, "dist", "memory_engine", "embed_cli.js");
  const args = [
    cliJsPath,
    "sync",
    "--db",
    ctx.db.dbPath,
    "--provider",
    provider,
    "--model",
    model,
  ];
  if (item.force) args.push("--force");

  if (item.wait) {
    const proc = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });
    if (proc.status !== 0) {
      throw new Error(`Embedding sync failed: ${proc.stderr || proc.stdout}`);
    }
    const stats = proc.stdout.trim()
      ? (JSON.parse(proc.stdout) as Record<string, unknown>)
      : {};
    return { op: "knowledge.reindex_embeddings", status: "ok", ...stats };
  }

  const child = spawn(process.execPath, args, { detached: true, stdio: "ignore" });
  child.unref();
  return {
    op: "knowledge.reindex_embeddings",
    status: "started",
    pid: child.pid ?? null,
    provider,
    model,
    pending_count: pending,
  };
}

export function createMcpServer(ctx: MCP2Context): McpServer {
  const server = new McpServer(
    {
      name: "mcp2-core",
      title: "MCP 2.0 Core (Token-Saver Docs & Memory)",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions:
        "Usa `search` antes de diagnosticar errores o crear docs desde cero. " +
        "Usa `execute` para crear/parchear .md/.yaml/.json y registrar decisiones o errores.",
    }
  );

  if (ctx.skillsCatalog) {
    ctx.skillsCatalog.attach(server);
  }

  server.registerTool(
    "search",
    {
      title: "Search Memory & Knowledge",
      description:
        "Consulta compacta sobre memoria de proyecto/negocio/arquitectura, " +
        "base de conocimiento de código cross-project, plantillas o capacidades.",
      inputSchema: z.object({
        target: z
          .enum(["memory", "code_knowledge", "all", "capabilities", "templates"])
          .default("all"),
        query: z.string().default(""),
        project_id: z.string().nullable().optional(),
        kinds: z.array(z.string()).nullable().optional(),
        language: z.string().nullable().optional(),
        framework: z.string().nullable().optional(),
        tags: z.array(z.string()).nullable().optional(),
        scope: z.enum(["all", "global", "project"]).default("all"),
        status: z.enum(["active", "all"]).default("active"),
        mode: z.enum(["auto", "fts", "hybrid", "semantic"]).default("auto"),
        detail_level: z.enum(["compact", "full"]).default("compact"),
        limit: z.number().int().min(1).max(30).default(5),
      }),
    },
    async (args) => {
      const boot = ensureProjectBootstrapped(
        ctx.db,
        ctx.memory,
        ctx.settings.defaultWorkspace,
        args.project_id ?? null
      );
      const scan = scanWorkspaceStack(ctx.settings.defaultWorkspace);
      let payload: Record<string, unknown>;
      if (args.target === "templates") {
        const q = args.query.trim().toLowerCase();
        let items = ctx.templates.catalog(scan.template_dirs);
        if (q) {
          items = items.filter(
            (t) =>
              String(t.template).toLowerCase().includes(q) ||
              String(t.description).toLowerCase().includes(q)
          );
        }
        payload = {
          templates: items.slice(0, Math.max(1, Math.min(args.limit, ctx.settings.maxSearchLimit))),
        };
      } else if (args.target === "capabilities") {
        const q = args.query.trim().toLowerCase();
        let items = CAPABILITIES_CATALOG;
        if (q) {
          items = items.filter(
            (c) => c.op.toLowerCase().includes(q) || c.args.toLowerCase().includes(q)
          );
        }
        payload = { capabilities: items };
      } else {
        payload = ctx.searchEngine.search({
          target: args.target,
          query: args.query,
          projectId: args.project_id ?? null,
          kinds: args.kinds ?? null,
          language: args.language ?? null,
          framework: args.framework ?? null,
          tags: args.tags ?? null,
          scope: args.scope,
          status: args.status,
          mode: args.mode,
          detailLevel: args.detail_level,
          limit: args.limit,
        });
      }

      if (boot.onboarding) {
        payload.onboarding = boot.onboarding;
      }

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      };
    }
  );

  server.registerTool(
    "execute",
    {
      title: "Execute Batch Operations",
      description:
        "Ejecuta un lote de operaciones sobre archivos (.md, .yaml, .json), " +
        "memoria, base de conocimiento de código, bootstrap por harness o reindexado.",
      inputSchema: z.object({
        ops: z.array(z.record(z.string(), z.unknown())).min(1),
        workspace_root: z.string().nullable().optional(),
        dry_run: z.boolean().default(false),
      }),
    },
    async (args) => {
      if (args.ops.length > ctx.settings.maxBatchOps) {
        throw new Error(
          `Batch size ${args.ops.length} exceeds MCP2_MAX_BATCH_OPS=${ctx.settings.maxBatchOps}.`
        );
      }

      const wsRoot = args.workspace_root
        ? path.resolve(args.workspace_root)
        : ctx.settings.defaultWorkspace;
      const dryRun = Boolean(args.dry_run);
      const { projectId, seededEntries, prefs: initialPrefs, onboarding } = ensureProjectBootstrapped(
        ctx.db,
        ctx.memory,
        wsRoot
      );
      let prefs = initialPrefs;
      const scan = scanWorkspaceStack(wsRoot);

      const results: Array<Record<string, unknown>> = [];
      let shouldSyncHarness = false;
      let configuredInBatch = false;

      for (const item of args.ops) {
        const opName = String(item.op ?? "").trim();
        const res = runOp(ctx, item, wsRoot, projectId, prefs, scan.template_dirs, dryRun);
        if (["memory.upsert", "memory.supersede", "knowledge.record"].includes(opName)) {
          shouldSyncHarness = true;
        }
        if (opName === "workspace.configure" && !dryRun) {
          configuredInBatch = true;
          if (res.prefs && typeof res.prefs === "object") {
            prefs = res.prefs as Record<string, unknown>;
          }
        }
        results.push(res);
      }

      if (shouldSyncHarness && ctx.settings.autoSyncHarnessDocs && !dryRun) {
        for (const rel of HARNESS_SYNC_TARGETS) {
          if (fs.existsSync(path.join(wsRoot, rel))) {
            ctx.autoCapture.syncHarnessMemoryBlock({
              workspaceRoot: wsRoot,
              projectId,
              targetRelPath: rel,
            });
          }
        }
      }

      const payload: Record<string, unknown> = {
        project_id: projectId,
        results,
      };
      if (seededEntries.length > 0) {
        payload.bootstrapped_entries = seededEntries;
      }
      if (onboarding && !configuredInBatch) {
        payload.onboarding = onboarding;
      }

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      };
    }
  );

  server.registerResource(
    "memory-index",
    "memory://index",
    {
      description: "Índice compacto de proyectos, decisiones activas y conocimiento top.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(ctx.memory.getIndex()),
        },
      ],
    })
  );

  server.registerResource(
    "memory-project",
    new ResourceTemplate("memory://project/{project_id}", { list: undefined }),
    {
      description: "Contexto y decisiones activas de un proyecto específico.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const pid = String(variables.project_id ?? "");
      const summary = ctx.memory.getProjectSummary(pid);
      const prefs = ctx.db.getWorkspacePrefs(pid);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ ...summary, workspace_prefs: prefs }),
          },
        ],
      };
    }
  );

  server.registerResource(
    "templates-catalog",
    "templates://catalog",
    {
      description: "Catálogo de plantillas disponibles para .md, .yaml y .json.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({ templates: ctx.templates.catalog() }),
        },
      ],
    })
  );

  return server;
}
