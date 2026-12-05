/** Harness-specific configuration, rule, and pure-Node hook generators. */

import fs from "node:fs";
import path from "node:path";

import { atomicWriteText, resolveSafePath } from "./security.js";

export const SUPPORTED_HARNESSES = ["claude", "cursor", "vscode", "antigravity"] as const;
export const RULES_BLOCK_START = "<!-- mcp2:rules:start -->";
export const RULES_BLOCK_END = "<!-- mcp2:rules:end -->";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function detectHarnesses(workspaceRoot: string): string[] {
  const detected: string[] = [];
  if (
    fs.existsSync(path.join(workspaceRoot, ".claude")) ||
    fs.existsSync(path.join(workspaceRoot, "CLAUDE.md")) ||
    fs.existsSync(path.join(workspaceRoot, ".mcp.json"))
  ) {
    detected.push("claude");
  }
  if (
    fs.existsSync(path.join(workspaceRoot, ".cursor")) ||
    fs.existsSync(path.join(workspaceRoot, ".cursorrules"))
  ) {
    detected.push("cursor");
  }
  if (
    fs.existsSync(path.join(workspaceRoot, ".vscode")) ||
    fs.existsSync(path.join(workspaceRoot, ".github", "copilot-instructions.md"))
  ) {
    detected.push("vscode");
  }
  if (
    fs.existsSync(path.join(workspaceRoot, "AGENTS.md")) ||
    fs.existsSync(path.join(workspaceRoot, ".agent")) ||
    fs.existsSync(path.join(workspaceRoot, "skills"))
  ) {
    detected.push("antigravity");
  }
  return detected.length > 0 ? detected : ["antigravity"];
}

function serverEntry(opts: {
  serverPackageRoot: string;
  dbPath: string;
  workspaceRoot: string;
  npxPackage?: string | null;
}): Record<string, unknown> {
  const env = {
    MCP2_DB_PATH: path.resolve(opts.dbPath).replace(/\\/g, "/"),
    MCP2_DEFAULT_WORKSPACE: path.resolve(opts.workspaceRoot).replace(/\\/g, "/"),
  };

  if (opts.npxPackage) {
    return {
      command: "npx",
      args: ["-y", opts.npxPackage],
      env,
    };
  }

  const cliEntry = path.join(opts.serverPackageRoot, "dist", "cli.js").replace(/\\/g, "/");
  return {
    command: "node",
    args: [cliEntry],
    env,
  };
}

function mergeJsonFile(opts: {
  workspaceRoot: string;
  relPath: string;
  patchFn: (data: Record<string, unknown>) => Record<string, unknown>;
  dryRun: boolean;
}): string {
  const target = resolveSafePath(opts.workspaceRoot, opts.relPath);
  let data: Record<string, unknown> = {};
  if (fs.existsSync(target)) {
    const raw = fs.readFileSync(target, "utf8").trim();
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    }
  }
  const updated = opts.patchFn(data);
  if (!opts.dryRun) {
    atomicWriteText(target, `${JSON.stringify(updated, null, 2)}\n`);
  }
  return opts.relPath;
}

function upsertDelimitedBlock(opts: {
  workspaceRoot: string;
  relPath: string;
  headerTitle: string;
  blockBody: string;
  dryRun: boolean;
}): string {
  const target = resolveSafePath(opts.workspaceRoot, opts.relPath);
  const fullBlock = `${RULES_BLOCK_START}\n${opts.blockBody.trim()}\n${RULES_BLOCK_END}`;
  let after: string;

  if (fs.existsSync(target)) {
    const existing = fs.readFileSync(target, "utf8");
    const pattern = new RegExp(
      `${escapeRegex(RULES_BLOCK_START)}[\\s\\S]*?${escapeRegex(RULES_BLOCK_END)}`
    );
    after = pattern.test(existing)
      ? existing.replace(pattern, fullBlock)
      : `${existing.trimEnd()}${existing.trim() ? "\n\n" : ""}${fullBlock}\n`;
  } else {
    after = `# ${opts.headerTitle}\n\n${fullBlock}\n`;
  }

  if (!opts.dryRun) {
    atomicWriteText(target, after);
  }
  return opts.relPath;
}

function rulesMarkdown(projectId: string): string {
  return (
    "## MCP 2.0 (`mcp2-core`) — Reglas de Ahorro de Tokens y Memoria\n\n" +
    `- **Proyecto activo:** \`${projectId}\`\n` +
    "- **Antes de diagnosticar errores o diseñar cambios:** consulta `mcp2-core:search` " +
    `(\`target="code_knowledge"\` o \`"memory"\`, \`project_id="${projectId}"\`).\n` +
    "- **Para crear o editar `.md`, `.yaml`/`.yml`, `.json`:** usa siempre " +
    "`mcp2-core:execute` (`doc.create`, `yaml.patch`, `md.section`, `json.patch`) " +
    "en vez de escribir archivos completos inline.\n" +
    "- **Después de resolver errores o tomar decisiones:** registra `memory.upsert` " +
    "(`business_decision`, `structural_decision`, `convention`) o `knowledge.record` " +
    "(`error_fix`, `test_pattern`, `lint_rule`, `antipattern`) con tags bilingües (ES/EN)."
  );
}

