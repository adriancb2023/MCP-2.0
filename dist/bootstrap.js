#!/usr/bin/env node
/** Automatic workspace stack scanner, project memory seeder, and `mcp2-init` CLI. */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import YAML from "yaml";
import { deriveProjectId, isDirectCliRun, isLikelySystemOrHomeDir, loadSettings } from "./config.js";
import { extractFilePolicy, getHarnessPreset } from "./file_policy.js";
import { applyHarnessConfigs, buildClientConfigSnippets, inspectEnvironment, SUPPORTED_HARNESSES, } from "./harness_adapters.js";
import { Database } from "./memory_engine/db.js";
import { MemoryStore } from "./memory_engine/memory_store.js";
export function scanWorkspaceStack(workspaceRoot) {
    const root = path.resolve(workspaceRoot);
    const stack = [];
    const commands = {};
    const services = [];
    const sourceFiles = [];
    const addStack = (item) => {
        const norm = item.trim().toLowerCase();
        if (norm && !stack.includes(norm))
            stack.push(norm);
    };
    const pkgJsonPath = path.join(root, "package.json");
    if (fs.existsSync(pkgJsonPath)) {
        sourceFiles.push("package.json");
        addStack("node");
        try {
            const data = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
            const deps = { ...(data.dependencies ?? {}), ...(data.devDependencies ?? {}) };
            for (const pkg of [
                "typescript",
                "react",
                "next",
                "vue",
                "vitest",
                "jest",
                "eslint",
                "vite",
                "hono",
                "zod",
            ]) {
                if (pkg in deps)
                    addStack(pkg);
            }
            for (const key of ["dev", "build", "test", "lint"]) {
                if (data.scripts && key in data.scripts) {
                    commands[key] ??= `npm run ${key}`;
                }
            }
        }
        catch {
            // ignore invalid package.json
        }
    }
    if (fs.existsSync(path.join(root, "tsconfig.json"))) {
        sourceFiles.push("tsconfig.json");
        addStack("typescript");
    }
    const pyproject = path.join(root, "pyproject.toml");
    if (fs.existsSync(pyproject)) {
        sourceFiles.push("pyproject.toml");
        addStack("python");
        const raw = fs.readFileSync(pyproject, "utf8").toLowerCase();
        for (const pkg of ["fastapi", "django", "flask", "pydantic", "pytest", "ruff"]) {
            if (raw.includes(pkg))
                addStack(pkg);
        }
        if (raw.includes("pytest"))
            commands.test ??= "uv run pytest";
        if (raw.includes("ruff"))
            commands.lint ??= "uv run ruff check .";
    }
    if (fs.existsSync(path.join(root, "Cargo.toml"))) {
        sourceFiles.push("Cargo.toml");
        addStack("rust");
        commands.test ??= "cargo test";
    }
    if (fs.existsSync(path.join(root, "go.mod"))) {
        sourceFiles.push("go.mod");
        addStack("go");
        commands.test ??= "go test ./...";
    }
    for (const composeName of [
        "docker-compose.yml",
        "docker-compose.yaml",
        "compose.yml",
        "compose.yaml",
    ]) {
        const composeFile = path.join(root, composeName);
        if (fs.existsSync(composeFile)) {
            sourceFiles.push(composeName);
            addStack("docker");
            try {
                const parsed = YAML.parse(fs.readFileSync(composeFile, "utf8"));
                if (parsed?.services && typeof parsed.services === "object") {
                    services.push(...Object.keys(parsed.services).slice(0, 10));
                }
            }
            catch {
                // ignore invalid yaml during scan
            }
            break;
        }
    }
    if (fs.existsSync(path.join(root, "README.md"))) {
        sourceFiles.push("README.md");
    }
    let harnessProfile = "generic";
    if (fs.existsSync(path.join(root, ".factory")) ||
        fs.existsSync(path.join(root, "core", "config", "mcp.yaml")) ||
        fs.existsSync(path.join(root, "core", "contracts", "state-machine.schema.yaml")) ||
        fs.existsSync(path.join(root, ".aidlc-orchestrator")) ||
        fs.existsSync(path.join(root, ".aidlc-env")) ||
        fs.existsSync(path.join(root, "aidlc-docs"))) {
        harnessProfile = "aidlc";
    }
    else if (fs.existsSync(path.join(root, ".harness"))) {
        harnessProfile = "apex-harness";
    }
    else if (fs.existsSync(path.join(root, ".claude")) || fs.existsSync(path.join(root, "CLAUDE.md"))) {
        harnessProfile = "claude";
    }
    else if (fs.existsSync(path.join(root, ".cursor")) || fs.existsSync(path.join(root, ".cursorrules"))) {
        harnessProfile = "cursor";
    }
    else if (fs.existsSync(path.join(root, ".vscode")) ||
        fs.existsSync(path.join(root, ".github", "copilot-instructions.md"))) {
        harnessProfile = "vscode";
    }
    else if (fs.existsSync(path.join(root, "opencode.json")) ||
        fs.existsSync(path.join(root, "opencode.jsonc"))) {
        harnessProfile = "opencode";
    }
    else if (fs.existsSync(path.join(root, ".windsurf")) || fs.existsSync(path.join(root, ".windsurfrules"))) {
        harnessProfile = "windsurf";
    }
    else if (fs.existsSync(path.join(root, ".roo"))) {
        harnessProfile = "roo";
    }
    else if (fs.existsSync(path.join(root, ".clinerules"))) {
        harnessProfile = "cline";
    }
    const suggestedDocsDir = harnessProfile === "aidlc" || fs.existsSync(path.join(root, "aidlc-docs"))
        ? "aidlc-docs"
        : "docs";
    const templateDirs = [];
    for (const relTpl of [
        ".factory/templates",
        "core/templates",
        ".aidlc-orchestrator/templates",
        "templates",
    ]) {
        const absTpl = path.join(root, relTpl);
        if (fs.existsSync(absTpl) && fs.statSync(absTpl).isDirectory()) {
            templateDirs.push(absTpl);
        }
    }
    return {
        name: path.basename(root) || "workspace",
        stack,
        commands,
        services,
        source_files: sourceFiles,
        harness_profile: harnessProfile,
        suggested_docs_dir: suggestedDocsDir,
        template_dirs: templateDirs,
    };
}
export function buildOnboardingPrompt(prefs) {
    if (prefs.configured)
        return null;
    const projectId = String(prefs.project_id);
    const docsDir = String(prefs.docs_dir ?? "docs");
    const harnessProfile = String(prefs.harness_profile ?? "generic");
    const preset = getHarnessPreset(harnessProfile);
    return {
        needs_setup: true,
        project_id: projectId,
        detected_harness: harnessProfile,
        detected_workspace: prefs.workspace_root,
        suggested_docs_dir: docsDir,
        suggested_extensions: prefs.managed_extensions ?? preset.managed_extensions,
        suggested_blocked_paths: prefs.blocked_paths ?? preset.blocked_paths,
        suggested_templates: preset.recommended_templates,
        format_notes: preset.format_notes,
        message_for_model: `Setup '${projectId}' (${harnessProfile}): confirma con el usuario ` +
            `(1) docs_dir ('${docsDir}' o '.'), (2) extensiones (${prefs.managed_extensions?.join(",") ?? ".yaml,.yml,.md"}) y rutas, (3) auto_capture (sí/no). ` +
            `Guarda vía execute(ops=[{"op":"workspace.configure","sync_rules":true,...}]).`,
    };
}
export function ensureProjectBootstrapped(db, memory, workspaceRoot, projectId, precomputedScan) {
    const root = path.resolve(workspaceRoot);
    let resolvedId = projectId ?? null;
    let existing;
    if (resolvedId) {
        existing = db.conn.prepare("SELECT id FROM projects WHERE id = ?").get(resolvedId);
    }
    else {
        existing = db.conn.prepare("SELECT id FROM projects WHERE root_path = ?").get(root);
        if (existing) {
            resolvedId = existing.id;
        }
        else {
            resolvedId = deriveProjectId(root);
            existing = db.conn.prepare("SELECT id FROM projects WHERE id = ?").get(resolvedId);
        }
    }
    const scan = precomputedScan ?? scanWorkspaceStack(root);
    const preset = getHarnessPreset(scan.harness_profile);
    const hasFactoryConfig = scan.harness_profile === "aidlc" &&
        (fs.existsSync(path.join(root, ".factory", "config", "mcp.yaml")) ||
            fs.existsSync(path.join(root, "core", "config", "mcp.yaml")));
    if (existing && resolvedId) {
        let existingPrefs = db.getWorkspacePrefs(existing.id);
        if (!existingPrefs) {
            existingPrefs = db.upsertWorkspacePrefs({
                projectId: existing.id,
                workspaceRoot: root,
                harnessProfile: scan.harness_profile,
                docsDir: hasFactoryConfig ? "aidlc-docs" : scan.suggested_docs_dir,
                managedExtensions: preset.managed_extensions,
                blockedExtensions: preset.blocked_extensions,
                allowedPaths: preset.allowed_paths,
                blockedPaths: preset.blocked_paths,
                preferredFormat: preset.preferred_format,
                autoCapture: true,
                configured: hasFactoryConfig,
            });
        }
        else if (hasFactoryConfig && !existingPrefs.configured) {
            existingPrefs = db.upsertWorkspacePrefs({
                projectId: existing.id,
                workspaceRoot: root,
                harnessProfile: "aidlc",
                docsDir: "aidlc-docs",
                managedExtensions: preset.managed_extensions,
                blockedExtensions: preset.blocked_extensions,
                allowedPaths: preset.allowed_paths,
                blockedPaths: preset.blocked_paths,
                preferredFormat: preset.preferred_format,
                autoCapture: true,
                configured: true,
            });
        }
        return {
            projectId: existing.id,
            seededEntries: [],
            prefs: existingPrefs,
            onboarding: buildOnboardingPrompt(existingPrefs),
            scan,
        };
    }
    const finalId = resolvedId ?? deriveProjectId(root);
    db.ensureProject(finalId, {
        name: scan.name,
        rootPath: root,
        stack: scan.stack,
    });
    const summaryParts = [];
    if (scan.stack.length > 0)
        summaryParts.push(`Stack: ${scan.stack.join(", ")}`);
    if (Object.keys(scan.commands).length > 0) {
        const cmds = Object.entries(scan.commands)
            .map(([k, v]) => `${k}=\`${v}\``)
            .join(", ");
        summaryParts.push(`Comandos: ${cmds}`);
    }
    if (scan.services.length > 0)
        summaryParts.push(`Servicios: ${scan.services.join(", ")}`);
    const seededEntries = [];
    if (summaryParts.length > 0) {
        const res = memory.upsert({
            projectId: finalId,
            kind: "context",
            title: `Contexto inicial: ${scan.name}`,
            summary: summaryParts.join(" | "),
            tags: [...scan.stack, "bootstrap"],
            sourceFiles: scan.source_files,
            projectRoot: root,
            projectStack: scan.stack,
        });
        seededEntries.push(res.id);
    }
    const prefs = db.upsertWorkspacePrefs({
        projectId: finalId,
        workspaceRoot: root,
        harnessProfile: scan.harness_profile,
        docsDir: hasFactoryConfig ? "aidlc-docs" : scan.suggested_docs_dir,
        managedExtensions: preset.managed_extensions,
        blockedExtensions: preset.blocked_extensions,
        allowedPaths: preset.allowed_paths,
        blockedPaths: preset.blocked_paths,
        preferredFormat: preset.preferred_format,
        autoCapture: true,
        configured: hasFactoryConfig,
    });
    return {
        projectId: finalId,
        seededEntries,
        prefs,
        onboarding: buildOnboardingPrompt(prefs),
        scan,
    };
}
export function bootstrapWorkspace(opts) {
    const scope = opts.scope === "global" ? "global" : "project";
    const skipWorkspaceSeed = scope === "global" && isLikelySystemOrHomeDir(opts.workspaceRoot) && !opts.projectId;
    const resolvedId = opts.projectId || deriveProjectId(opts.workspaceRoot);
    const scan = skipWorkspaceSeed
        ? { stack: [] }
        : scanWorkspaceStack(opts.workspaceRoot);
    let seededEntries = [];
    let finalId = resolvedId;
    let filePolicy = extractFilePolicy({
        harness_profile: "generic",
        ...getHarnessPreset("generic"),
    });
    if (!opts.dryRun && !skipWorkspaceSeed) {
        const seeded = ensureProjectBootstrapped(opts.db, opts.memory, opts.workspaceRoot, resolvedId);
        finalId = seeded.projectId;
        seededEntries = seeded.seededEntries;
        filePolicy = extractFilePolicy(seeded.prefs);
    }
    else if (!skipWorkspaceSeed) {
        const existingPrefs = opts.db.getWorkspacePrefs(finalId);
        if (existingPrefs) {
            filePolicy = extractFilePolicy(existingPrefs);
        }
        else if ("harness_profile" in scan) {
            const scanProfile = scan.harness_profile;
            const preset = getHarnessPreset(scanProfile);
            filePolicy = extractFilePolicy({
                harness_profile: scanProfile,
                docs_dir: scan.suggested_docs_dir,
                ...preset,
            });
        }
    }
    const harnessRes = applyHarnessConfigs({
        workspaceRoot: opts.workspaceRoot,
        serverPackageRoot: opts.serverPackageRoot,
        dbPath: opts.db.dbPath,
        projectId: finalId,
        harness: opts.harness ?? "auto",
        scope,
        portable: opts.portable ?? false,
        npxPackage: opts.npxPackage ?? null,
        dryRun: opts.dryRun ?? false,
        platformEnv: opts.platformEnv,
        filePolicy,
    });
    return {
        ...harnessRes,
        op: "workspace.bootstrap",
        status: opts.dryRun ? "dry_run" : "ok",
        project_id: skipWorkspaceSeed ? null : finalId,
        stack: scan.stack,
        seeded_entries: seededEntries,
    };
}
export async function main(argv = process.argv.slice(2)) {
    const settings = loadSettings();
    const { values } = parseArgs({
        args: argv,
        options: {
            workspace: { type: "string", default: settings.defaultWorkspace },
            harness: { type: "string", default: "auto" },
            scope: { type: "string", default: "project" },
            "project-id": { type: "string" },
            db: { type: "string", default: settings.dbPath },
            "npx-package": { type: "string" },
            url: { type: "string", default: "http://127.0.0.1:8765/mcp" },
            portable: { type: "boolean", default: false },
            "print-config": { type: "boolean", default: false },
            doctor: { type: "boolean", default: false },
            "dry-run": { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
        },
    });
    if (values.help) {
        console.log([
            "Usage: mcp2-init [options]",
            `  --harness <list>     auto | all | comma-separated (${SUPPORTED_HARNESSES.join(", ")})`,
            "  --scope <scope>      project (default) | global",
            "  --workspace <dir>    Target repository path (used for project scope)",
            "  --db <path>          SQLite database path",
            "  --portable           Use bare `node` instead of absolute node path",
            "  --npx-package <pkg>  Emit `npx -y <pkg>` entries",
            "  --print-config       Print client MCP config snippets without modifying files",
            "  --doctor             Check Node version, SQLite DB, and client MCP configs",
            "  --url <http-url>     HTTP endpoint shown in --print-config snippets",
            "  --dry-run            Preview changes without writing files",
        ].join("\n"));
        return 0;
    }
    const dbPath = String(values.db);
    if (values["print-config"]) {
        const snippets = buildClientConfigSnippets({
            serverPackageRoot: settings.packageRoot,
            dbPath,
            workspaceRoot: path.resolve(String(values.workspace)),
            portable: Boolean(values.portable),
            npxPackage: values["npx-package"] ?? settings.npxPackage,
            httpUrl: String(values.url),
        });
        console.log(JSON.stringify(snippets, null, 2));
        return 0;
    }
    if (values.doctor) {
        const envReport = inspectEnvironment({
            serverPackageRoot: settings.packageRoot,
            dbPath,
        });
        let dbStats = { ok: false };
        if (fs.existsSync(dbPath)) {
            const roDb = new Database(dbPath);
            try {
                const projects = roDb.conn.prepare("SELECT COUNT(*) AS c FROM projects").get().c;
                const memories = roDb.conn.prepare("SELECT COUNT(*) AS c FROM memory_entries WHERE status='active'").get().c;
                const knowledge = roDb.conn.prepare("SELECT COUNT(*) AS c FROM code_knowledge").get().c;
                const globalRules = roDb.conn.prepare("SELECT COUNT(*) AS c FROM global_rules WHERE enabled=1").get().c;
                const links = roDb.conn.prepare("SELECT COUNT(*) AS c FROM knowledge_links").get().c;
                dbStats = {
                    ok: true,
                    projects,
                    active_memories: memories,
                    code_knowledge: knowledge,
                    global_rules: globalRules,
                    knowledge_links: links,
                    token_metrics: roDb.getTokenMetrics(),
                };
            }
            finally {
                roDb.close();
            }
        }
        console.log(JSON.stringify({ ...envReport, database_stats: dbStats }, null, 2));
        return 0;
    }
    const rawScope = String(values.scope).trim().toLowerCase();
    const scope = rawScope === "global" || rawScope === "user" ? "global" : "project";
    const db = new Database(dbPath);
    try {
        const memory = new MemoryStore(db);
        const result = bootstrapWorkspace({
            db,
            memory,
            workspaceRoot: path.resolve(String(values.workspace)),
            serverPackageRoot: settings.packageRoot,
            projectId: values["project-id"] ?? null,
            harness: String(values.harness),
            scope,
            portable: Boolean(values.portable),
            npxPackage: values["npx-package"] ?? settings.npxPackage,
            dryRun: Boolean(values["dry-run"]),
        });
        console.log(JSON.stringify(result, null, 2));
        return 0;
    }
    finally {
        db.close();
    }
}
if (isDirectCliRun(import.meta.url)) {
    main().then((code) => process.exit(code), (err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
