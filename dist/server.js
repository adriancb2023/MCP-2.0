/** MCP 2.0 server factory (`mcp2-core`) using @modelcontextprotocol/server v2 + Skills. */
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import YAML from "yaml";
import { z } from "zod";
import { bootstrapWorkspace, ensureProjectBootstrapped, scanWorkspaceStack, } from "./bootstrap.js";
import { deriveProjectId, isLikelySystemOrHomeDir, loadSettings, } from "./config.js";
import { parseMarkdownSections, patchMarkdownSection } from "./docs_engine/md_patcher.js";
import { patchYamlFromMarkdownSection, toYamlTargetPath } from "./docs_engine/md_to_yaml.js";
import { TemplateEngine } from "./docs_engine/templates.js";
import { patchYamlFile } from "./docs_engine/yaml_patcher.js";
import { extractFilePolicy, getHarnessPreset, normalizeHarnessProfile, resolveDocWritePolicy, validateManagedExtensions, } from "./file_policy.js";
import { applyHarnessConfigs } from "./harness_adapters.js";
import { AutoCapture } from "./memory_engine/auto_capture.js";
import { CodeKnowledgeBase } from "./memory_engine/code_kb.js";
import { Database } from "./memory_engine/db.js";
import { DesignSystemStore } from "./memory_engine/design_system.js";
import { countPendingEmbeddings, queryVectorsLazily } from "./memory_engine/embedders.js";
import { MemoryExporter } from "./memory_engine/exporter.js";
import { syncDesignSystemFromMcp } from "./memory_engine/figma_mcp_sync.js";
import { HybridSearchEngine } from "./memory_engine/hybrid_search.js";
import { GlobalRulesStore } from "./memory_engine/global_rules.js";
import { getLinksForIds } from "./memory_engine/links.js";
import { MemoryStore } from "./memory_engine/memory_store.js";
import { describeKnowledgeSchema } from "./memory_engine/schema_info.js";
import { assertHttpsOrLoopbackUrl, atomicWriteText, resolveSafePath } from "./security.js";
export const CAPABILITIES_CATALOG = [
    { op: "doc.create", args: "template? | content?, path (.yaml|.yml|.md; .json/.mdc -> .yaml), vars?, overwrite?" },
    { op: "yaml.patch", args: "path (.yaml|.yml; .json/.mdc/.md -> .yaml), changes[{action,key,value?,unique?}], validate_schema?" },
    { op: "md.section", args: "path (.md keeps Markdown; .yaml/.yml patches YAML section), section, content? | (template, vars?), mode?, level?" },
    { op: "json.patch", args: "path (.json -> auto-converted to .yaml), changes[{action,key,value?,unique?}], validate_schema?" },
    {
        op: "memory.upsert",
        args: "kind, title, summary, project_id?, details?, tags?, source_files?",
    },
    { op: "memory.supersede", args: "old_id, title, summary, kind?, tags?" },
    { op: "memory.link", args: "from_id, to_id, relation (caused_by|solved_by|supersedes|relates_to|enforced_by)" },
    {
        op: "rule.upsert",
        args: "title, instruction, rule_key?, category?, enforcement?, priority?, applies_to_harnesses?, applies_to_extensions?, enabled?, tags?",
    },
    { op: "rule.toggle", args: "id | rule_key, enabled" },
    { op: "rule.delete", args: "id | rule_key" },
    {
        op: "design_system.configure",
        args: "name?, slug?, version?, owner_team?, description?, principles?, status?",
    },
    {
        op: "design_system.upsert",
        args: "title, category?, summary?, content?, tokens?, dos?, donts?, tags?, source_ref?, entries? (batch array)",
    },
    {
        op: "design_system.import",
        args: "content? | path? | url? (YAML pack, W3C/Figma tokens JSON, or Markdown guide), system_slug?, name?, version?, owner_team?",
    },
    {
        op: "design_system.export",
        args: "path? (default design-system.yaml), fmt? (yaml|md), system_slug?",
    },
    {
        op: "design_system.sync_mcp",
        args: "mcp_url? (default http://127.0.0.1:3845/mcp), figma_url?, node_id?, tools? ([get_variable_defs,get_design_context]), tool_args?, auth_token?, system_slug?, name?, version?, owner_team?",
    },
    {
        op: "design_system.check",
        args: "system_slug?, component?, content?, hex_colors?, tokens_used?, classes?",
    },
    { op: "design_system.delete", args: "id | system_slug" },
    {
        op: "knowledge.record",
        args: "kind, title, solution, scope?, language?, framework?, severity?, symptom?, root_cause?, verified_with?, source_ref?, ttl_days?, tags?",
    },
    { op: "knowledge.bump", args: "id" },
    { op: "memory.export_docs", args: "path, dataset?, project_id?, fmt?" },
    {
        op: "workspace.configure",
        args: "docs_dir?, managed_extensions?, blocked_extensions?, allowed_paths?, blocked_paths?, preferred_format?, apply_preset?, sync_rules?, auto_capture?, harness_profile?",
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
const optionalString = () => z.preprocess((v) => (v === null ? undefined : v), z.string().optional());
const optionalStringArray = () => z.preprocess((v) => (v === null ? undefined : v), z.array(z.string()).optional());
function uriToExistingDir(rawUri) {
    if (!rawUri.toLowerCase().startsWith("file://"))
        return null;
    try {
        const fsPath = path.resolve(fileURLToPath(rawUri));
        return fs.existsSync(fsPath) && fs.statSync(fsPath).isDirectory() ? fsPath : null;
    }
    catch {
        return null;
    }
}
const SCAN_CACHE_TTL_MS = 8_000;
function getCachedScan(ctx, workspaceRoot) {
    const key = path.resolve(workspaceRoot).toLowerCase();
    const now = Date.now();
    const cached = ctx.scanCache.get(key);
    if (cached && cached.expiresAt > now) {
        return cached.scan;
    }
    const scan = scanWorkspaceStack(workspaceRoot);
    ctx.scanCache.set(key, { scan, expiresAt: now + SCAN_CACHE_TTL_MS });
    return scan;
}
function invalidateScanCache(ctx, workspaceRoot) {
    if (!workspaceRoot)
        return;
    ctx.scanCache.delete(path.resolve(workspaceRoot).toLowerCase());
}
function compactOpResult(res) {
    const out = {};
    for (const [k, v] of Object.entries(res)) {
        if (v === null || v === undefined)
            continue;
        if (Array.isArray(v) && v.length === 0)
            continue;
        out[k] = v;
    }
    return out;
}
export async function createContext(overrides = {}) {
    const settings = loadSettings(overrides);
    const db = new Database(settings.dbPath);
    const memory = new MemoryStore(db);
    const kb = new CodeKnowledgeBase(db);
    const rules = new GlobalRulesStore(db);
    const designSystem = new DesignSystemStore(db);
    const templates = new TemplateEngine(settings.templatesDir, settings.customTemplatesDir);
    const exporter = new MemoryExporter(db, templates);
    const autoCapture = new AutoCapture(memory, kb);
    const searchEngine = new HybridSearchEngine(db, {
        vectorSearchFn: (conn, target, query, limit) => queryVectorsLazily(conn, {
            dbPath: db.dbPath,
            target,
            query,
            limit,
            provider: settings.embedProvider,
            modelName: settings.embedModel,
        }),
        maxLimit: settings.maxSearchLimit,
    });
    let skillsCatalog = null;
    if (fs.existsSync(settings.skillsDir)) {
        skillsCatalog = await loadSkills(settings.skillsDir);
    }
    return {
        settings,
        db,
        memory,
        kb,
        rules,
        designSystem,
        templates,
        exporter,
        autoCapture,
        searchEngine,
        skillsCatalog,
        scanCache: new Map(),
    };
}
function resolveDocPath(rawPath, docsDir) {
    if (rawPath.startsWith("@docs/")) {
        const cleanDocs = docsDir === "." ? "" : docsDir.replace(/\/+$/, "");
        const suffix = rawPath.slice("@docs/".length).replace(/^\/+/, "");
        return cleanDocs ? `${cleanDocs}/${suffix}` : suffix;
    }
    return rawPath;
}
function guardFilePolicy(relPath, prefs, opName) {
    const policy = extractFilePolicy(prefs);
    const verdict = resolveDocWritePolicy(relPath, policy);
    if (verdict.allowed) {
        return { verdict, blocked: null };
    }
    return {
        verdict,
        blocked: {
            op: opName,
            status: "blocked",
            path: relPath,
            rule: verdict.rule,
            reason: verdict.reason,
            file_policy: policy,
        },
    };
}
function maybeAutoCapture(ctx, item, wsRoot, pid, dryRun, autoCaptureEnabled, res, docMeta) {
    if (dryRun || !autoCaptureEnabled || item.auto_capture === false)
        return res;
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
async function runOp(ctx, item, wsRoot, pid, prefs, extraTemplateDirs, dryRun) {
    const opName = String(item.op ?? "").trim();
    const docsDir = String(prefs.docs_dir ?? "docs");
    const autoCaptureEnabled = Boolean(prefs.auto_capture ?? true);
    if (WORKSPACE_REQUIRED_OPS.has(opName) && !wsRoot) {
        if (opName === "workspace.bootstrap" && String(item.scope ?? "project") === "global") {
            // Global client setup (e.g. Claude Desktop, ~/.cursor/mcp.json) does not need an open repo.
        }
        else {
            throw new Error(`Operation ${JSON.stringify(opName)} requires an active workspace directory. ` +
                "Pass `workspace_root` in execute(), open a folder in your IDE (MCP roots), or set MCP2_DEFAULT_WORKSPACE.");
        }
    }
    switch (opName) {
        case "doc.create": {
            const targetPath = resolveDocPath(String(item.path ?? ""), docsDir);
            const { verdict, blocked } = guardFilePolicy(targetPath, prefs, "doc.create");
            if (blocked)
                return blocked;
            const template = String(item.template ?? "");
            const variables = item.vars ?? {};
            const res = ctx.templates.createFile({
                workspaceRoot: wsRoot,
                path: targetPath,
                template: template || undefined,
                content: typeof item.content === "string" ? item.content : undefined,
                vars: variables,
                extraDirs: extraTemplateDirs,
                overwrite: Boolean(item.overwrite ?? false),
                dryRun,
            });
            if (verdict.convertedFrom && !res.converted_from) {
                res.converted_from = verdict.convertedFrom;
                res.conversion = verdict.conversion;
            }
            if (!dryRun && res.status !== "blocked") {
                const inputPayload = item.vars ?? item.changes ?? item.content ?? "";
                const bytesInputVars = Buffer.byteLength(typeof inputPayload === "string" ? inputPayload : JSON.stringify(inputPayload), "utf8");
                ctx.db.recordTokenMetrics(bytesInputVars, Number(res.bytes ?? 0));
            }
            return maybeAutoCapture(ctx, item, wsRoot, pid ?? deriveProjectId(wsRoot), dryRun, autoCaptureEnabled, res, { template, variables });
        }
        case "yaml.patch": {
            const targetPath = resolveDocPath(String(item.path ?? ""), docsDir);
            const { yamlPath, convertedFrom: mdOrJsonSrc, conversion: yamlConv } = toYamlTargetPath(targetPath);
            const preCheck = guardFilePolicy(targetPath, prefs, "yaml.patch");
            if (preCheck.blocked && (preCheck.verdict.rule === "blocked_paths" || preCheck.verdict.rule === "yaml_or_md_only")) {
                return preCheck.blocked;
            }
            const { verdict, blocked } = guardFilePolicy(yamlPath, prefs, "yaml.patch");
            if (blocked)
                return blocked;
            const legacySourcePath = mdOrJsonSrc ?? preCheck.verdict.convertedFrom ?? verdict.convertedFrom ?? null;
            const res = patchYamlFile({
                workspaceRoot: wsRoot,
                path: verdict.outputPath,
                legacySourcePath,
                changes: item.changes ?? [],
                createIfMissing: item.create_if_missing !== false,
                validateSchema: item.validate_schema ?? null,
                dryRun,
            });
            if (mdOrJsonSrc && !res.converted_from) {
                res.converted_from = mdOrJsonSrc;
                res.conversion = yamlConv;
            }
            if (!dryRun && res.status !== "blocked") {
                const bytesInputVars = Buffer.byteLength(JSON.stringify(item.changes ?? []), "utf8");
                ctx.db.recordTokenMetrics(bytesInputVars, Number(res.bytes ?? 0));
            }
            return maybeAutoCapture(ctx, item, wsRoot, pid ?? deriveProjectId(wsRoot), dryRun, autoCaptureEnabled, res);
        }
        case "json.patch": {
            const targetPath = resolveDocPath(String(item.path ?? ""), docsDir);
            const { verdict, blocked } = guardFilePolicy(targetPath, prefs, "json.patch");
            if (blocked)
                return blocked;
            const { yamlPath } = toYamlTargetPath(verdict.outputPath);
            const yamlCheck = guardFilePolicy(yamlPath, prefs, "json.patch");
            if (yamlCheck.blocked)
                return yamlCheck.blocked;
            const res = patchYamlFile({
                workspaceRoot: wsRoot,
                path: yamlCheck.verdict.outputPath,
                legacySourcePath: verdict.convertedFrom ?? targetPath,
                changes: item.changes ?? [],
                createIfMissing: item.create_if_missing !== false,
                validateSchema: item.validate_schema ?? null,
                dryRun,
            });
            if (!dryRun && res.status !== "blocked") {
                const bytesInputVars = Buffer.byteLength(JSON.stringify(item.changes ?? []), "utf8");
                ctx.db.recordTokenMetrics(bytesInputVars, Number(res.bytes ?? 0));
            }
            return maybeAutoCapture(ctx, item, wsRoot, pid ?? deriveProjectId(wsRoot), dryRun, autoCaptureEnabled, res);
        }
        case "md.section": {
            const targetPath = resolveDocPath(String(item.path ?? ""), docsDir);
            const { verdict, blocked } = guardFilePolicy(targetPath, prefs, "md.section");
            if (blocked)
                return blocked;
            const tplName = typeof item.template === "string" ? item.template.trim() : "";
            const sectionContent = tplName
                ? ctx.templates.renderContent({
                    template: tplName,
                    vars: item.vars ?? {},
                    format: verdict.outputFormat,
                    extraDirs: extraTemplateDirs,
                })
                : String(item.content ?? "");
            const res = verdict.outputFormat === "yaml"
                ? patchYamlFromMarkdownSection({
                    workspaceRoot: wsRoot,
                    yamlPath: verdict.outputPath,
                    legacySourcePath: verdict.convertedFrom ?? null,
                    section: String(item.section ?? ""),
                    content: sectionContent,
                    mode: String(item.mode ?? "upsert"),
                    createIfMissing: item.create_if_missing !== false,
                    dryRun,
                })
                : patchMarkdownSection({
                    workspaceRoot: wsRoot,
                    path: verdict.outputPath,
                    section: String(item.section ?? ""),
                    content: sectionContent,
                    mode: String(item.mode ?? "upsert"),
                    level: typeof item.level === "number" ? item.level : undefined,
                    createIfMissing: item.create_if_missing !== false,
                    dryRun,
                });
            if (tplName) {
                res.template = tplName;
            }
            if (verdict.convertedFrom && !res.converted_from) {
                res.converted_from = verdict.convertedFrom;
                res.conversion = verdict.conversion;
            }
            if (!dryRun && res.status !== "blocked") {
                const inputPayload = item.vars ?? item.content ?? "";
                const bytesInputVars = Buffer.byteLength(typeof inputPayload === "string" ? inputPayload : JSON.stringify(inputPayload), "utf8");
                ctx.db.recordTokenMetrics(bytesInputVars, Number(res.bytes ?? 0));
            }
            const docMeta = tplName === "changelog" || tplName === "questions-round" || tplName === "review-issues"
                ? { template: tplName, variables: item.vars ?? {} }
                : undefined;
            return maybeAutoCapture(ctx, item, wsRoot, pid ?? deriveProjectId(wsRoot), dryRun, autoCaptureEnabled, res, docMeta);
        }
        case "memory.upsert": {
            if (dryRun) {
                return { op: "memory.upsert", status: "dry_run", title: item.title };
            }
            const scope = item.scope;
            const resolvedPid = scope === "global" ? null : (item.project_id ?? pid ?? null);
            const res = ctx.memory.upsert({
                projectId: resolvedPid,
                kind: String(item.kind ?? ""),
                title: String(item.title ?? ""),
                summary: String(item.summary ?? ""),
                details: item.details ?? null,
                status: String(item.status ?? "active"),
                supersedesId: item.supersedes_id ?? null,
                tags: item.tags ?? null,
                sourceFiles: item.source_files ?? null,
                projectRoot: resolvedPid && wsRoot ? wsRoot : null,
            });
            return { op: "memory.upsert", status: "ok", ...res };
        }
        case "memory.supersede": {
            if (dryRun) {
                return { op: "memory.supersede", status: "dry_run", old_id: item.old_id };
            }
            const explicitPid = item.project_id;
            const res = ctx.memory.supersede({
                oldId: String(item.old_id ?? ""),
                title: String(item.title ?? ""),
                summary: String(item.summary ?? ""),
                kind: item.kind ?? null,
                projectId: explicitPid !== undefined ? explicitPid : pid ?? undefined,
                details: item.details ?? null,
                tags: item.tags ?? null,
                sourceFiles: item.source_files ?? null,
            });
            return { op: "memory.supersede", status: "ok", ...res };
        }
        case "memory.link": {
            if (dryRun) {
                return { op: "memory.link", status: "dry_run" };
            }
            const res = ctx.memory.link(String(item.from_id ?? ""), String(item.to_id ?? ""), String(item.relation ?? ""));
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
                originProjectId: item.origin_project_id ?? pid ?? null,
                language: item.language ?? null,
                framework: item.framework ?? null,
                severity: String(item.severity ?? "medium"),
                symptom: item.symptom ?? null,
                rootCause: item.root_cause ?? null,
                badExample: item.bad_example ?? null,
                goodExample: item.good_example ?? null,
                verifiedWith: item.verified_with ?? null,
                sourceRef: item.source_ref ?? null,
                ttlDays: typeof item.ttl_days === "number" ? item.ttl_days : null,
                tags: item.tags ?? null,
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
        case "memory.export_docs": {
            const targetPath = resolveDocPath(String(item.path ?? ""), docsDir);
            const { verdict, blocked } = guardFilePolicy(targetPath, prefs, "memory.export_docs");
            if (blocked)
                return blocked;
            const res = ctx.exporter.exportDocs({
                workspaceRoot: wsRoot,
                path: verdict.outputPath,
                dataset: String(item.dataset ?? "decisions"),
                projectId: item.project_id === undefined ? pid : item.project_id,
                fmt: item.fmt !== undefined ? String(item.fmt) : verdict.outputFormat,
                dryRun,
            });
            if (verdict.convertedFrom && !res.converted_from) {
                res.converted_from = verdict.convertedFrom;
                res.conversion = verdict.conversion;
            }
            return res;
        }
        case "workspace.configure": {
            if (dryRun) {
                return { op: "workspace.configure", status: "dry_run", project_id: pid };
            }
            const targetPid = String(item.project_id ?? pid ?? deriveProjectId(wsRoot));
            const requestedHarness = item.harness_profile !== undefined
                ? normalizeHarnessProfile(String(item.harness_profile))
                : undefined;
            const preset = requestedHarness ? getHarnessPreset(requestedHarness) : null;
            const usePreset = Boolean(item.apply_preset && preset);
            const managedExtensions = Array.isArray(item.managed_extensions)
                ? validateManagedExtensions(item.managed_extensions.map((x) => String(x)))
                : usePreset
                    ? preset.managed_extensions
                    : undefined;
            const blockedExtensions = Array.isArray(item.blocked_extensions)
                ? item.blocked_extensions.map((x) => String(x))
                : usePreset
                    ? preset.blocked_extensions
                    : undefined;
            const allowedPaths = Array.isArray(item.allowed_paths)
                ? item.allowed_paths.map((x) => String(x))
                : usePreset
                    ? preset.allowed_paths
                    : undefined;
            const blockedPaths = Array.isArray(item.blocked_paths)
                ? item.blocked_paths.map((x) => String(x))
                : usePreset
                    ? preset.blocked_paths
                    : undefined;
            const updatedPrefs = ctx.db.upsertWorkspacePrefs({
                projectId: targetPid,
                workspaceRoot: wsRoot,
                harnessProfile: requestedHarness,
                docsDir: item.docs_dir,
                managedExtensions,
                blockedExtensions,
                allowedPaths,
                blockedPaths,
                preferredFormat: item.preferred_format !== undefined
                    ? item.preferred_format
                    : usePreset
                        ? preset.preferred_format
                        : undefined,
                autoCapture: typeof item.auto_capture === "boolean" ? item.auto_capture : undefined,
                configured: true,
            });
            const activePolicy = extractFilePolicy(updatedPrefs);
            let syncedFiles;
            if (item.sync_rules) {
                const syncRes = applyHarnessConfigs({
                    workspaceRoot: wsRoot,
                    serverPackageRoot: ctx.settings.packageRoot,
                    dbPath: ctx.db.dbPath,
                    projectId: targetPid,
                    harness: String(item.sync_harness ?? "auto"),
                    scope: "project",
                    filePolicy: activePolicy,
                });
                syncedFiles = syncRes.generated_files;
            }
            return {
                op: "workspace.configure",
                status: "ok",
                prefs: updatedPrefs,
                file_policy: activePolicy,
                preset_notes: getHarnessPreset(activePolicy.harness_profile).format_notes,
                ...(syncedFiles ? { synced_harness_files: syncedFiles } : {}),
            };
        }
        case "rule.upsert": {
            if (dryRun) {
                return { op: "rule.upsert", status: "dry_run", title: item.title };
            }
            const res = ctx.rules.upsert({
                ruleKey: item.rule_key ?? null,
                category: item.category ?? "general",
                title: String(item.title ?? ""),
                instruction: String(item.instruction ?? ""),
                appliesToHarnesses: Array.isArray(item.applies_to_harnesses)
                    ? item.applies_to_harnesses.map((x) => String(x))
                    : null,
                appliesToExtensions: Array.isArray(item.applies_to_extensions)
                    ? item.applies_to_extensions.map((x) => String(x))
                    : null,
                enforcement: item.enforcement ?? "guideline",
                priority: typeof item.priority === "number" ? item.priority : undefined,
                enabled: typeof item.enabled === "boolean" ? item.enabled : true,
                tags: Array.isArray(item.tags) ? item.tags.map((x) => String(x)) : null,
            });
            return { op: "rule.upsert", status: "ok", ...res };
        }
        case "rule.toggle": {
            const keyOrId = String(item.id ?? item.rule_key ?? "");
            if (dryRun) {
                return { op: "rule.toggle", status: "dry_run", target: keyOrId, enabled: Boolean(item.enabled) };
            }
            const res = ctx.rules.toggle(keyOrId, Boolean(item.enabled));
            return { op: "rule.toggle", status: "ok", ...res };
        }
        case "rule.delete": {
            const keyOrId = String(item.id ?? item.rule_key ?? "");
            if (dryRun) {
                return { op: "rule.delete", status: "dry_run", target: keyOrId };
            }
            const res = ctx.rules.remove(keyOrId);
            return { op: "rule.delete", status: "ok", ...res };
        }
        case "design_system.configure": {
            const targetSlug = item.system_slug ?? item.slug ?? null;
            if (dryRun) {
                return { op: "design_system.configure", status: "dry_run", name: item.name ?? targetSlug };
            }
            const res = ctx.designSystem.configureSystem({
                slug: targetSlug,
                name: item.name ?? null,
                version: item.version ?? null,
                ownerTeam: item.owner_team ?? null,
                description: item.description ?? null,
                principles: Array.isArray(item.principles)
                    ? item.principles.map((p) => String(p))
                    : null,
                status: item.status === "archived" ? "archived" : undefined,
            });
            return { op: "design_system.configure", status: "ok", ...res };
        }
        case "design_system.upsert": {
            const batch = Array.isArray(item.entries)
                ? item.entries
                : [item];
            if (dryRun) {
                return {
                    op: "design_system.upsert",
                    status: "dry_run",
                    count: batch.length,
                    titles: batch.map((e) => e.title),
                };
            }
            const results = batch.map((raw) => ctx.designSystem.upsertEntry({
                systemSlug: raw.system_slug ??
                    raw.slug ??
                    item.system_slug ??
                    item.slug ??
                    null,
                systemName: raw.system_name ?? item.system_name ?? null,
                systemVersion: raw.system_version ?? item.system_version ?? null,
                ownerTeam: raw.owner_team ?? item.owner_team ?? null,
                category: raw.category ?? "foundation",
                title: String(raw.title ?? ""),
                summary: raw.summary ?? null,
                content: raw.content ?? raw.details ?? null,
                tokens: raw.tokens && typeof raw.tokens === "object" && !Array.isArray(raw.tokens)
                    ? raw.tokens
                    : null,
                dos: Array.isArray(raw.dos) ? raw.dos.map((x) => String(x)) : null,
                donts: Array.isArray(raw.donts) ? raw.donts.map((x) => String(x)) : null,
                tags: Array.isArray(raw.tags) ? raw.tags.map((x) => String(x)) : null,
                sourceRef: raw.source_ref ?? null,
                status: raw.status === "deprecated" ? "deprecated" : "active",
            }));
            return results.length === 1
                ? { op: "design_system.upsert", status: "ok", ...results[0] }
                : {
                    op: "design_system.upsert",
                    status: "ok",
                    count: results.length,
                    entries: results,
                };
        }
        case "design_system.import": {
            if (dryRun) {
                return {
                    op: "design_system.import",
                    status: "dry_run",
                    source: item.path ?? item.url ?? "(inline)",
                };
            }
            let rawText;
            let sourceName = String(item.source_name ?? "");
            if (typeof item.content === "string") {
                rawText = item.content;
                if (!sourceName)
                    sourceName = "inline";
            }
            else if (item.content && typeof item.content === "object") {
                rawText = JSON.stringify(item.content);
                if (!sourceName)
                    sourceName = "inline.json";
            }
            else if (typeof item.url === "string" && item.url.trim()) {
                const parsedUrl = assertHttpsOrLoopbackUrl(item.url, "design_system.import `url`");
                const resp = await fetch(parsedUrl.href, { signal: AbortSignal.timeout(15_000) });
                if (!resp.ok) {
                    throw new Error(`Failed to fetch ${parsedUrl.href}: HTTP ${resp.status}`);
                }
                rawText = await resp.text();
                if (!sourceName)
                    sourceName = parsedUrl.href;
            }
            else if (typeof item.path === "string" && item.path.trim()) {
                if (!wsRoot) {
                    throw new Error("design_system.import with relative `path` requires an active workspace; pass `content` or `url` in unbound mode.");
                }
                const rel = resolveDocPath(item.path.trim(), docsDir);
                const abs = resolveSafePath(wsRoot, rel);
                rawText = fs.readFileSync(abs, "utf8");
                if (!sourceName)
                    sourceName = rel;
            }
            else {
                throw new Error("design_system.import requires `content`, `path`, or `url`.");
            }
            const res = ctx.designSystem.importContent(rawText, {
                sourceName,
                systemSlug: item.system_slug ?? item.slug ?? null,
                name: item.name ?? null,
                version: item.version ?? null,
                ownerTeam: item.owner_team ?? null,
            });
            return { op: "design_system.import", status: "ok", ...res };
        }
        case "design_system.export": {
            const requestedPath = String(item.path ?? (item.fmt === "md" ? "design-system.md" : "design-system.yaml"));
            const fmt = item.fmt === "md" || requestedPath.toLowerCase().endsWith(".md") ? "md" : "yaml";
            const bundle = ctx.designSystem.exportBundle({
                systemSlug: item.system_slug ?? item.slug ?? null,
                fmt,
            });
            if (!wsRoot) {
                return {
                    op: "design_system.export",
                    status: dryRun ? "dry_run" : "ok",
                    fmt: bundle.fmt,
                    system_slug: bundle.system_slug,
                    system_name: bundle.system_name,
                    version: bundle.version,
                    entries_count: bundle.entries_count,
                    bytes: Buffer.byteLength(bundle.content, "utf8"),
                    content: bundle.content,
                    note: "Sin workspace activo: contenido devuelto en `content` para guardarlo/compartirlo.",
                };
            }
            const targetPath = resolveDocPath(requestedPath, docsDir);
            const { verdict, blocked } = guardFilePolicy(targetPath, prefs, "design_system.export");
            if (blocked)
                return blocked;
            const absTarget = resolveSafePath(wsRoot, verdict.outputPath);
            if (!dryRun) {
                atomicWriteText(absTarget, bundle.content);
            }
            return {
                op: "design_system.export",
                status: dryRun ? "dry_run" : "ok",
                path: verdict.outputPath,
                ...(verdict.convertedFrom
                    ? { converted_from: verdict.convertedFrom, conversion: verdict.conversion }
                    : {}),
                fmt: bundle.fmt,
                system_slug: bundle.system_slug,
                system_name: bundle.system_name,
                version: bundle.version,
                entries_count: bundle.entries_count,
                bytes: Buffer.byteLength(bundle.content, "utf8"),
            };
        }
        case "design_system.sync_mcp": {
            if (dryRun) {
                return {
                    op: "design_system.sync_mcp",
                    status: "dry_run",
                    mcp_url: item.mcp_url ?? "http://127.0.0.1:3845/mcp",
                    figma_url: item.figma_url ?? null,
                    node_id: item.node_id ?? null,
                };
            }
            const toolsList = Array.isArray(item.tools)
                ? item.tools.map((t) => String(t))
                : typeof item.tools === "string"
                    ? item.tools
                        .split(",")
                        .map((t) => t.trim())
                        .filter(Boolean)
                    : null;
            const syncRes = await syncDesignSystemFromMcp(ctx.designSystem, {
                mcpUrl: item.mcp_url ?? null,
                figmaUrl: item.figma_url ?? null,
                nodeId: item.node_id ?? null,
                tools: toolsList,
                toolArgs: item.tool_args && typeof item.tool_args === "object" && !Array.isArray(item.tool_args)
                    ? item.tool_args
                    : null,
                authToken: item.auth_token ?? null,
                systemSlug: item.system_slug ?? item.slug ?? null,
                name: item.name ?? null,
                version: item.version ?? null,
                ownerTeam: item.owner_team ?? null,
            });
            return { op: "design_system.sync_mcp", status: "ok", ...syncRes };
        }
        case "design_system.check": {
            const checkRes = ctx.designSystem.checkCompliance({
                systemSlug: item.system_slug ?? item.slug ?? null,
                component: item.component ?? null,
                content: item.content ?? null,
                hexColors: Array.isArray(item.hex_colors) ? item.hex_colors.map((x) => String(x)) : null,
                tokensUsed: Array.isArray(item.tokens_used) ? item.tokens_used.map((x) => String(x)) : null,
                classes: Array.isArray(item.classes) ? item.classes.map((x) => String(x)) : null,
            });
            return { op: "design_system.check", status: "ok", ...checkRes };
        }
        case "design_system.delete": {
            const id = item.id ?? null;
            const slug = item.system_slug ?? null;
            if (dryRun) {
                return { op: "design_system.delete", status: "dry_run", target: id ?? slug };
            }
            const res = ctx.designSystem.deleteTarget({ id, systemSlug: slug });
            return { op: "design_system.delete", status: "ok", ...res };
        }
        case "workspace.bootstrap":
            return bootstrapWorkspace({
                db: ctx.db,
                memory: ctx.memory,
                workspaceRoot: wsRoot ?? ctx.settings.defaultWorkspace,
                serverPackageRoot: ctx.settings.packageRoot,
                projectId: item.project_id ?? pid ?? undefined,
                harness: String(item.harness ?? "auto"),
                scope: item.scope ?? "project",
                portable: typeof item.portable === "boolean" ? item.portable : undefined,
                npxPackage: item.npx_package ?? ctx.settings.npxPackage,
                dryRun,
            });
        case "knowledge.reindex_embeddings":
            return runReindexOp(ctx, item, dryRun);
        default:
            throw new Error(`Unsupported execute operation: ${JSON.stringify(opName)}`);
    }
}
function runReindexOp(ctx, item, dryRun) {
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
    if (item.force)
        args.push("--force");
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
            ? JSON.parse(proc.stdout)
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
const STAGE_MEMORY_KINDS = {
    spec: ["business_decision", "structural_decision", "convention", "context"],
    "product-pass": ["business_decision", "structural_decision", "convention"],
    "product-pass-agent": ["business_decision", "structural_decision", "convention"],
    "story-writer": ["business_decision", "structural_decision", "convention"],
    "design-pass": ["business_decision", "structural_decision", "convention", "context"],
    "design-pass-agent": ["business_decision", "structural_decision", "convention", "context"],
    "application-designer": ["business_decision", "structural_decision", "convention", "context"],
    "arch-pass": ["business_decision", "structural_decision", "convention", "context"],
    "arch-pass-agent": ["business_decision", "structural_decision", "convention", "context"],
    "workspace-scout": ["business_decision", "structural_decision", "convention", "context"],
    "requirements-analyst": ["business_decision", "structural_decision", "convention", "context"],
    "reverse-engineer": ["context", "structural_decision", "convention"],
    "builder-check": ["business_decision", "structural_decision", "convention", "context"],
    plan: ["context", "structural_decision"],
    build: ["context", "structural_decision"],
    "workflow-planner": ["business_decision", "structural_decision", "context"],
    "unit-decomposer": ["business_decision", "structural_decision", "context"],
    "code-generator": ["context", "structural_decision", "convention"],
    implementer: ["context", "structural_decision", "convention"],
    "task-reviewer": ["context", "structural_decision", "convention"],
    "fix-escalation": ["context", "structural_decision", "convention"],
    "build-test-agent": ["context", "structural_decision"],
    review: ["business_decision", "structural_decision", "convention", "context"],
    "reviewer-pool": ["business_decision", "structural_decision", "convention", "context"],
    "reviewer-code": ["business_decision", "structural_decision", "convention", "context"],
    "reviewer-security": ["business_decision", "structural_decision", "convention", "context"],
    "reviewer-performance": ["business_decision", "structural_decision", "convention", "context"],
    "reviewer-simplifier": ["business_decision", "structural_decision", "convention", "context"],
    ship: ["business_decision", "structural_decision", "context"],
    "ship-agent": ["business_decision", "structural_decision", "context"],
};
const REQUIRE_MANDATORY_RULES_STAGES = new Set([
    "requirements-analyst",
    "spec",
    "builder-check",
    "product-pass",
    "product-pass-agent",
    "story-writer",
    "design-pass",
    "design-pass-agent",
    "application-designer",
    "arch-pass",
    "arch-pass-agent",
    "workflow-planner",
    "unit-decomposer",
    "code-generator",
    "implementer",
    "task-reviewer",
    "fix-escalation",
    "build-test-agent",
    "review",
    "reviewer-pool",
    "reviewer-code",
    "reviewer-security",
    "reviewer-performance",
    "reviewer-simplifier",
    "ship",
    "ship-agent",
]);
const ALWAYS_UI_DESIGN_STAGES = new Set([
    "design-pass",
    "design-pass-agent",
    "application-designer",
]);
const UI_DESIGN_STAGES = new Set([
    "design-pass",
    "design-pass-agent",
    "application-designer",
    "code-generator",
    "implementer",
    "task-reviewer",
    "build",
    "reviewer-pool",
    "reviewer-code",
    "reviewer-performance",
    "review",
]);
const SEVERITY_RANK = {
    critical: 4,
    high: 3,
    medium: 2,
    low: 1,
};
function parseFrontmatterAndBody(raw) {
    const normalized = raw.replace(/\r\n/g, "\n");
    const allLines = normalized.split("\n");
    if (allLines[0]?.trim() === "---") {
        for (let i = 1; i < allLines.length; i++) {
            if (allLines[i]?.trim() === "---") {
                let frontmatter = null;
                try {
                    const parsed = YAML.parse(allLines.slice(1, i).join("\n"));
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                        frontmatter = parsed;
                    }
                }
                catch {
                    frontmatter = null;
                }
                return {
                    frontmatter,
                    bodyStartLineIdx: i + 1,
                    allLines,
                    bodyLines: allLines.slice(i + 1),
                };
            }
        }
    }
    return {
        frontmatter: null,
        bodyStartLineIdx: 0,
        allLines,
        bodyLines: allLines,
    };
}
/** Trim lower-priority fields first when serialized search payload exceeds `maxChars`. */
export function enforceSearchBudget(payload, maxChars) {
    if (JSON.stringify(payload).length <= maxChars)
        return payload;
    const out = { ...payload };
    const trimPriority = ["design_tokens", "active_decisions", "hits", "pitfalls", "global_rules"];
    const arrayKeys = trimPriority.filter((k) => Array.isArray(out[k]));
    const hasOutlines = out.outlines !== null &&
        typeof out.outlines === "object" &&
        !Array.isArray(out.outlines);
    const hasExcerpts = out.excerpts !== null &&
        typeof out.excerpts === "object" &&
        !Array.isArray(out.excerpts);
    if (arrayKeys.length === 0 && !hasOutlines && !hasExcerpts)
        return out;
    const clones = {};
    for (const k of arrayKeys) {
        clones[k] = [...out[k]];
    }
    const excerptsClone = hasExcerpts
        ? Object.fromEntries(Object.entries(out.excerpts).map(([k, v]) => [k, String(v ?? "")]))
        : null;
    const outlinesClone = hasOutlines
        ? Object.fromEntries(Object.entries(out.outlines).map(([k, v]) => [
            k,
            {
                ...v,
                ...(Array.isArray(v?.sections) ? { sections: [...v.sections] } : {}),
            },
        ]))
        : null;
    let omitted = 0;
    let outlinesTruncated = false;
    let excerptsTruncated = false;
    const currentLength = () => {
        const candidatePayload = { ...out, ...clones };
        if (excerptsClone) {
            if (Object.keys(excerptsClone).length > 0) {
                candidatePayload.excerpts = excerptsClone;
            }
            else {
                delete candidatePayload.excerpts;
            }
        }
        if (outlinesClone) {
            if (Object.keys(outlinesClone).length > 0) {
                candidatePayload.outlines = outlinesClone;
            }
            else {
                delete candidatePayload.outlines;
            }
        }
        if (excerptsTruncated) {
            candidatePayload.excerpts_truncated = true;
        }
        if (outlinesTruncated) {
            candidatePayload.outlines_truncated = true;
        }
        if (omitted > 0) {
            candidatePayload.budget_truncated = true;
            candidatePayload.omitted_count = omitted;
        }
        return JSON.stringify(candidatePayload).length;
    };
    const pruneExcerptsOnce = () => {
        if (!excerptsClone)
            return false;
        const keys = Object.keys(excerptsClone);
        if (keys.length === 0)
            return false;
        const lastKey = keys[keys.length - 1];
        const val = excerptsClone[lastKey] ?? "";
        if (val.length > 500) {
            excerptsClone[lastKey] = `${val.slice(0, Math.floor(val.length / 2))}...`;
            omitted += 1;
            excerptsTruncated = true;
            return true;
        }
        delete excerptsClone[lastKey];
        omitted += 1;
        excerptsTruncated = true;
        return true;
    };
    const pruneOutlinesOnce = () => {
        if (!outlinesClone)
            return false;
        const keys = Object.keys(outlinesClone);
        if (keys.length === 0)
            return false;
        // 1. Compact deep sections (level > 2) from the last document backward
        for (let i = keys.length - 1; i >= 0; i--) {
            const doc = outlinesClone[keys[i]];
            if (Array.isArray(doc.sections) && doc.sections.some((s) => Number(s.level ?? 1) > 2)) {
                const before = doc.sections.length;
                doc.sections = doc.sections.filter((s) => Number(s.level ?? 1) <= 2);
                omitted += Math.max(1, before - doc.sections.length);
                outlinesTruncated = true;
                return true;
            }
        }
        // 2. Pop trailing sections from the last document that still has sections
        for (let i = keys.length - 1; i >= 0; i--) {
            const doc = outlinesClone[keys[i]];
            if (Array.isArray(doc.sections) && doc.sections.length > 0) {
                doc.sections.pop();
                omitted += 1;
                outlinesTruncated = true;
                return true;
            }
        }
        // 3. Drop the last outline entry entirely
        const lastKey = keys[keys.length - 1];
        delete outlinesClone[lastKey];
        omitted += 1;
        outlinesTruncated = true;
        return true;
    };
    while (currentLength() > maxChars) {
        // Trim design_tokens and excerpts first, then prune outlines before touching pitfalls/global_rules.
        const preOutlineKey = ["design_tokens"].find((k) => (clones[k]?.length ?? 0) > 1);
        if (preOutlineKey) {
            clones[preOutlineKey].pop();
            omitted += 1;
            continue;
        }
        if (excerptsClone && Object.keys(excerptsClone).length > 0 && pruneExcerptsOnce()) {
            continue;
        }
        if (outlinesClone && Object.keys(outlinesClone).length > 0 && pruneOutlinesOnce()) {
            continue;
        }
        let candidate = arrayKeys.find((k) => clones[k].length > 1);
        if (!candidate) {
            const droppableToZero = new Set(["design_tokens", "active_decisions"]);
            candidate = arrayKeys.find((k) => droppableToZero.has(k) && clones[k].length > 0);
        }
        if (!candidate)
            break;
        clones[candidate].pop();
        omitted += 1;
    }
    for (const k of arrayKeys) {
        out[k] = clones[k];
    }
    if (excerptsClone) {
        if (Object.keys(excerptsClone).length > 0) {
            out.excerpts = excerptsClone;
        }
        else {
            delete out.excerpts;
        }
    }
    if (outlinesClone) {
        if (Object.keys(outlinesClone).length > 0) {
            out.outlines = outlinesClone;
        }
        else {
            delete out.outlines;
        }
    }
    if (Array.isArray(out.hits) && "total" in out) {
        out.total = out.hits.length;
    }
    if (excerptsTruncated) {
        out.excerpts_truncated = true;
    }
    if (outlinesTruncated) {
        out.outlines_truncated = true;
    }
    if (omitted > 0) {
        out.budget_truncated = true;
        out.omitted_count = omitted;
    }
    return out;
}
export function createMcpServer(ctx) {
    const server = new McpServer({
        name: "mcp2-core",
        title: "MCP 2.0 Core (Token-Saver Docs & Memory)",
        version: "0.3.1",
    }, {
        capabilities: {
            tools: {},
            resources: {},
            prompts: {},
        },
        instructions: "Query `search` (compact by default) before reading files or debugging. " +
            "Before UI work, check `memory://design-system` or `search(target=\"design_system\", detail_level=\"full\")` " +
            "(sync Figma via `design_system.sync_mcp` or `get_variable_defs`+`get_design_context`->`design_system.upsert`). " +
            "Use `execute` (`ops[]`) for `.yaml`/`.yml`/`.md` writes (`.json`/`.mdc`->`.yaml`). Pass `workspace_root` if no MCP roots.",
    });
    if (ctx.skillsCatalog) {
        ctx.skillsCatalog.attach(server);
    }
    let cachedRoots = null;
    try {
        server.server.setNotificationHandler("notifications/roots/list_changed", async () => {
            cachedRoots = null;
        });
    }
    catch {
        // Ignore on transports/protocol eras that disallow notification handlers.
    }
    const getClientRoots = async () => {
        if (cachedRoots !== null)
            return cachedRoots;
        const caps = server.server.getClientCapabilities();
        if (!caps?.roots) {
            cachedRoots = [];
            return cachedRoots;
        }
        try {
            const res = await server.server.listRoots(undefined, {
                signal: AbortSignal.timeout(1500),
            });
            const dirs = [];
            for (const r of res?.roots ?? []) {
                const dir = uriToExistingDir(String(r.uri ?? ""));
                if (dir && !dirs.includes(dir))
                    dirs.push(dir);
            }
            cachedRoots = dirs;
            return dirs;
        }
        catch {
            cachedRoots = [];
            return [];
        }
    };
    const resolveSessionWorkspace = async (opts) => {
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
            let chosen = roots[0];
            if (opts.projectIdHint) {
                const matched = roots.find((r) => deriveProjectId(r) === opts.projectIdHint);
                if (matched) {
                    chosen = matched;
                }
                else {
                    const dbProj = ctx.db.conn
                        .prepare("SELECT root_path FROM projects WHERE id = ?")
                        .get(opts.projectIdHint);
                    if (dbProj?.root_path) {
                        const normDb = path.resolve(dbProj.root_path).toLowerCase();
                        const rootMatch = roots.find((r) => path.resolve(r).toLowerCase() === normDb);
                        if (rootMatch)
                            chosen = rootMatch;
                    }
                }
            }
            return { workspaceRoot: chosen, source: "mcp_roots", roots };
        }
        if (!isLikelySystemOrHomeDir(ctx.settings.defaultWorkspace)) {
            return { workspaceRoot: ctx.settings.defaultWorkspace, source: "cwd", roots };
        }
        if (opts.projectIdHint) {
            const dbProj = ctx.db.conn
                .prepare("SELECT root_path FROM projects WHERE id = ?")
                .get(opts.projectIdHint);
            if (dbProj?.root_path &&
                fs.existsSync(dbProj.root_path) &&
                !isLikelySystemOrHomeDir(dbProj.root_path)) {
                return { workspaceRoot: path.resolve(dbProj.root_path), source: "db_project", roots };
            }
        }
        return { workspaceRoot: null, source: "unbound", roots };
    };
    server.registerTool("search", {
        title: "Search Memory & Knowledge",
        description: "Compact FTS5/vector RAG query across memory, code_knowledge, rules, design_system, templates, projects, policy, schema, or capabilities.",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
        inputSchema: z.object({
            target: z
                .enum([
                "memory",
                "code_knowledge",
                "rules",
                "design_system",
                "all",
                "capabilities",
                "templates",
                "projects",
                "policy",
                "schema",
                "stage_bundle",
                "doc_outline",
                "stats",
            ])
                .default("all"),
            query: z.string().default(""),
            project_id: optionalString(),
            workspace_root: optionalString(),
            stage: z
                .enum([
                "spec",
                "product-pass",
                "product-pass-agent",
                "story-writer",
                "design-pass",
                "design-pass-agent",
                "application-designer",
                "arch-pass",
                "arch-pass-agent",
                "workspace-scout",
                "requirements-analyst",
                "reverse-engineer",
                "builder-check",
                "plan",
                "build",
                "workflow-planner",
                "unit-decomposer",
                "code-generator",
                "implementer",
                "task-reviewer",
                "fix-escalation",
                "build-test-agent",
                "review",
                "reviewer-pool",
                "reviewer-code",
                "reviewer-security",
                "reviewer-performance",
                "reviewer-simplifier",
                "ship",
                "ship-agent",
            ])
                .optional(),
            unit: optionalString(),
            ui: z.boolean().optional(),
            path: optionalString(),
            section: optionalString(),
            outline_paths: optionalStringArray(),
            excerpt_paths: optionalStringArray(),
            kinds: optionalStringArray(),
            language: optionalString(),
            framework: optionalString(),
            tags: optionalStringArray(),
            scope: z.enum(["all", "global", "project"]).default("all"),
            status: z.enum(["active", "all"]).default("active"),
            mode: z.enum(["auto", "fts", "hybrid", "semantic"]).default("auto"),
            detail_level: z.enum(["compact", "full"]).default("compact"),
            include_links: z.boolean().default(false),
            max_age_days: z.number().int().min(0).max(3650).optional(),
            include_stale: z.boolean().optional(),
            limit: z.number().int().min(1).max(30).default(5),
            max_chars: z.number().int().min(300).max(50000).optional(),
        }),
    }, async (args) => {
        const wsRes = await resolveSessionWorkspace({
            explicitWorkspaceRoot: args.workspace_root ?? null,
            projectIdHint: args.project_id ?? null,
        });
        const scan = wsRes.workspaceRoot ? getCachedScan(ctx, wsRes.workspaceRoot) : null;
        const boot = wsRes.workspaceRoot
            ? ensureProjectBootstrapped(ctx.db, ctx.memory, wsRes.workspaceRoot, args.project_id ?? null, scan)
            : null;
        let payload;
        const activePolicy = boot?.prefs ? extractFilePolicy(boot.prefs) : null;
        if (args.target === "templates") {
            const q = args.query.trim().toLowerCase();
            let items = ctx.templates.catalog(scan?.template_dirs ?? []);
            if (q) {
                items = items.filter((t) => String(t.template).toLowerCase().includes(q) ||
                    String(t.description).toLowerCase().includes(q));
            }
            if (activePolicy) {
                const preset = getHarnessPreset(activePolicy.harness_profile);
                items = items.map((t) => {
                    const ext = String(t.ext ?? ".md").toLowerCase();
                    const allowedByPolicy = !activePolicy.blocked_extensions.includes(ext) &&
                        (activePolicy.managed_extensions.length === 0 ||
                            activePolicy.managed_extensions.includes(ext));
                    const harnesses = Array.isArray(t.harnesses) ? t.harnesses : [];
                    const recommended = harnesses.includes(activePolicy.harness_profile) ||
                        preset.recommended_templates.includes(String(t.template));
                    return {
                        ...t,
                        allowed_by_policy: allowedByPolicy,
                        recommended_for_harness: recommended,
                    };
                });
                if (!q) {
                    items.sort((a, b) => Number(Boolean(b.allowed_by_policy)) - Number(Boolean(a.allowed_by_policy)) ||
                        Number(Boolean(b.recommended_for_harness)) -
                            Number(Boolean(a.recommended_for_harness)));
                }
            }
            const capped = items.slice(0, Math.max(1, Math.min(args.limit, ctx.settings.maxSearchLimit)));
            const formattedTemplates = args.detail_level === "full"
                ? capped
                : capped.map((t) => {
                    const req = Array.isArray(t.required) ? t.required : [];
                    const opt = Array.isArray(t.optional) ? t.optional : [];
                    return {
                        template: t.template,
                        ext: t.ext ?? ".md",
                        ...(req.length > 0 ? { required: req } : {}),
                        ...(opt.length > 0 && (q || t.source === "workspace")
                            ? { vars: opt.slice(0, 12) }
                            : {}),
                        ...(t.allowed_by_policy === false ? { allowed_by_policy: false } : {}),
                        ...(t.recommended_for_harness ? { recommended_for_harness: true } : {}),
                    };
                });
            payload = {
                templates: formattedTemplates,
                total_available: items.length,
                ...(activePolicy && args.detail_level === "full" ? { file_policy: activePolicy } : {}),
            };
        }
        else if (args.target === "policy") {
            const harnessForRules = activePolicy?.harness_profile ?? (args.framework ?? null);
            const applicableRules = ctx.rules.list({
                harness: harnessForRules,
                enabledOnly: true,
                detailLevel: args.detail_level,
                includeLinks: args.include_links,
                limit: 15,
            });
            if (activePolicy) {
                const preset = getHarnessPreset(activePolicy.harness_profile);
                payload = {
                    configured: Boolean(boot?.prefs.configured),
                    file_policy: activePolicy,
                    preset_notes: preset.format_notes,
                    recommended_templates: preset.recommended_templates,
                    ...(applicableRules.length > 0 ? { active_global_rules: applicableRules } : {}),
                };
            }
            else {
                const preset = getHarnessPreset(args.language ?? "generic");
                payload = {
                    configured: false,
                    workspace_status: "unbound",
                    default_preset: preset,
                    ...(applicableRules.length > 0 ? { active_global_rules: applicableRules } : {}),
                };
            }
        }
        else if (args.target === "rules") {
            const rules = ctx.rules.list({
                query: args.query,
                categories: args.kinds ?? null,
                harness: args.scope === "global"
                    ? null
                    : (args.framework ?? activePolicy?.harness_profile ?? null),
                extension: args.language ?? null,
                tags: args.tags ?? null,
                enabledOnly: args.status !== "all",
                detailLevel: args.detail_level,
                includeLinks: args.include_links,
                limit: args.limit,
            });
            payload = {
                global_rules: rules,
                total: rules.length,
            };
        }
        else if (args.target === "schema") {
            payload = describeKnowledgeSchema(ctx.db);
        }
        else if (args.target === "capabilities") {
            const q = args.query.trim().toLowerCase();
            let items = CAPABILITIES_CATALOG;
            if (q) {
                items = items.filter((c) => c.op.toLowerCase().includes(q) || c.args.toLowerCase().includes(q));
            }
            payload = { capabilities: items };
        }
        else if (args.target === "projects") {
            const idx = ctx.memory.getIndex();
            const q = args.query.trim().toLowerCase();
            let projects = idx.projects ?? [];
            if (q) {
                projects = projects.filter((p) => String(p.id ?? "").toLowerCase().includes(q) ||
                    String(p.name ?? "").toLowerCase().includes(q) ||
                    String(p.root_path ?? "").toLowerCase().includes(q));
            }
            payload = {
                projects: projects.slice(0, Math.max(1, Math.min(args.limit, 25))),
                active_workspace: wsRes.workspaceRoot,
                workspace_source: wsRes.source,
            };
        }
        else if (args.target === "stats") {
            payload = {
                token_metrics: ctx.db.getTokenMetrics(),
                schema_counts: describeKnowledgeSchema(ctx.db).counts,
            };
        }
        else if (args.target === "doc_outline") {
            if (!wsRes.workspaceRoot) {
                throw new Error("search(target='doc_outline') requires an active workspace directory. Pass `workspace_root`.");
            }
            const rawTarget = (args.path ?? args.query).trim();
            if (!rawTarget) {
                throw new Error("search(target='doc_outline') requires `path` (or `query`).");
            }
            const docsDir = String(boot?.prefs.docs_dir ?? "docs");
            const relPath = resolveDocPath(rawTarget, docsDir);
            const absPath = resolveSafePath(wsRes.workspaceRoot, relPath);
            if (!fs.existsSync(absPath)) {
                throw new Error(`Document not found: ${relPath}`);
            }
            const rawContent = fs.readFileSync(absPath, "utf8");
            const sha256 = crypto.createHash("sha256").update(rawContent, "utf8").digest("hex");
            const { frontmatter, bodyStartLineIdx, allLines, bodyLines } = parseFrontmatterAndBody(rawContent);
            const parsedSections = parseMarkdownSections(bodyLines);
            const sections = parsedSections.map((s) => ({
                level: s.level,
                title: s.title,
                line: s.headingLine + bodyStartLineIdx + 1,
                end_line: s.endLine + bodyStartLineIdx,
            }));
            if (args.section && args.section.trim()) {
                const want = args.section.trim().toLowerCase();
                const idx = parsedSections.findIndex((s) => s.title.toLowerCase() === want);
                const matchedIdx = idx >= 0
                    ? idx
                    : parsedSections.findIndex((s) => s.title.toLowerCase().includes(want));
                if (matchedIdx < 0) {
                    throw new Error(`Section not found in ${relPath}: ${args.section}`);
                }
                const matched = parsedSections[matchedIdx];
                let sectionText = bodyLines.slice(matched.headingLine, matched.endLine).join("\n");
                const maxLen = args.max_chars ?? undefined;
                if (maxLen && sectionText.length > maxLen) {
                    sectionText = `${sectionText.slice(0, Math.max(0, maxLen - 16))}\n...[truncated]`;
                }
                payload = {
                    path: relPath,
                    frontmatter,
                    section: matched.title,
                    content: sectionText,
                    sha256,
                };
            }
            else {
                payload = {
                    path: relPath,
                    frontmatter,
                    sections,
                    sha256,
                    total_lines: allLines.length,
                };
            }
        }
        else if (args.target === "stage_bundle") {
            const stage = args.stage ?? "build";
            const harnessProfile = activePolicy?.harness_profile ?? "aidlc";
            const effectivePid = args.project_id ?? boot?.projectId ?? null;
            const unitOrQuery = [args.query, args.unit].filter(Boolean).join(" ");
            const ruleLimit = Math.min(args.limit, 10);
            const matchedRules = ctx.rules.list({
                query: args.query,
                harness: harnessProfile,
                extension: args.language ?? null,
                enabledOnly: true,
                detailLevel: args.detail_level,
                includeLinks: args.include_links,
                limit: ruleLimit,
            });
            const isSpecStage = REQUIRE_MANDATORY_RULES_STAGES.has(stage);
            let globalRules = matchedRules;
            if (isSpecStage || (args.query.trim() && matchedRules.length === 0)) {
                const allActiveRules = ctx.rules.list({
                    query: "",
                    harness: harnessProfile,
                    extension: args.language ?? null,
                    enabledOnly: true,
                    detailLevel: args.detail_level,
                    includeLinks: args.include_links,
                    limit: Math.max(ruleLimit, 20),
                });
                if (isSpecStage) {
                    const seenIds = new Set();
                    const mergedRules = [];
                    for (const r of allActiveRules) {
                        if (r.enforcement === "required") {
                            const id = String(r.id ?? "");
                            if (!id || !seenIds.has(id)) {
                                if (id)
                                    seenIds.add(id);
                                mergedRules.push(r);
                            }
                        }
                    }
                    for (const r of matchedRules) {
                        const id = String(r.id ?? "");
                        if (!id || !seenIds.has(id)) {
                            if (id)
                                seenIds.add(id);
                            mergedRules.push(r);
                        }
                    }
                    if (mergedRules.length === 0) {
                        mergedRules.push(...allActiveRules);
                    }
                    globalRules = mergedRules.slice(0, ruleLimit);
                }
                else {
                    globalRules = allActiveRules.slice(0, ruleLimit);
                }
            }
            const stageKinds = STAGE_MEMORY_KINDS[stage] ?? ["context", "structural_decision"];
            let memRes = ctx.searchEngine.search({
                target: "memory",
                query: args.query,
                projectId: effectivePid,
                kinds: stageKinds,
                status: "active",
                mode: args.mode,
                detailLevel: args.detail_level,
                includeLinks: args.include_links,
                limit: Math.min(args.limit, 8),
            });
            if (args.query.trim() &&
                (!Array.isArray(memRes.hits) || memRes.hits.length === 0)) {
                memRes = ctx.searchEngine.search({
                    target: "memory",
                    query: "",
                    projectId: effectivePid,
                    kinds: stageKinds,
                    status: "active",
                    mode: "fts",
                    detailLevel: args.detail_level,
                    includeLinks: args.include_links,
                    limit: Math.min(args.limit, 8),
                });
            }
            const activeDecisions = Array.isArray(memRes.hits) ? memRes.hits : [];
            let kbRes = ctx.searchEngine.search({
                target: "code_knowledge",
                query: unitOrQuery,
                projectId: effectivePid,
                language: args.language ?? null,
                framework: args.framework ?? null,
                scope: "all",
                status: "active",
                mode: args.mode,
                detailLevel: args.detail_level,
                includeLinks: false,
                maxAgeDays: args.max_age_days ?? null,
                includeStale: args.include_stale,
                limit: Math.max(args.limit, 10),
            });
            if (unitOrQuery.trim() && (!Array.isArray(kbRes.hits) || kbRes.hits.length === 0)) {
                kbRes = ctx.searchEngine.search({
                    target: "code_knowledge",
                    query: "",
                    projectId: effectivePid,
                    language: args.language ?? null,
                    framework: args.framework ?? null,
                    scope: "all",
                    status: "active",
                    mode: "fts",
                    detailLevel: args.detail_level,
                    includeLinks: false,
                    maxAgeDays: args.max_age_days ?? null,
                    includeStale: args.include_stale,
                    limit: Math.max(args.limit, 10),
                });
            }
            const rawPitfalls = Array.isArray(kbRes.hits)
                ? [...kbRes.hits]
                : [];
            rawPitfalls.sort((a, b) => {
                const scoreA = (SEVERITY_RANK[String(a.severity ?? "medium")] ?? 2) +
                    Number(a.bump_count ?? 0) * 0.5;
                const scoreB = (SEVERITY_RANK[String(b.severity ?? "medium")] ?? 2) +
                    Number(b.bump_count ?? 0) * 0.5;
                return scoreB - scoreA;
            });
            const pitfalls = rawPitfalls.slice(0, args.limit);
            const pitfallIds = pitfalls
                .map((p) => (typeof p.id === "string" ? p.id : ""))
                .filter(Boolean);
            if (pitfallIds.length > 0) {
                const linkMap = getLinksForIds(ctx.db, pitfallIds);
                for (const p of pitfalls) {
                    const id = String(p.id ?? "");
                    const enforced = (linkMap.get(id) ?? []).filter((l) => l.relation === "enforced_by");
                    if (enforced.length > 0) {
                        p.enforced_by = enforced;
                    }
                }
            }
            const includeDesign = ALWAYS_UI_DESIGN_STAGES.has(stage) || (Boolean(args.ui) && UI_DESIGN_STAGES.has(stage));
            let designTokens = [];
            if (includeDesign) {
                let dsRes = ctx.searchEngine.search({
                    target: "design_system",
                    query: unitOrQuery,
                    projectId: effectivePid,
                    scope: "all",
                    status: "active",
                    mode: args.mode,
                    detailLevel: args.detail_level,
                    includeLinks: false,
                    limit: args.limit,
                });
                if (unitOrQuery.trim() && (!Array.isArray(dsRes.hits) || dsRes.hits.length === 0)) {
                    dsRes = ctx.searchEngine.search({
                        target: "design_system",
                        query: "",
                        projectId: effectivePid,
                        scope: "all",
                        status: "active",
                        mode: "fts",
                        detailLevel: args.detail_level,
                        includeLinks: false,
                        limit: args.limit,
                    });
                }
                designTokens = Array.isArray(dsRes.hits) ? dsRes.hits : [];
            }
            let outlines;
            if (wsRes.workspaceRoot && Array.isArray(args.outline_paths) && args.outline_paths.length > 0) {
                const docsDir = String(boot?.prefs.docs_dir ?? "docs");
                outlines = {};
                for (const rawP of args.outline_paths.slice(0, 3)) {
                    const cleanP = String(rawP ?? "").trim();
                    if (!cleanP)
                        continue;
                    try {
                        const relP = resolveDocPath(cleanP, docsDir);
                        const absP = resolveSafePath(wsRes.workspaceRoot, relP);
                        if (!fs.existsSync(absP))
                            continue;
                        const rawDoc = fs.readFileSync(absP, "utf8");
                        const { frontmatter, bodyStartLineIdx, bodyLines } = parseFrontmatterAndBody(rawDoc);
                        const parsedSecs = parseMarkdownSections(bodyLines).map((s) => ({
                            level: s.level,
                            title: s.title,
                            line: s.headingLine + bodyStartLineIdx + 1,
                            end_line: s.endLine + bodyStartLineIdx,
                        }));
                        outlines[relP] = { frontmatter, sections: parsedSecs };
                    }
                    catch {
                        // Skip invalid or out-of-sandbox outline_paths safely without failing stage_bundle
                    }
                }
                if (Object.keys(outlines).length === 0)
                    outlines = undefined;
            }
            let excerpts;
            if (wsRes.workspaceRoot && Array.isArray(args.excerpt_paths) && args.excerpt_paths.length > 0) {
                const docsDir = String(boot?.prefs.docs_dir ?? "docs");
                excerpts = {};
                for (const rawP of args.excerpt_paths.slice(0, 2)) {
                    const cleanP = String(rawP ?? "").trim();
                    if (!cleanP)
                        continue;
                    try {
                        const relP = resolveDocPath(cleanP, docsDir);
                        const absP = resolveSafePath(wsRes.workspaceRoot, relP);
                        if (!fs.existsSync(absP))
                            continue;
                        const rawDoc = fs.readFileSync(absP, "utf8");
                        const { bodyLines } = parseFrontmatterAndBody(rawDoc);
                        const bodyText = bodyLines.join("\n").trim();
                        if (!bodyText)
                            continue;
                        excerpts[relP] =
                            bodyText.length <= 1400 ? bodyText : `${bodyText.slice(0, 1397)}...`;
                    }
                    catch {
                        // Skip invalid or out-of-sandbox excerpt_paths safely without failing stage_bundle
                    }
                }
                if (Object.keys(excerpts).length === 0)
                    excerpts = undefined;
            }
            payload = {
                project_id: effectivePid,
                stage,
                harness_profile: harnessProfile,
                global_rules: globalRules,
                active_decisions: activeDecisions,
                pitfalls,
                design_tokens: designTokens,
                ...(outlines ? { outlines } : {}),
                ...(excerpts ? { excerpts } : {}),
            };
        }
        else {
            const effectiveSearchPid = args.project_id ?? (args.scope === "project" ? boot?.projectId ?? null : null);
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
                includeLinks: args.include_links,
                maxAgeDays: args.max_age_days ?? null,
                includeStale: args.include_stale,
                limit: args.limit,
            });
            if (args.target === "all") {
                const matchingRules = ctx.rules.list({
                    query: args.query,
                    harness: activePolicy?.harness_profile ?? null,
                    tags: args.tags ?? null,
                    enabledOnly: args.status !== "all",
                    detailLevel: args.detail_level,
                    includeLinks: args.include_links,
                    limit: Math.min(args.limit, 5),
                });
                if (matchingRules.length > 0) {
                    payload.global_rules = matchingRules;
                }
            }
        }
        if (boot?.projectId) {
            payload.active_project_id = boot.projectId;
            payload.workspace_source = wsRes.source;
        }
        if (boot?.onboarding && args.target !== "schema" && args.target !== "stats") {
            payload.onboarding = boot.onboarding;
        }
        else if (!wsRes.workspaceRoot &&
            args.target !== "projects" &&
            args.target !== "schema" &&
            args.target !== "stats" &&
            args.target !== "rules" &&
            args.target !== "design_system") {
            const idx = ctx.memory.getIndex();
            const known = (idx.projects ?? [])
                .slice(0, 8)
                .map((p) => ({ id: p.id, name: p.name }));
            payload.workspace_status = "unbound";
            if (known.length > 0)
                payload.known_projects = known;
            payload.workspace_hint =
                "No project folder open (no MCP roots / non-project cwd). Pass `workspace_root` or `project_id` to target a project.";
        }
        const effectiveBudget = args.max_chars ?? (args.detail_level === "compact" ? 4500 : undefined);
        const boundedPayload = effectiveBudget !== undefined
            ? enforceSearchBudget(payload, effectiveBudget)
            : payload;
        return {
            content: [{ type: "text", text: JSON.stringify(boundedPayload) }],
        };
    });
    server.registerTool("execute", {
        title: "Execute Batch Operations",
        description: "Batch `ops[]` for `.yaml`/`.yml`/`.md` docs (`doc.create`, `md.section`, `yaml.patch`), memory, rules, code_knowledge, links, design_system, workspace config, or embeddings. See `search(target='capabilities')`.",
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
        },
        inputSchema: z.object({
            ops: z
                .array(z.looseObject({
                op: z
                    .string()
                    .describe("doc.create | yaml.patch | md.section | json.patch | memory.upsert | " +
                    "memory.supersede | memory.link | knowledge.record | knowledge.bump | " +
                    "rule.upsert | rule.toggle | rule.delete | " +
                    "design_system.configure | design_system.upsert | design_system.import | design_system.export | design_system.sync_mcp | design_system.check | design_system.delete | " +
                    "memory.export_docs | workspace.configure | workspace.bootstrap | knowledge.reindex_embeddings"),
            }))
                .min(1),
            workspace_root: optionalString(),
            dry_run: z.boolean().default(false),
            response_mode: z.enum(["compact", "ack"]).default("compact"),
        }),
    }, async (args) => {
        if (args.ops.length > ctx.settings.maxBatchOps) {
            throw new Error(`Batch size ${args.ops.length} exceeds MCP2_MAX_BATCH_OPS=${ctx.settings.maxBatchOps}.`);
        }
        const firstProjectHint = args.ops
            .map((item) => item.project_id)
            .find((v) => typeof v === "string" && v.trim().length > 0) ?? null;
        const wsRes = await resolveSessionWorkspace({
            explicitWorkspaceRoot: args.workspace_root ?? null,
            projectIdHint: firstProjectHint,
        });
        const wsRoot = wsRes.workspaceRoot;
        const dryRun = Boolean(args.dry_run);
        const scan = wsRoot ? getCachedScan(ctx, wsRoot) : null;
        const boot = wsRoot
            ? ensureProjectBootstrapped(ctx.db, ctx.memory, wsRoot, firstProjectHint, scan)
            : null;
        const projectId = boot?.projectId ?? firstProjectHint ?? null;
        const seededEntries = boot?.seededEntries ?? [];
        let prefs = boot?.prefs ?? {};
        const onboarding = boot?.onboarding ?? null;
        const results = [];
        let shouldSyncHarness = false;
        let configuredInBatch = false;
        for (const item of args.ops) {
            const opName = String(item.op ?? "").trim();
            const res = await runOp(ctx, item, wsRoot, projectId, prefs, scan?.template_dirs ?? [], dryRun);
            if (["memory.upsert", "memory.supersede", "knowledge.record"].includes(opName)) {
                shouldSyncHarness = true;
            }
            if (opName === "doc.create" && !dryRun) {
                invalidateScanCache(ctx, wsRoot);
            }
            if (opName === "workspace.configure" && !dryRun) {
                invalidateScanCache(ctx, wsRoot);
                configuredInBatch = true;
                if (res.prefs && typeof res.prefs === "object") {
                    prefs = res.prefs;
                }
            }
            results.push(compactOpResult(res));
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
        const blockedCount = results.filter((r) => r.status === "blocked").length;
        if (args.response_mode === "ack" && blockedCount === 0) {
            const pathSet = new Set();
            const idSet = new Set();
            for (const r of results) {
                if (typeof r.path === "string" && r.path)
                    pathSet.add(r.path);
                if (typeof r.id === "string" && r.id)
                    idSet.add(r.id);
                if (Array.isArray(r.captured_memory_ids)) {
                    for (const cid of r.captured_memory_ids) {
                        if (typeof cid === "string" && cid)
                            idSet.add(cid);
                    }
                }
                if (Array.isArray(r.entry_ids)) {
                    for (const eid of r.entry_ids) {
                        if (typeof eid === "string" && eid)
                            idSet.add(eid);
                    }
                }
                if (Array.isArray(r.entries)) {
                    for (const e of r.entries) {
                        if (typeof e?.id === "string" && e.id)
                            idSet.add(e.id);
                    }
                }
            }
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            ok: true,
                            ops_count: results.length,
                            paths: Array.from(pathSet),
                            created_ids: Array.from(idSet),
                        }),
                    },
                ],
            };
        }
        const payload = {
            project_id: projectId,
            workspace_source: wsRes.source,
            results,
        };
        if (blockedCount > 0) {
            payload.policy_blocked_count = blockedCount;
        }
        if (seededEntries.length > 0) {
            payload.bootstrapped_entries = seededEntries;
        }
        if (onboarding && !configuredInBatch) {
            payload.onboarding = onboarding;
        }
        return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            ...(blockedCount > 0 ? { isError: true } : {}),
        };
    });
    server.registerResource("memory-index", "memory://index", {
        description: "Compact index of projects, active decisions, and top reusable knowledge.",
        mimeType: "application/json",
    }, async (uri) => ({
        contents: [
            {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify(ctx.memory.getIndex()),
            },
        ],
    }));
    server.registerResource("memory-project", new ResourceTemplate("memory://project/{project_id}", {
        list: async () => {
            const rows = ctx.db.conn
                .prepare("SELECT id, name FROM projects ORDER BY updated_at DESC LIMIT 25")
                .all();
            return {
                resources: rows.map((r) => ({
                    uri: `memory://project/${encodeURIComponent(r.id)}`,
                    name: `Memory: ${r.name} (${r.id})`,
                    description: `Active context, decisions, and workspace prefs for ${r.name}`,
                    mimeType: "application/json",
                })),
            };
        },
    }), {
        description: "Active context, decisions, and workspace preferences for a specific project.",
        mimeType: "application/json",
    }, async (uri, variables) => {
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
    });
    server.registerResource("templates-catalog", "templates://catalog", {
        description: "Available Eta templates (render `.yaml`/`.yml` natively or `.md` documentation).",
        mimeType: "application/json",
    }, async (uri) => ({
        contents: [
            {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify({ templates: ctx.templates.catalog() }),
            },
        ],
    }));
    server.registerResource("memory-rules", "memory://rules", {
        description: "Project-independent global rules applied across all repositories and harnesses.",
        mimeType: "application/json",
    }, async (uri) => ({
        contents: [
            {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify({
                    global_rules: ctx.rules.list({ enabledOnly: true, limit: 50 }),
                }),
            },
        ],
    }));
    server.registerResource("memory-schema", "memory://schema", {
        description: "SQLite tables, foreign keys, knowledge_links graph relations, and per-harness taxonomy.",
        mimeType: "application/json",
    }, async (uri) => ({
        contents: [
            {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify(describeKnowledgeSchema(ctx.db)),
            },
        ],
    }));
    server.registerResource("memory-design-system", "memory://design-system", {
        description: "Compact index of the shared team Design System (tokens, components, guidelines) for RAG lookup.",
        mimeType: "application/json",
    }, async (uri) => ({
        contents: [
            {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify(ctx.designSystem.getCatalogSummary()),
            },
        ],
    }));
    server.registerResource("memory-stats", "memory://stats", {
        description: "Persistent token savings metrics and database entity counts.",
        mimeType: "application/json",
    }, async (uri) => ({
        contents: [
            {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify({
                    token_metrics: ctx.db.getTokenMetrics(),
                    schema_counts: describeKnowledgeSchema(ctx.db).counts,
                }),
            },
        ],
    }));
    server.registerPrompt("context", {
        title: "Load Project & Error Context",
        description: "Load active project decisions, stack, and relevant code knowledge via mcp2-core.",
        argsSchema: {
            topic: z.string().optional(),
            project_id: z.string().optional(),
        },
    }, async ({ topic, project_id }) => ({
        messages: [
            {
                role: "user",
                content: {
                    type: "text",
                    text: `Usa mcp2-core:search para cargar el contexto activo` +
                        (project_id ? ` del proyecto "${project_id}"` : "") +
                        (topic ? ` sobre "${topic}"` : "") +
                        ` (target="all", detail_level="compact", limit=6) antes de proponer cambios o investigar archivos.`,
                },
            },
        ],
    }));
    server.registerPrompt("setup", {
        title: "Configure Workspace Preferences",
        description: "Run onboarding on the active repository and persist docs/extensions/auto-capture prefs.",
        argsSchema: {
            workspace_root: z.string().optional(),
        },
    }, async ({ workspace_root }) => ({
        messages: [
            {
                role: "user",
                content: {
                    type: "text",
                    text: `Ejecuta mcp2-core:search(target="policy"` +
                        (workspace_root ? `, workspace_root=${JSON.stringify(workspace_root)}` : "") +
                        `). Si devuelve onboarding.needs_setup=true, pregúntame qué harness/formato prefiero, ` +
                        `qué extensiones/rutas debe crear el MCP y cuáles NO, dónde guardar los docs y si activar auto_capture, ` +
                        `y guárdalo con mcp2-core:execute(ops=[{"op":"workspace.configure", "sync_rules": true, ...}]).`,
                },
            },
        ],
    }));
    server.registerPrompt("save", {
        title: "Save Decision or Error Fix",
        description: "Persist a business/architecture decision or verified bugfix into shared SQLite memory.",
        argsSchema: {
            summary: z.string(),
            kind: z.string().optional(),
        },
    }, async ({ summary, kind }) => ({
        messages: [
            {
                role: "user",
                content: {
                    type: "text",
                    text: `Guarda esto en la memoria persistente usando mcp2-core:execute: ` +
                        `${kind ? `[kind=${kind}] ` : ""}"${summary}". Usa memory.upsert o knowledge.record ` +
                        `con tags bilingües (ES/EN).`,
                },
            },
        ],
    }));
    server.registerPrompt("doc", {
        title: "Create or Patch YAML/Markdown Doc via MCP",
        description: "Generate or partially update .yaml/.yml and .md files via templates, AST patches, and Markdown section patches.",
        argsSchema: {
            goal: z.string(),
            path: z.string().optional(),
        },
    }, async ({ goal, path: docPath }) => ({
        messages: [
            {
                role: "user",
                content: {
                    type: "text",
                    text: `Consulta primero mcp2-core:search(target="templates") y luego usa mcp2-core:execute ` +
                        `(doc.create, md.section o yaml.patch; solo se escriben .yaml/.yml y .md en disco) ` +
                        `para: "${goal}"` +
                        (docPath ? ` (ruta sugerida: "${docPath}")` : "") +
                        `.`,
                },
            },
        ],
    }));
    server.registerPrompt("design-system", {
        title: "Capture, Query, Sync Figma, or Share Team Design System",
        description: "Interactive guide for designers & devs to save, sync from Figma MCP, query (RAG), export, or import a team Design System.",
        argsSchema: {
            mode: z.string().optional(),
            topic: z.string().optional(),
        },
    }, async ({ mode, topic }) => {
        const m = (mode ?? "").trim().toLowerCase();
        let promptText;
        if (m === "sync-figma" || m === "figma") {
            promptText =
                `Sincroniza el sistema de diseño desde Figma hacia el RAG de mcp2-core` +
                    (topic ? ` (${topic})` : "") +
                    `. Si el usuario tiene Figma Desktop MCP local activo (por defecto http://127.0.0.1:3845/mcp), llama directo a ` +
                    `execute(ops=[{"op":"design_system.sync_mcp", "mcp_url": "http://127.0.0.1:3845/mcp"${topic ? `, "figma_url": ${JSON.stringify(topic)}` : ""}}]). ` +
                    `Si el usuario está autenticado contra el Figma MCP remoto oficial (https://mcp.figma.com/mcp con OAuth) en este cliente, actúa como Agente Puente: ` +
                    `consulta primero las tools de Figma (get_variable_defs y get_design_context) sobre la selección o URL indicada y guarda cada grupo de tokens, componente y regla Do/Don't en mcp2-core con design_system.configure + design_system.upsert (manteniendo source_ref con la URL de Figma).`;
        }
        else if (m === "import") {
            promptText = `Importa este sistema de diseño en mcp2-core usando execute(ops=[{"op":"design_system.import", ...}]) (soporta design-system.yaml, Figma/W3C tokens JSON o guía Markdown)${topic ? ` desde "${topic}"` : ""}.`;
        }
        else if (m === "export") {
            promptText = `Exporta el sistema de diseño activo de mcp2-core con execute(ops=[{"op":"design_system.export", "path": "design-system.yaml"}]) para poder enviarlo al equipo de desarrollo.`;
        }
        else {
            promptText =
                `Guíame paso a paso en lenguaje sencillo (sin tecnicismos) para guardar, sincronizar desde Figma o consultar nuestro sistema de diseño en mcp2-core${topic ? ` sobre "${topic}"` : ""}. ` +
                    `Lee memory://design-system o search(target="design_system") primero; si quieren traerlo desde Figma, usa design_system.sync_mcp (Figma Desktop MCP) o lee el MCP de Figma conectado en este cliente (get_variable_defs / get_design_context) y guárdalo con design_system.upsert; si es captura guiada, hazme preguntas simples (colores, tipografía, espaciado, botones/componentes, reglas) y guarda cada bloque como chunk RAG con design_system.upsert.`;
        }
        return {
            messages: [
                {
                    role: "user",
                    content: {
                        type: "text",
                        text: promptText,
                    },
                },
            ],
        };
    });
    return server;
}
