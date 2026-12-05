/** MCP 2.0 server factory (`mcp2-core`) using @modelcontextprotocol/server v2 + Skills. */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { z } from "zod";

import {
  bootstrapWorkspace,
  ensureProjectBootstrapped,
  scanWorkspaceStack,
} from "./bootstrap.js";
import {
  deriveProjectId,
  isLikelySystemOrHomeDir,
  loadSettings,
  type Settings,
  type SettingsOverrides,
} from "./config.js";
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

const WORKSPACE_REQUIRED_OPS = new Set([
  "doc.create",
  "yaml.patch",
  "json.patch",
  "md.section",
  "memory.export_docs",
  "workspace.configure",
  "workspace.bootstrap",
]);

/** Wrap optional Zod schemas so generated JSON Schema omits union/null types while accepting null at runtime. */
const optionalString = () =>
  z.preprocess((v) => (v === null ? undefined : v), z.string().optional());

const optionalStringArray = () =>
  z.preprocess((v) => (v === null ? undefined : v), z.array(z.string()).optional());

function uriToExistingDir(rawUri: string): string | null {
  if (!rawUri.toLowerCase().startsWith("file://")) return null;
  try {
    const fsPath = path.resolve(fileURLToPath(rawUri));
    return fs.existsSync(fsPath) && fs.statSync(fsPath).isDirectory() ? fsPath : null;
  } catch {
    return null;
  }
}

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
  wsRoot: string | null,
  pid: string | null,
  prefs: Record<string, unknown>,
  extraTemplateDirs: string[],
  dryRun: boolean
): Record<string, unknown> {
  const opName = String(item.op ?? "").trim();
  const docsDir = String(prefs.docs_dir ?? "docs");
  const autoCaptureEnabled = Boolean(prefs.auto_capture ?? true);

  if (WORKSPACE_REQUIRED_OPS.has(opName) && !wsRoot) {
    if (opName === "workspace.bootstrap" && String(item.scope ?? "project") === "global") {
      // Global client setup (e.g. Claude Desktop, ~/.cursor/mcp.json) does not need an open repo.
    } else {
      throw new Error(
        `Operation ${JSON.stringify(opName)} requires an active workspace directory. ` +
          "Pass `workspace_root` in execute(), open a folder in your IDE (MCP roots), or set MCP2_DEFAULT_WORKSPACE."
      );
    }
  }

  switch (opName) {
    case "doc.create": {
      const template = String(item.template ?? "");
      const variables = (item.vars as Record<string, unknown>) ?? {};
      const res = ctx.templates.createFile({
        workspaceRoot: wsRoot!,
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
        wsRoot!,
        pid ?? deriveProjectId(wsRoot!),
        dryRun,
        autoCaptureEnabled,
        res,
        { template, variables }
      );
    }

    case "yaml.patch": {
      const res = patchYamlFile({
        workspaceRoot: wsRoot!,
        path: resolveDocPath(String(item.path ?? ""), docsDir),
        changes: (item.changes as PatchChange[]) ?? [],
        createIfMissing: item.create_if_missing !== false,
        validateSchema: (item.validate_schema as string | undefined) ?? null,
        dryRun,
      });
      return maybeAutoCapture(
        ctx,
        item,
        wsRoot!,
        pid ?? deriveProjectId(wsRoot!),
        dryRun,
        autoCaptureEnabled,
        res
      );
    }

    case "json.patch": {
      const res = patchJsonFile({
        workspaceRoot: wsRoot!,
        path: resolveDocPath(String(item.path ?? ""), docsDir),
        changes: (item.changes as PatchChange[]) ?? [],
        createIfMissing: item.create_if_missing !== false,
        validateSchema: (item.validate_schema as string | undefined) ?? null,
        dryRun,
      });
      return maybeAutoCapture(
        ctx,
        item,
        wsRoot!,
        pid ?? deriveProjectId(wsRoot!),
        dryRun,
        autoCaptureEnabled,
        res
      );
    }

    case "md.section": {
      const res = patchMarkdownSection({
        workspaceRoot: wsRoot!,
        path: resolveDocPath(String(item.path ?? ""), docsDir),
        section: String(item.section ?? ""),
        content: String(item.content ?? ""),
        mode: String(item.mode ?? "upsert"),
        level: Number(item.level ?? 2),
        createIfMissing: item.create_if_missing !== false,
        dryRun,
      });
      return maybeAutoCapture(
        ctx,
        item,
        wsRoot!,
        pid ?? deriveProjectId(wsRoot!),
        dryRun,
        autoCaptureEnabled,
        res
      );
    }

    case "memory.upsert": {
      if (dryRun) {
        return { op: "memory.upsert", status: "dry_run", title: item.title };
      }
      const scope = item.scope;
      const resolvedPid =
        scope === "global" ? null : ((item.project_id as string | undefined) ?? pid ?? null);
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
        projectRoot: resolvedPid && wsRoot ? wsRoot : null,
      });
      return { op: "memory.upsert", status: "ok", ...res };
    }

    case "memory.supersede": {
      if (dryRun) {
        return { op: "memory.supersede", status: "dry_run", old_id: item.old_id };
      }
      const explicitPid = item.project_id as string | undefined;
      const res = ctx.memory.supersede({
        oldId: String(item.old_id ?? ""),
        title: String(item.title ?? ""),
        summary: String(item.summary ?? ""),
        kind: (item.kind as string | undefined) ?? null,
        projectId: explicitPid !== undefined ? explicitPid : pid ?? undefined,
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
        originProjectId: (item.origin_project_id as string | undefined) ?? pid ?? null,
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
        workspaceRoot: wsRoot!,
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
      const targetPid = String(item.project_id ?? pid ?? deriveProjectId(wsRoot!));
      const updatedPrefs = ctx.db.upsertWorkspacePrefs({
        projectId: targetPid,
        workspaceRoot: wsRoot!,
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
        workspaceRoot: wsRoot ?? ctx.settings.defaultWorkspace,
        serverPackageRoot: ctx.settings.packageRoot,
        projectId: (item.project_id as string | undefined) ?? pid ?? undefined,
        harness: String(item.harness ?? "auto"),
        scope: (item.scope as "project" | "global" | undefined) ?? "project",
        portable: typeof item.portable === "boolean" ? item.portable : undefined,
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
    const proc = spawnSync(process.execPath, args, {
      encoding: "utf8",
      timeout: 120_000,
      windowsHide: true,
    });
    if (proc.status !== 0) {
      throw new Error(`Embedding sync failed: ${proc.stderr || proc.stdout}`);
    }
    const stats = proc.stdout.trim()
      ? (JSON.parse(proc.stdout) as Record<string, unknown>)
      : {};
    return { op: "knowledge.reindex_embeddings", status: "ok", ...stats };
  }

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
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
        prompts: {},
      },
      instructions:
        "Use `search` before debugging errors, scanning configs, or authoring docs from scratch. " +
        "Use `execute` (batch `ops[]`) to create/patch .md/.yaml/.json files via templates/AST patches " +
        "and persist verified fixes or decisions (`memory.upsert`, `knowledge.record`). " +
        "Pass `workspace_root` if your client does not expose MCP roots.",
    }
  );

  if (ctx.skillsCatalog) {
    ctx.skillsCatalog.attach(server);
  }

  let cachedRoots: string[] | null = null;
  try {
    server.server.setNotificationHandler("notifications/roots/list_changed", async () => {
      cachedRoots = null;
    });
  } catch {
    // Ignore on transports/protocol eras that disallow notification handlers.
  }

  const getClientRoots = async (): Promise<string[]> => {
    if (cachedRoots !== null) return cachedRoots;
    const caps = server.server.getClientCapabilities();
    if (!caps?.roots) {
      cachedRoots = [];
      return cachedRoots;
    }
    try {
      const res = await server.server.listRoots(undefined, {
        signal: AbortSignal.timeout(1500),
      });
      const dirs: string[] = [];
      for (const r of res?.roots ?? []) {
        const dir = uriToExistingDir(String(r.uri ?? ""));
        if (dir && !dirs.includes(dir)) dirs.push(dir);
      }
      cachedRoots = dirs;
      return dirs;
    } catch {
      cachedRoots = [];
      return [];
    }
  };

  const resolveSessionWorkspace = async (opts: {
    explicitWorkspaceRoot?: string | null;
    projectIdHint?: string | null;
  }): Promise<{ workspaceRoot: string | null; source: string; roots: string[] }> => {
    const roots = await getClientRoots();

    if (opts.explicitWorkspaceRoot && opts.explicitWorkspaceRoot.trim()) {
      return {
        workspaceRoot: path.resolve(opts.explicitWorkspaceRoot.trim()),
        source: "arg",
        roots,
      };
    }

    if (ctx.settings.hasExplicitWorkspace) {
      return {
        workspaceRoot: ctx.settings.defaultWorkspace,
        source: "env",
        roots,
      };
    }

    if (roots.length > 0) {
      let chosen = roots[0]!;
      if (opts.projectIdHint) {
        const matched = roots.find((r) => deriveProjectId(r) === opts.projectIdHint);
        if (matched) {
          chosen = matched;
        } else {
          const dbProj = ctx.db.conn
            .prepare("SELECT root_path FROM projects WHERE id = ?")
            .get(opts.projectIdHint) as { root_path: string | null } | undefined;
          if (dbProj?.root_path) {
            const normDb = path.resolve(dbProj.root_path).toLowerCase();
            const rootMatch = roots.find((r) => path.resolve(r).toLowerCase() === normDb);
            if (rootMatch) chosen = rootMatch;
          }
        }
      }
      return { workspaceRoot: chosen, source: "mcp_roots", roots };
    }

    if (opts.projectIdHint) {
      const dbProj = ctx.db.conn
        .prepare("SELECT root_path FROM projects WHERE id = ?")
        .get(opts.projectIdHint) as { root_path: string | null } | undefined;
      if (
        dbProj?.root_path &&
        fs.existsSync(dbProj.root_path) &&
        !isLikelySystemOrHomeDir(dbProj.root_path)
      ) {
        return { workspaceRoot: path.resolve(dbProj.root_path), source: "db_project", roots };
      }
    }

    if (!isLikelySystemOrHomeDir(ctx.settings.defaultWorkspace)) {
      return { workspaceRoot: ctx.settings.defaultWorkspace, source: "cwd", roots };
    }

    return { workspaceRoot: null, source: "unbound", roots };
  };

  server.registerTool(
    "search",
    {
      title: "Search Memory & Knowledge",
      description:
        "Compact query across project/business/architecture memory, cross-project code knowledge, " +
        "templates, known projects, or execute capabilities.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        target: z
          .enum(["memory", "code_knowledge", "all", "capabilities", "templates", "projects"])
          .default("all"),
        query: z.string().default(""),
        project_id: optionalString(),
        workspace_root: optionalString(),
        kinds: optionalStringArray(),
        language: optionalString(),
        framework: optionalString(),
        tags: optionalStringArray(),
        scope: z.enum(["all", "global", "project"]).default("all"),
        status: z.enum(["active", "all"]).default("active"),
        mode: z.enum(["auto", "fts", "hybrid", "semantic"]).default("auto"),
        detail_level: z.enum(["compact", "full"]).default("compact"),
        limit: z.number().int().min(1).max(30).default(5),
      }),
    },
    async (args) => {
      const wsRes = await resolveSessionWorkspace({
        explicitWorkspaceRoot: args.workspace_root ?? null,
        projectIdHint: args.project_id ?? null,
      });

      const boot = wsRes.workspaceRoot
        ? ensureProjectBootstrapped(
            ctx.db,
            ctx.memory,
            wsRes.workspaceRoot,
            args.project_id ?? null
          )
        : null;
      const scan = wsRes.workspaceRoot ? scanWorkspaceStack(wsRes.workspaceRoot) : null;

      let payload: Record<string, unknown>;
      if (args.target === "templates") {
        const q = args.query.trim().toLowerCase();
        let items = ctx.templates.catalog(scan?.template_dirs ?? []);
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
      } else if (args.target === "projects") {
        const idx = ctx.memory.getIndex();
        const q = args.query.trim().toLowerCase();
        let projects = (idx.projects as Array<Record<string, unknown>>) ?? [];
        if (q) {
          projects = projects.filter(
            (p) =>
              String(p.id ?? "").toLowerCase().includes(q) ||
              String(p.name ?? "").toLowerCase().includes(q) ||
              String(p.root_path ?? "").toLowerCase().includes(q)
          );
        }
        payload = {
          projects: projects.slice(0, Math.max(1, Math.min(args.limit, 25))),
          active_workspace: wsRes.workspaceRoot,
          workspace_source: wsRes.source,
        };
      } else {
        const effectiveSearchPid =
          args.project_id ?? (args.scope === "project" ? boot?.projectId ?? null : null);
        payload = ctx.searchEngine.search({
          target: args.target,
          query: args.query,
          projectId: effectiveSearchPid,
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

      if (boot?.projectId) {
        payload.active_project_id = boot.projectId;
        payload.workspace_source = wsRes.source;
      }

      if (boot?.onboarding) {
        payload.onboarding = boot.onboarding;
      } else if (!wsRes.workspaceRoot && args.target !== "projects") {
        const idx = ctx.memory.getIndex();
        const known = ((idx.projects as Array<Record<string, unknown>>) ?? [])
          .slice(0, 8)
          .map((p) => ({ id: p.id, name: p.name }));
        payload.workspace_status = "unbound";
        if (known.length > 0) payload.known_projects = known;
        payload.workspace_hint =
          "No project folder open (no MCP roots / non-project cwd). Pass `workspace_root` or `project_id` to target a project.";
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
        "Execute batched operations on files (.md, .yaml, .json), project memory, " +
        "code knowledge base, harness config (`workspace.bootstrap`), or embeddings reindex. " +
        "Call search(target='capabilities') for full op schemas.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: z.object({
        ops: z
          .array(
            z.looseObject({
              op: z
                .string()
                .describe(
                  "doc.create | yaml.patch | md.section | json.patch | memory.upsert | " +
                    "memory.supersede | memory.link | knowledge.record | knowledge.bump | " +
                    "memory.export_docs | workspace.configure | workspace.bootstrap | knowledge.reindex_embeddings"
                ),
            })
          )
          .min(1),
        workspace_root: optionalString(),
        dry_run: z.boolean().default(false),
      }),
    },
    async (args) => {
      if (args.ops.length > ctx.settings.maxBatchOps) {
        throw new Error(
          `Batch size ${args.ops.length} exceeds MCP2_MAX_BATCH_OPS=${ctx.settings.maxBatchOps}.`
        );
      }

      const firstProjectHint =
        args.ops
          .map((item) => item.project_id)
          .find((v): v is string => typeof v === "string" && v.trim().length > 0) ?? null;

      const wsRes = await resolveSessionWorkspace({
        explicitWorkspaceRoot: args.workspace_root ?? null,
        projectIdHint: firstProjectHint,
      });
      const wsRoot = wsRes.workspaceRoot;
      const dryRun = Boolean(args.dry_run);

      const boot = wsRoot
        ? ensureProjectBootstrapped(ctx.db, ctx.memory, wsRoot, firstProjectHint)
        : null;
      const projectId = boot?.projectId ?? firstProjectHint ?? null;
      const seededEntries = boot?.seededEntries ?? [];
      let prefs: Record<string, unknown> = boot?.prefs ?? {};
      const onboarding = boot?.onboarding ?? null;
      const scan = wsRoot ? scanWorkspaceStack(wsRoot) : null;

      const results: Array<Record<string, unknown>> = [];
      let shouldSyncHarness = false;
      let configuredInBatch = false;

      for (const item of args.ops) {
        const opName = String(item.op ?? "").trim();
        const res = runOp(
          ctx,
          item,
          wsRoot,
          projectId,
          prefs,
          scan?.template_dirs ?? [],
          dryRun
        );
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

      if (shouldSyncHarness && ctx.settings.autoSyncHarnessDocs && !dryRun && wsRoot && projectId) {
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
        workspace_source: wsRes.source,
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
      description: "Compact index of projects, active decisions, and top reusable knowledge.",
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
    new ResourceTemplate("memory://project/{project_id}", {
      list: async () => {
        const rows = ctx.db.conn
          .prepare("SELECT id, name FROM projects ORDER BY updated_at DESC LIMIT 25")
          .all() as Array<{ id: string; name: string }>;
        return {
          resources: rows.map((r) => ({
            uri: `memory://project/${encodeURIComponent(r.id)}`,
            name: `Memory: ${r.name} (${r.id})`,
            description: `Active context, decisions, and workspace prefs for ${r.name}`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      description: "Active context, decisions, and workspace preferences for a specific project.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const pid = decodeURIComponent(String(variables.project_id ?? ""));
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
      description: "Available Eta templates for .md, .yaml, and .json document generation.",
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

  server.registerPrompt(
    "context",
    {
      title: "Load Project & Error Context",
      description: "Load active project decisions, stack, and relevant code knowledge via mcp2-core.",
      argsSchema: {
        topic: z.string().optional(),
        project_id: z.string().optional(),
      },
    },
    async ({ topic, project_id }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Usa mcp2-core:search para cargar el contexto activo` +
              (project_id ? ` del proyecto "${project_id}"` : "") +
              (topic ? ` sobre "${topic}"` : "") +
              ` (target="all", detail_level="compact", limit=6) antes de proponer cambios o investigar archivos.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "setup",
    {
      title: "Configure Workspace Preferences",
      description: "Run onboarding on the active repository and persist docs/extensions/auto-capture prefs.",
      argsSchema: {
        workspace_root: z.string().optional(),
      },
    },
    async ({ workspace_root }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Ejecuta mcp2-core:search(target="templates"` +
              (workspace_root ? `, workspace_root=${JSON.stringify(workspace_root)}` : "") +
              `). Si devuelve onboarding.needs_setup=true, pregúntame dónde guardar los docs, ` +
              `qué extensiones delegar y si activar auto_capture, y guarda las preferencias con ` +
              `mcp2-core:execute(ops=[{"op":"workspace.configure", ...}]).`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "save",
    {
      title: "Save Decision or Error Fix",
      description: "Persist a business/architecture decision or verified bugfix into shared SQLite memory.",
      argsSchema: {
        summary: z.string(),
        kind: z.string().optional(),
      },
    },
    async ({ summary, kind }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Guarda esto en la memoria persistente usando mcp2-core:execute: ` +
              `${kind ? `[kind=${kind}] ` : ""}"${summary}". Usa memory.upsert o knowledge.record ` +
              `con tags bilingües (ES/EN).`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "doc",
    {
      title: "Create or Patch Doc via MCP",
      description: "Generate or partially update .md, .yaml, or .json files via templates/AST patches.",
      argsSchema: {
        goal: z.string(),
        path: z.string().optional(),
      },
    },
    async ({ goal, path: docPath }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Consulta primero mcp2-core:search(target="templates") y luego usa mcp2-core:execute ` +
              `(doc.create, md.section, yaml.patch o json.patch) en lugar de escribir el archivo completo ` +
              `para: "${goal}"` +
              (docPath ? ` (ruta sugerida: "${docPath}")` : "") +
              `.`,
          },
        },
      ],
    })
  );

  return server;
}