function claudePreToolHookSource(): string {
  return `/** Claude Code PreToolUse hook (Node.js): redirect .md/.yaml writes to mcp2-core. */

import fs from "node:fs";
import path from "node:path";

const REDIRECT_EXTENSIONS = new Set([".md", ".yaml", ".yml"]);
const IGNORED_PARTS = new Set([".claude", ".cursor", ".vscode"]);

let raw = "";
try {
  raw = fs.readFileSync(0, "utf8");
} catch {
  process.exit(0);
}

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  process.exit(0);
}

const toolName = String(payload?.tool_name ?? "");
if (!["Write", "Edit", "MultiEdit"].includes(toolName)) {
  process.exit(0);
}

const toolInput = payload?.tool_input ?? {};
const filePath = String(toolInput.file_path ?? toolInput.path ?? "");
if (!filePath) {
  process.exit(0);
}

const parts = filePath.split(/[\\\\/]+/);
if (parts.some((p) => IGNORED_PARTS.has(p))) {
  process.exit(0);
}

const ext = path.extname(filePath).toLowerCase();
if (REDIRECT_EXTENSIONS.has(ext)) {
  process.stderr.write(
    \`Redirigido por mcp2-core: usa mcp2-core:execute (doc.create / yaml.patch / md.section) para modificar \${filePath} y ahorrar tokens.\`
  );
  process.exit(2);
}
process.exit(0);
`;
}

function claudeSessionStartHookSource(projectId: string, dbPath: string): string {
  const dbStr = path.resolve(dbPath).replace(/\\/g, "/");
  return `/** Claude Code SessionStart hook (Node.js): print compact project memory summary. */

import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const dbFile = ${JSON.stringify(dbStr)};
if (!fs.existsSync(dbFile)) {
  process.exit(0);
}

try {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const rows = db
    .prepare(
      \`SELECT kind, title, summary
       FROM memory_entries
       WHERE project_id = ? AND status = 'active'
       ORDER BY updated_at DESC
       LIMIT 6\`
    )
    .all(${JSON.stringify(projectId)});
  db.close();

  if (rows.length === 0) process.exit(0);

  const lines = [${JSON.stringify(`[mcp2-core] Memoria activa (${projectId}):`)}];
  for (const row of rows) {
    lines.push(\`- [\${row.kind}] \${row.title}: \${row.summary}\`);
  }
  console.log(JSON.stringify({ additionalContext: lines.join("\\n") }));
} catch {
  process.exit(0);
}
`;
}

interface HarnessCtx {
  workspaceRoot: string;
  serverPackageRoot: string;
  dbPath: string;
  projectId: string;
  npxPackage?: string | null;
  dryRun: boolean;
}

function applyClaude(ctx: HarnessCtx): string[] {
  const files: string[] = [];
  const entry = serverEntry(ctx);

  files.push(
    mergeJsonFile({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".mcp.json",
      patchFn: (data) => {
        const servers = (data.mcpServers as Record<string, unknown>) ?? {};
        servers["mcp2-core"] = entry;
        data.mcpServers = servers;
        return data;
      },
      dryRun: ctx.dryRun,
    })
  );

  files.push(
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: "CLAUDE.md",
      headerTitle: "CLAUDE.md",
      blockBody: rulesMarkdown(ctx.projectId),
      dryRun: ctx.dryRun,
    })
  );

  const preRel = ".claude/hooks/mcp2_pretool.mjs";
  const startRel = ".claude/hooks/mcp2_session_start.mjs";
  if (!ctx.dryRun) {
    atomicWriteText(resolveSafePath(ctx.workspaceRoot, preRel), claudePreToolHookSource());
    atomicWriteText(
      resolveSafePath(ctx.workspaceRoot, startRel),
      claudeSessionStartHookSource(ctx.projectId, ctx.dbPath)
    );
  }
  files.push(preRel, startRel);

  files.push(
    mergeJsonFile({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".claude/settings.json",
      patchFn: (data) => {
        const hooks = (data.hooks as Record<string, unknown[]>) ?? {};
        const sessionHooks = hooks.SessionStart ?? [];
        const startCmd = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/mcp2_session_start.mjs"';
        if (!JSON.stringify(sessionHooks).includes(startCmd)) {
          sessionHooks.push({ hooks: [{ type: "command", command: startCmd }] });
        }
        hooks.SessionStart = sessionHooks;

        const preHooks = hooks.PreToolUse ?? [];
        const preCmd = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/mcp2_pretool.mjs"';
        if (!JSON.stringify(preHooks).includes(preCmd)) {
          preHooks.push({
            matcher: "Write|Edit|MultiEdit",
            hooks: [{ type: "command", command: preCmd }],
          });
        }
        hooks.PreToolUse = preHooks;
        data.hooks = hooks;
        return data;
      },
      dryRun: ctx.dryRun,
    })
  );

  return files;
}

function applyCursor(ctx: HarnessCtx): string[] {
  const files: string[] = [];
  const entry = serverEntry(ctx);

  files.push(
    mergeJsonFile({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".cursor/mcp.json",
      patchFn: (data) => {
        const servers = (data.mcpServers as Record<string, unknown>) ?? {};
        servers["mcp2-core"] = entry;
        data.mcpServers = servers;
        return data;
      },
      dryRun: ctx.dryRun,
    })
  );

  const memRule = `---
description: "Consulta y persistencia de memoria del proyecto y errores conocidos vía mcp2-core"
alwaysApply: true
---
${rulesMarkdown(ctx.projectId)}
`;
  const docsRule = `---
description: "Delegar creación y edición de Markdown, YAML y JSON a mcp2-core para ahorrar tokens"
globs: "*.md, *.yaml, *.yml, *.json"
alwaysApply: false
---
Al crear o editar archivos \`.md\`, \`.yaml\`, \`.yml\` o \`.json\`:
1. Usa \`mcp2-core:execute\` (\`doc.create\`, \`yaml.patch\`, \`md.section\`, \`json.patch\`)
   en lugar de reescribir el archivo completo.
2. Usa \`mcp2-core:search\` con \`target="templates"\` para crear docs o configs estándar.
`;

  const memRel = ".cursor/rules/mcp2-memory.mdc";
  const docsRel = ".cursor/rules/mcp2-docs.mdc";
  if (!ctx.dryRun) {
    atomicWriteText(resolveSafePath(ctx.workspaceRoot, memRel), memRule);
    atomicWriteText(resolveSafePath(ctx.workspaceRoot, docsRel), docsRule);
  }
  files.push(memRel, docsRel);
  return files;
}

function applyVscode(ctx: HarnessCtx): string[] {
  const files: string[] = [];
  const entry = serverEntry(ctx);

  files.push(
    mergeJsonFile({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".vscode/mcp.json",
      patchFn: (data) => {
        // VS Code .vscode/mcp.json uses top-level "servers" key
        const servers = (data.servers as Record<string, unknown>) ?? {};
        servers["mcp2-core"] = entry;
        data.servers = servers;
        return data;
      },
      dryRun: ctx.dryRun,
    })
  );

  files.push(
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".github/copilot-instructions.md",
      headerTitle: "Copilot Instructions",
      blockBody: rulesMarkdown(ctx.projectId),
      dryRun: ctx.dryRun,
    })
  );
  return files;
}

function applyAntigravity(ctx: HarnessCtx): string[] {
  const files: string[] = [];
  files.push(
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: "AGENTS.md",
      headerTitle: "AGENTS.md",
      blockBody: rulesMarkdown(ctx.projectId),
      dryRun: ctx.dryRun,
    })
  );

  const skillSrc = path.join(ctx.serverPackageRoot, "skills", "mcp2-core", "SKILL.md");
  const skillRel = "skills/mcp2-core/SKILL.md";
  const skillDst = resolveSafePath(ctx.workspaceRoot, skillRel);
  if (fs.existsSync(skillSrc) && path.resolve(skillSrc) !== path.resolve(skillDst)) {
    if (!ctx.dryRun) {
      atomicWriteText(skillDst, fs.readFileSync(skillSrc, "utf8"));
    }
    files.push(skillRel);
  }
  return files;
}

export function applyHarnessConfigs(opts: {
  workspaceRoot: string;
  serverPackageRoot: string;
  dbPath: string;
  projectId: string;
  harness?: string;
  npxPackage?: string | null;
  dryRun?: boolean;
}): { harnesses: string[]; generated_files: string[]; status: string } {
  const norm = (opts.harness ?? "auto").trim().toLowerCase();
  let targets: string[];
  if (norm === "auto") {
    targets = detectHarnesses(opts.workspaceRoot);
  } else if (norm === "all") {
    targets = [...SUPPORTED_HARNESSES];
  } else if ((SUPPORTED_HARNESSES as readonly string[]).includes(norm)) {
    targets = [norm];
  } else {
    throw new Error(
      `Unsupported harness ${JSON.stringify(opts.harness)}. Expected auto, all, or ${SUPPORTED_HARNESSES.join(", ")}.`
    );
  }

  const dispatch: Record<string, (ctx: HarnessCtx) => string[]> = {
    claude: applyClaude,
    cursor: applyCursor,
    vscode: applyVscode,
    antigravity: applyAntigravity,
  };

  const ctx: HarnessCtx = {
    workspaceRoot: opts.workspaceRoot,
    serverPackageRoot: opts.serverPackageRoot,
    dbPath: opts.dbPath,
    projectId: opts.projectId,
    npxPackage: opts.npxPackage ?? null,
    dryRun: Boolean(opts.dryRun),
  };

  const generated: string[] = [];
  for (const name of targets) {
    generated.push(...dispatch[name]!(ctx));
  }

  return {
    harnesses: targets,
    generated_files: generated,
    status: ctx.dryRun ? "dry_run" : "ok",
  };
}
