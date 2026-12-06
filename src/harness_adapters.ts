/**
 * Universal MCP client & harness adapters, JSONC-safe config merging,
 * copy-paste snippet generator, and environment diagnostics (`--doctor`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  extractFilePolicy,
  type FilePolicy,
  getHarnessPreset,
} from "./file_policy.js";
import { atomicWriteText, resolveSafePath } from "./security.js";

export const PROJECT_DEFAULT_HARNESSES = ["claude", "cursor", "vscode", "antigravity"] as const;
export const SUPPORTED_HARNESSES = [
  "claude",
  "claude-desktop",
  "cursor",
  "vscode",
  "copilot",
  "opencode",
  "windsurf",
  "cline",
  "roo",
  "antigravity",
] as const;

export const RULES_BLOCK_START = "<!-- mcp2:rules:start -->";
export const RULES_BLOCK_END = "<!-- mcp2:rules:end -->";

export type InstallScope = "project" | "global";

export interface PlatformPathsEnv {
  homeDir?: string;
  appDataDir?: string;
  xdgConfigHome?: string;
  platform?: NodeJS.Platform;
}

export interface HarnessCtx {
  workspaceRoot: string;
  serverPackageRoot: string;
  dbPath: string;
  projectId: string;
  scope: InstallScope;
  portable: boolean;
  npxPackage?: string | null;
  dryRun: boolean;
  platformEnv: PlatformPathsEnv;
  filePolicy: FilePolicy;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strip `//` line comments, block comments, and trailing commas outside JSON string literals
 * so `.vscode/mcp.json` or `opencode.jsonc` files can be safely parsed and merged.
 */
export function parseJsonc(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < trimmed.length && trimmed[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < trimmed.length && !(trimmed[i] === "*" && trimmed[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k += 1;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    cleaned += ch;
  }

  const parsed: unknown = JSON.parse(cleaned);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  throw new Error("Expected JSON object at root of MCP config file.");
}

function resolvePlatformPaths(env: PlatformPathsEnv = {}): {
  platform: NodeJS.Platform;
  homeDir: string;
  appDataDir: string;
  xdgConfigHome: string;
} {
  const platform = env.platform ?? process.platform;
  const homeDir = path.resolve(env.homeDir ?? os.homedir());
  const appDataDir = path.resolve(
    env.appDataDir ??
      process.env.APPDATA ??
      (platform === "win32"
        ? path.join(homeDir, "AppData", "Roaming")
        : platform === "darwin"
          ? path.join(homeDir, "Library", "Application Support")
          : path.join(homeDir, ".config"))
  );
  const xdgConfigHome = path.resolve(
    env.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? path.join(homeDir, ".config")
  );
  return { platform, homeDir, appDataDir, xdgConfigHome };
}

export function getGlobalClientConfigPath(
  client: string,
  env: PlatformPathsEnv = {}
): string {
  const { platform, homeDir, appDataDir, xdgConfigHome } = resolvePlatformPaths(env);
  const norm = normalizeHarnessName(client);

  switch (norm) {
    case "claude-desktop":
      if (platform === "win32") {
        return path.join(appDataDir, "Claude", "claude_desktop_config.json");
      }
      if (platform === "darwin") {
        return path.join(
          homeDir,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json"
        );
      }
      return path.join(xdgConfigHome, "Claude", "claude_desktop_config.json");

    case "claude":
      return path.join(homeDir, ".claude.json");

    case "cursor":
      return path.join(homeDir, ".cursor", "mcp.json");

    case "vscode":
      if (platform === "win32") {
        return path.join(appDataDir, "Code", "User", "mcp.json");
      }
      if (platform === "darwin") {
        return path.join(homeDir, "Library", "Application Support", "Code", "User", "mcp.json");
      }
      return path.join(xdgConfigHome, "Code", "User", "mcp.json");

    case "opencode": {
      const jsoncPath = path.join(xdgConfigHome, "opencode", "opencode.jsonc");
      if (fs.existsSync(jsoncPath)) return jsoncPath;
      return path.join(xdgConfigHome, "opencode", "opencode.json");
    }

    case "windsurf":
      return path.join(homeDir, ".codeium", "windsurf", "mcp_config.json");

    case "cline":
      return path.join(
        appDataDir,
        "Code",
        "User",
        "globalStorage",
        "saoudrizwan.claude-dev",
        "settings",
        "cline_mcp_settings.json"
      );

    case "roo":
      return path.join(
        appDataDir,
        "Code",
        "User",
        "globalStorage",
        "rooveterinaryinc.roo-cline",
        "settings",
        "mcp_settings.json"
      );

    case "antigravity":
      return path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");

    default:
      throw new Error(`No global config path mapping for harness ${JSON.stringify(client)}.`);
  }
}

export function normalizeHarnessName(raw: string): string {
  const norm = raw.trim().toLowerCase();
  if (norm === "copilot" || norm === "github-copilot" || norm === "vs-code") return "vscode";
  if (norm === "claude-code") return "claude";
  if (norm === "roo-code") return "roo";
  return norm;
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
    fs.existsSync(path.join(workspaceRoot, "opencode.json")) ||
    fs.existsSync(path.join(workspaceRoot, "opencode.jsonc"))
  ) {
    detected.push("opencode");
  }
  if (
    fs.existsSync(path.join(workspaceRoot, ".windsurf")) ||
    fs.existsSync(path.join(workspaceRoot, ".windsurfrules"))
  ) {
    detected.push("windsurf");
  }
  if (fs.existsSync(path.join(workspaceRoot, ".roo"))) {
    detected.push("roo");
  }
  if (fs.existsSync(path.join(workspaceRoot, ".clinerules"))) {
    detected.push("cline");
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

export function detectInstalledGlobalClients(env: PlatformPathsEnv = {}): string[] {
  const candidates = [
    "claude-desktop",
    "claude",
    "cursor",
    "vscode",
    "opencode",
    "windsurf",
    "cline",
    "roo",
    "antigravity",
  ];
  const installed: string[] = [];
  for (const client of candidates) {
    const cfgPath = getGlobalClientConfigPath(client, env);
    if (fs.existsSync(cfgPath) || fs.existsSync(path.dirname(cfgPath))) {
      installed.push(client);
    }
  }
  return installed;
}

export function serverEntry(opts: {
  serverPackageRoot: string;
  dbPath: string;
  workspaceRoot?: string | null;
  scope?: InstallScope;
  portable?: boolean;
  npxPackage?: string | null;
  includeTypeStdio?: boolean;
}): Record<string, unknown> {
  const env: Record<string, string> = {
    MCP2_DB_PATH: path.resolve(opts.dbPath).replace(/\\/g, "/"),
  };
  if (opts.scope !== "global" && opts.workspaceRoot) {
    env.MCP2_DEFAULT_WORKSPACE = path.resolve(opts.workspaceRoot).replace(/\\/g, "/");
  }

  let base: Record<string, unknown>;
  if (opts.npxPackage) {
    base = {
      command: "npx",
      args: ["-y", opts.npxPackage],
      env,
    };
  } else {
    const nodeCmd = opts.portable ? "node" : process.execPath;
    const cliEntry = path.join(opts.serverPackageRoot, "dist", "cli.js").replace(/\\/g, "/");
    base = {
      command: nodeCmd,
      args: [cliEntry],
      env,
    };
  }

  if (opts.includeTypeStdio) {
    return { type: "stdio", ...base };
  }
  return base;
}

function openCodeEntry(opts: {
  serverPackageRoot: string;
  dbPath: string;
  workspaceRoot?: string | null;
  scope?: InstallScope;
  portable?: boolean;
  npxPackage?: string | null;
}): Record<string, unknown> {
  const environment: Record<string, string> = {
    MCP2_DB_PATH: path.resolve(opts.dbPath).replace(/\\/g, "/"),
  };
  if (opts.scope !== "global" && opts.workspaceRoot) {
    environment.MCP2_DEFAULT_WORKSPACE = path.resolve(opts.workspaceRoot).replace(/\\/g, "/");
  }
  const command = opts.npxPackage
    ? ["npx", "-y", opts.npxPackage]
    : [
        opts.portable ? "node" : process.execPath,
        path.join(opts.serverPackageRoot, "dist", "cli.js").replace(/\\/g, "/"),
      ];

  return {
    type: "local",
    command,
    environment,
    disabled: false,
    protocol: "auto",
  };
}

function mergeJsonAtPath(opts: {
  absPath: string;
  displayPath: string;
  patchFn: (data: Record<string, unknown>) => Record<string, unknown>;
  dryRun: boolean;
}): string {
  let data: Record<string, unknown> = {};
  if (fs.existsSync(opts.absPath)) {
    const raw = fs.readFileSync(opts.absPath, "utf8");
    data = parseJsonc(raw);
  }
  const updated = opts.patchFn(data);
  if (!opts.dryRun) {
    atomicWriteText(opts.absPath, `${JSON.stringify(updated, null, 2)}\n`);
  }
  return opts.displayPath;
}

function mergeWorkspaceJson(opts: {
  workspaceRoot: string;
  relPath: string;
  patchFn: (data: Record<string, unknown>) => Record<string, unknown>;
  dryRun: boolean;
}): string {
  const target = resolveSafePath(opts.workspaceRoot, opts.relPath);
  return mergeJsonAtPath({
    absPath: target,
    displayPath: opts.relPath,
    patchFn: opts.patchFn,
    dryRun: opts.dryRun,
  });
}

function patchNestedServerKey(
  data: Record<string, unknown>,
  serverMapKey: "mcpServers" | "servers",
  entry: Record<string, unknown>
): Record<string, unknown> {
  const existing = (data[serverMapKey] as Record<string, unknown> | undefined) ?? {};
  existing["mcp2-core"] = entry;
  data[serverMapKey] = existing;
  return data;
}

function patchOpenCodeConfig(
  data: Record<string, unknown>,
  entry: Record<string, unknown>
): Record<string, unknown> {
  const mcp = (data.mcp as Record<string, unknown> | undefined) ?? {};
  const servers = (mcp.servers as Record<string, unknown> | undefined) ?? {};
  servers["mcp2-core"] = entry;
  mcp.servers = servers;
  data.mcp = mcp;
  return data;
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

function rulesMarkdown(projectId: string, policy: FilePolicy): string {
  const allowedExts = policy.managed_extensions.join(", ") || "(ninguna)";
  const blockedNote =
    policy.blocked_extensions.length > 0
      ? `\n- **Extensiones NO delegadas al MCP (editar directamente con el agente):** ${policy.blocked_extensions.join(", ")}.`
      : "";
  const allowedPathsNote =
    policy.allowed_paths.length > 0
      ? `\n- **Rutas permitidas en el MCP:** ${policy.allowed_paths.map((p) => `\`${p}\``).join(", ")} (carpeta docs: \`${policy.docs_dir}\`).`
      : `\n- **Carpeta de documentación (\`@docs/\`):** \`${policy.docs_dir}\`.`;
  const protectedNote =
    policy.blocked_paths.length > 0
      ? `\n- **Archivos protegidos (nunca modificar vía MCP):** ${policy.blocked_paths.map((p) => `\`${p}\``).join(", ")}.`
      : "";
  const aidlcNote =
    policy.harness_profile === "aidlc"
      ? "\n- **Reglas AIDLC / Harness v2 (`factory`):** nunca edites por MCP (ni comprimas) `journal.yaml`, `audit.yaml`, `known-errors.md`, `.factory/**`, `.aidlc-orchestrator/**`, bloques `⏸️ Approval` ni preguntas `[Answer]:`; usa `doc.create` (`living-doc`, `unit-plan`, `adr`) / `md.section` en `aidlc-docs/`, refleja `known-errors` en `code_knowledge` + `global_rules` (`memory.link` `enforced_by`) y consulta `design_system` RAG en `design-pass`, `build` y `review`."
      : "";

  return (
    "## MCP 2.0 (`mcp2-core`) — Reglas YAML + Markdown, Ahorro de Tokens y Memoria\n\n" +
    `- **Proyecto activo:** \`${projectId}\` (perfil: \`${policy.harness_profile}\`, formato: \`${policy.preferred_format ?? "yaml+md"}\`)\n` +
    "- **Reglas globales y esquema:** consulta `mcp2-core:search` (`target=\"rules\"` o `target=\"schema\"`) " +
    "o lee `memory://rules` y `memory://schema` al iniciar sesión.\n" +
    "- **Antes de crear pantallas o componentes UI (Design System RAG):** consulta `memory://design-system` " +
    "y `mcp2-core:search(target=\"design_system\", detail_level=\"full\")`. Usa los tokens, variantes y reglas `Do/Don't` devueltos " +
    "sin inventar colores hexadecimales, tipografías ni espaciados fuera del RAG.\n" +
    "- **Al importar o actualizar diseño desde Figma:** si hay Figma Desktop MCP (`http://127.0.0.1:3845/mcp`), ejecuta " +
    "`design_system.sync_mcp`; si el cliente usa Figma MCP remoto (OAuth), lee `get_variable_defs` + `get_design_context` " +
    "y guarda chunks limpios por categoría (`color`, `typography`, `spacing`, `component`, `accessibility`) vía `design_system.upsert` con `source_ref` al enlace de Figma.\n" +
    "- **Antes de diagnosticar errores o diseñar cambios:** consulta `mcp2-core:search` " +
    `(\`target="code_knowledge"\` o \`"memory"\`, \`project_id="${projectId}"\`).\n` +
    `- **Para crear o editar docs y configs (${allowedExts}):** usa ` +
    "`mcp2-core:execute` (`doc.create`, `md.section`, `yaml.patch`, `json.patch`). " +
    "Los `.md` se guardan como `.md`, los `.yaml`/`.yml` como YAML, y los `.json`/`.mdc` (fuera de `blocked_paths`) se convierten automáticamente a `.yaml`." +
    allowedPathsNote +
    blockedNote +
    protectedNote +
    aidlcNote +
    "\n- **Después de resolver errores o tomar decisiones:** registra `memory.upsert`, " +
    "`knowledge.record`, `memory.link` (para enlazar causas/soluciones) o `rule.upsert` (regla general multi-proyecto) " +
    "con tags bilingües (ES/EN)."
  );
}

function claudePreToolHookSource(projectId: string, dbPath: string, policy: FilePolicy): string {
  const dbStr = path.resolve(dbPath).replace(/\\/g, "/");
  const fallbackPolicy = {
    managed_extensions: policy.managed_extensions.filter(
      (e) => e === ".yaml" || e === ".yml" || e === ".md"
    ),
    blocked_extensions: policy.blocked_extensions,
    allowed_paths: policy.allowed_paths,
    blocked_paths: policy.blocked_paths,
  };
  return String.raw`/** Claude Code PreToolUse hook (Node.js): enforce live workspace_prefs file policy from SQLite. */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HOOK_PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const IGNORED_PARTS = new Set([".claude", ".cursor", ".vscode", ".git", "node_modules"]);
const IGNORED_HARNESS_FILES = new Set(["CLAUDE.md", "AGENTS.md", ".github/copilot-instructions.md"]);
const CONVERTIBLE_TO_YAML_EXTS = new Set([".mdc"]);
const DB_PATH = ${JSON.stringify(dbStr)};
const PROJECT_ID = ${JSON.stringify(projectId)};
const FALLBACK = ${JSON.stringify(fallbackPolicy)};

function globMatch(relPath, pattern) {
  const norm = relPath.split("\\").join("/").replace(/^\.\//, "");
  const clean = String(pattern).split("\\").join("/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!clean.includes("*") && !clean.includes("?")) {
    const lcNorm = norm.toLowerCase();
    const lcClean = clean.toLowerCase();
    if (lcNorm === lcClean || lcNorm.startsWith(lcClean + "/")) return true;
  }
  const eff = String(pattern).endsWith("/") ? clean + "/**" : clean;
  let rx = "^";
  for (let i = 0; i < eff.length; i += 1) {
    const ch = eff[i];
    if (ch === "*" && eff[i + 1] === "*") {
      if (eff[i + 2] === "/") {
        rx += "(?:.+/)?";
        i += 2;
      } else {
        rx += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") rx += "[^/]*";
    else if (ch === "?") rx += "[^/]";
    else if ("\\^$.*+?()[]{}|".includes(ch)) rx += "\\" + ch;
    else rx += ch;
  }
  return new RegExp(rx + "$", "i").test(norm);
}

function loadPolicy() {
  if (!fs.existsSync(DB_PATH)) return FALLBACK;
  try {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    const row = db
      .prepare("SELECT managed_extensions_json, blocked_extensions_json, allowed_paths_json, blocked_paths_json FROM workspace_prefs WHERE project_id = ?")
      .get(PROJECT_ID);
    db.close();
    if (!row) return FALLBACK;
    return {
      managed_extensions: JSON.parse(row.managed_extensions_json || "[]"),
      blocked_extensions: JSON.parse(row.blocked_extensions_json || "[]"),
      allowed_paths: JSON.parse(row.allowed_paths_json || "[]"),
      blocked_paths: JSON.parse(row.blocked_paths_json || "[]"),
    };
  } catch {
    return FALLBACK;
  }
}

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

const normRel = path.isAbsolute(filePath)
  ? path.relative(process.env.CLAUDE_PROJECT_DIR || HOOK_PROJECT_ROOT, filePath).split("\\").join("/")
  : filePath.split("\\").join("/").replace(/^\.\//, "");

if (normRel.split("/").some((p) => IGNORED_PARTS.has(p)) || IGNORED_HARNESS_FILES.has(normRel)) {
  process.exit(0);
}

const active = loadPolicy();
if (active.blocked_paths.some((pat) => globMatch(normRel, pat))) {
  process.exit(0);
}

const ext = path.extname(normRel).toLowerCase();
if (!ext) {
  process.exit(0);
}

if (CONVERTIBLE_TO_YAML_EXTS.has(ext)) {
  const mappedYaml = normRel.slice(0, normRel.length - ext.length) + ".yaml";
  if (active.blocked_paths.some((pat) => globMatch(mappedYaml, pat)) || active.blocked_extensions.includes(".yaml")) {
    process.exit(0);
  }
  if (active.allowed_paths.length > 0 && !active.allowed_paths.some((pat) => globMatch(mappedYaml, pat))) {
    process.exit(0);
  }
  process.stderr.write(
    "Redirigido por mcp2-core (auto->YAML): envia " +
      filePath +
      " mediante mcp2-core:execute (doc.create / yaml.patch); el MCP lo transformará automáticamente a .yaml."
  );
  process.exit(2);
}

const effectiveExt = ext === ".markdown" ? ".md" : ext;
if (active.blocked_extensions.includes(ext) || active.blocked_extensions.includes(effectiveExt)) {
  process.exit(0);
}

if (active.managed_extensions.includes(effectiveExt)) {
  if (active.allowed_paths.length > 0 && !active.allowed_paths.some((pat) => globMatch(normRel, pat))) {
    process.exit(0);
  }
  process.stderr.write(
    "Redirigido por mcp2-core (YAML/MD): usa mcp2-core:execute (doc.create / md.section / yaml.patch) para modificar " +
      filePath +
      " y capturar su memoria automáticamente."
  );
  process.exit(2);
}
process.exit(0);
`;
}

function claudeSessionStartHookSource(projectId: string, dbPath: string): string {
  const dbStr = path.resolve(dbPath).replace(/\\/g, "/");
  return `/** Claude Code SessionStart hook (Node.js): print active global rules + project memory summary. */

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

  let rules = [];
  try {
    const rawRules = db
      .prepare(
        \`SELECT enforcement, category, title, instruction, applies_to_harnesses_json
         FROM global_rules
         WHERE enabled = 1
         ORDER BY CASE enforcement WHEN 'required' THEN 1 WHEN 'guideline' THEN 2 ELSE 3 END,
                  priority ASC, updated_at DESC
         LIMIT 12\`
      )
      .all();
    rules = rawRules.filter((r) => {
      try {
        const hs = JSON.parse(r.applies_to_harnesses_json || '["*"]');
        return hs.includes("*") || hs.includes("claude");
      } catch {
        return true;
      }
    }).slice(0, 6);
  } catch {
    rules = [];
  }
  db.close();

  if (rows.length === 0 && rules.length === 0) process.exit(0);

  const lines = [];
  if (rules.length > 0) {
    lines.push("[mcp2-core] Reglas globales activas:");
    for (const rule of rules) {
      lines.push(\`- [\${rule.enforcement}/\${rule.category}] \${rule.title}: \${rule.instruction}\`);
    }
  }
  if (rows.length > 0) {
    lines.push(${JSON.stringify(`[mcp2-core] Memoria activa (${projectId}):`)});
    for (const row of rows) {
      lines.push(\`- [\${row.kind}] \${row.title}: \${row.summary}\`);
    }
  }
  console.log(JSON.stringify({ additionalContext: lines.join("\\n") }));
} catch {
  process.exit(0);
}
`;
}

function applyClaude(ctx: HarnessCtx): string[] {
  if (ctx.scope === "global") {
    const absPath = getGlobalClientConfigPath("claude", ctx.platformEnv);
    const entry = serverEntry({ ...ctx, scope: "global" });
    return [
      mergeJsonAtPath({
        absPath,
        displayPath: absPath,
        patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
        dryRun: ctx.dryRun,
      }),
    ];
  }

  const files: string[] = [];
  const entry = serverEntry(ctx);

  files.push(
    mergeWorkspaceJson({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".mcp.json",
      patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
      dryRun: ctx.dryRun,
    })
  );

  files.push(
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: "CLAUDE.md",
      headerTitle: "CLAUDE.md",
      blockBody: rulesMarkdown(ctx.projectId, ctx.filePolicy),
      dryRun: ctx.dryRun,
    })
  );

  const preRel = ".claude/hooks/mcp2_pretool.mjs";
  const startRel = ".claude/hooks/mcp2_session_start.mjs";
  if (!ctx.dryRun) {
    atomicWriteText(
      resolveSafePath(ctx.workspaceRoot, preRel),
      claudePreToolHookSource(ctx.projectId, ctx.dbPath, ctx.filePolicy)
    );
    atomicWriteText(
      resolveSafePath(ctx.workspaceRoot, startRel),
      claudeSessionStartHookSource(ctx.projectId, ctx.dbPath)
    );
  }
  files.push(preRel, startRel);

  files.push(
    mergeWorkspaceJson({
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

function applyClaudeDesktop(ctx: HarnessCtx): string[] {
  const absPath = getGlobalClientConfigPath("claude-desktop", ctx.platformEnv);
  const entry = serverEntry({ ...ctx, scope: "global" });
  return [
    mergeJsonAtPath({
      absPath,
      displayPath: absPath,
      patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
      dryRun: ctx.dryRun,
    }),
  ];
}

function applyCursor(ctx: HarnessCtx): string[] {
  if (ctx.scope === "global") {
    const absPath = getGlobalClientConfigPath("cursor", ctx.platformEnv);
    const entry = serverEntry({ ...ctx, scope: "global" });
    return [
      mergeJsonAtPath({
        absPath,
        displayPath: absPath,
        patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
        dryRun: ctx.dryRun,
      }),
    ];
  }

  const files: string[] = [];
  const entry = serverEntry(ctx);

  files.push(
    mergeWorkspaceJson({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".cursor/mcp.json",
      patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
      dryRun: ctx.dryRun,
    })
  );

  const globsCsv = ctx.filePolicy.managed_extensions.map((ext) => `*${ext}`).join(", ");
  const docsExtsLabel = ctx.filePolicy.managed_extensions.map((e) => `\`${e}\``).join(", ");
  const memRule = `---
description: "Consulta y persistencia de memoria del proyecto y errores conocidos vía mcp2-core"
alwaysApply: true
---
${rulesMarkdown(ctx.projectId, ctx.filePolicy)}
`;
  const docsRule = `---
description: "Delegar documentación y configs a mcp2-core (solo genera .yaml/.yml y .md; .json/.mdc -> .yaml)"
globs: "*.md, *.yaml, *.yml, *.json"
alwaysApply: false
---
Al crear o editar documentación o configs (${docsExtsLabel} o \`.json\` no protegidos):
1. Usa \`mcp2-core:execute\` (\`doc.create\`, \`md.section\`, \`yaml.patch\`, \`json.patch\`).
2. Los \`.md\` se mantienen como \`.md\`, los \`.yaml\`/\`.yml\` como YAML y los \`.json\`/\`.mdc\` se convierten automáticamente a \`.yaml\`.
3. Usa \`mcp2-core:search\` con \`target="templates"\` para crear ADRs, READMEs, workflows o reglas sin redactar desde cero.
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
  if (ctx.scope === "global") {
    const absPath = getGlobalClientConfigPath("vscode", ctx.platformEnv);
    const entry = serverEntry({ ...ctx, scope: "global", includeTypeStdio: true });
    return [
      mergeJsonAtPath({
        absPath,
        displayPath: absPath,
        patchFn: (data) => patchNestedServerKey(data, "servers", entry),
        dryRun: ctx.dryRun,
      }),
    ];
  }

  const files: string[] = [];
  const entry = serverEntry({ ...ctx, includeTypeStdio: true });

  files.push(
    mergeWorkspaceJson({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".vscode/mcp.json",
      patchFn: (data) => patchNestedServerKey(data, "servers", entry),
      dryRun: ctx.dryRun,
    })
  );

  files.push(
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".github/copilot-instructions.md",
      headerTitle: "Copilot Instructions",
      blockBody: rulesMarkdown(ctx.projectId, ctx.filePolicy),
      dryRun: ctx.dryRun,
    })
  );
  return files;
}

function applyOpenCode(ctx: HarnessCtx): string[] {
  if (ctx.scope === "global") {
    const absPath = getGlobalClientConfigPath("opencode", ctx.platformEnv);
    const entry = openCodeEntry({ ...ctx, scope: "global" });
    return [
      mergeJsonAtPath({
        absPath,
        displayPath: absPath,
        patchFn: (data) => patchOpenCodeConfig(data, entry),
        dryRun: ctx.dryRun,
      }),
    ];
  }

  const files: string[] = [];
  const entry = openCodeEntry(ctx);
  files.push(
    mergeWorkspaceJson({
      workspaceRoot: ctx.workspaceRoot,
      relPath: "opencode.json",
      patchFn: (data) => patchOpenCodeConfig(data, entry),
      dryRun: ctx.dryRun,
    })
  );
  files.push(
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: "AGENTS.md",
      headerTitle: "AGENTS.md",
      blockBody: rulesMarkdown(ctx.projectId, ctx.filePolicy),
      dryRun: ctx.dryRun,
    })
  );
  return files;
}

function applyWindsurf(ctx: HarnessCtx): string[] {
  if (ctx.scope === "global") {
    const absPath = getGlobalClientConfigPath("windsurf", ctx.platformEnv);
    const entry = serverEntry({ ...ctx, scope: "global" });
    return [
      mergeJsonAtPath({
        absPath,
        displayPath: absPath,
        patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
        dryRun: ctx.dryRun,
      }),
    ];
  }

  return [
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".windsurf/rules/mcp2-core.md",
      headerTitle: "Windsurf MCP 2.0 Rules",
      blockBody: rulesMarkdown(ctx.projectId, ctx.filePolicy),
      dryRun: ctx.dryRun,
    }),
  ];
}

function applyCline(ctx: HarnessCtx): string[] {
  if (ctx.scope === "global") {
    const absPath = getGlobalClientConfigPath("cline", ctx.platformEnv);
    const entry = serverEntry({ ...ctx, scope: "global" });
    return [
      mergeJsonAtPath({
        absPath,
        displayPath: absPath,
        patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
        dryRun: ctx.dryRun,
      }),
    ];
  }

  return [
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".clinerules/mcp2-core.md",
      headerTitle: "Cline MCP 2.0 Rules",
      blockBody: rulesMarkdown(ctx.projectId, ctx.filePolicy),
      dryRun: ctx.dryRun,
    }),
  ];
}

function applyRoo(ctx: HarnessCtx): string[] {
  if (ctx.scope === "global") {
    const absPath = getGlobalClientConfigPath("roo", ctx.platformEnv);
    const entry = serverEntry({ ...ctx, scope: "global" });
    return [
      mergeJsonAtPath({
        absPath,
        displayPath: absPath,
        patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
        dryRun: ctx.dryRun,
      }),
    ];
  }

  const files: string[] = [];
  const entry = serverEntry(ctx);
  files.push(
    mergeWorkspaceJson({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".roo/mcp.json",
      patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
      dryRun: ctx.dryRun,
    })
  );
  files.push(
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: ".roo/rules/mcp2-core.md",
      headerTitle: "Roo Code MCP 2.0 Rules",
      blockBody: rulesMarkdown(ctx.projectId, ctx.filePolicy),
      dryRun: ctx.dryRun,
    })
  );
  return files;
}

function applyAntigravity(ctx: HarnessCtx): string[] {
  if (ctx.scope === "global") {
    const absPath = getGlobalClientConfigPath("antigravity", ctx.platformEnv);
    const entry = serverEntry({ ...ctx, scope: "global" });
    return [
      mergeJsonAtPath({
        absPath,
        displayPath: absPath,
        patchFn: (data) => patchNestedServerKey(data, "mcpServers", entry),
        dryRun: ctx.dryRun,
      }),
    ];
  }

  const files: string[] = [];
  files.push(
    upsertDelimitedBlock({
      workspaceRoot: ctx.workspaceRoot,
      relPath: "AGENTS.md",
      headerTitle: "AGENTS.md",
      blockBody: rulesMarkdown(ctx.projectId, ctx.filePolicy),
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

const ADAPTER_DISPATCH: Record<string, (ctx: HarnessCtx) => string[]> = {
  claude: applyClaude,
  "claude-desktop": applyClaudeDesktop,
  cursor: applyCursor,
  vscode: applyVscode,
  opencode: applyOpenCode,
  windsurf: applyWindsurf,
  cline: applyCline,
  roo: applyRoo,
  antigravity: applyAntigravity,
};

function resolveTargets(
  rawHarness: string | undefined,
  scope: InstallScope,
  workspaceRoot: string,
  platformEnv: PlatformPathsEnv
): string[] {
  const raw = (rawHarness ?? "auto").trim().toLowerCase();
  if (raw === "auto") {
    if (scope === "global") {
      const detected = detectInstalledGlobalClients(platformEnv);
      return detected.length > 0 ? detected : ["claude-desktop", "cursor", "vscode", "opencode"];
    }
    return detectHarnesses(workspaceRoot);
  }

  if (raw === "all") {
    return scope === "global"
      ? Object.keys(ADAPTER_DISPATCH)
      : [...PROJECT_DEFAULT_HARNESSES];
  }

  const targets: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const norm = normalizeHarnessName(part);
    if (!norm) continue;
    if (!(norm in ADAPTER_DISPATCH)) {
      throw new Error(
        `Unsupported harness ${JSON.stringify(part)}. Expected auto, all, or ${SUPPORTED_HARNESSES.join(", ")}.`
      );
    }
    if (!targets.includes(norm)) targets.push(norm);
  }

  if (targets.length === 0) {
    throw new Error("No valid harness names provided.");
  }
  return targets;
}

export function applyHarnessConfigs(opts: {
  workspaceRoot: string;
  serverPackageRoot: string;
  dbPath: string;
  projectId: string;
  harness?: string;
  scope?: InstallScope;
  portable?: boolean;
  npxPackage?: string | null;
  dryRun?: boolean;
  platformEnv?: PlatformPathsEnv;
  filePolicy?: FilePolicy;
}): { harnesses: string[]; scope: InstallScope; generated_files: string[]; status: string } {
  const scope: InstallScope = opts.scope === "global" ? "global" : "project";
  const platformEnv = opts.platformEnv ?? {};
  const targets = resolveTargets(opts.harness, scope, opts.workspaceRoot, platformEnv);
  const firstProfile = targets[0] ?? "generic";
  const fallbackPolicy = extractFilePolicy({
    harness_profile: firstProfile,
    ...getHarnessPreset(firstProfile),
  });

  const ctx: HarnessCtx = {
    workspaceRoot: opts.workspaceRoot,
    serverPackageRoot: opts.serverPackageRoot,
    dbPath: opts.dbPath,
    projectId: opts.projectId,
    scope,
    portable: Boolean(opts.portable),
    npxPackage: opts.npxPackage ?? null,
    dryRun: Boolean(opts.dryRun),
    platformEnv,
    filePolicy: opts.filePolicy ?? fallbackPolicy,
  };

  const generated: string[] = [];
  for (const name of targets) {
    // claude-desktop only has a global config; never pollute repo root.
    if (name === "claude-desktop" && ctx.scope === "project") {
      generated.push(...applyClaudeDesktop({ ...ctx, scope: "global" }));
      continue;
    }
    generated.push(...ADAPTER_DISPATCH[name]!(ctx));
  }

  return {
    harnesses: targets,
    scope,
    generated_files: generated,
    status: ctx.dryRun ? "dry_run" : "ok",
  };
}

/** Generate ready-to-paste client configs for stdio and streamable-http transports. */
export function buildClientConfigSnippets(opts: {
  serverPackageRoot: string;
  dbPath: string;
  workspaceRoot?: string;
  portable?: boolean;
  npxPackage?: string | null;
  httpUrl?: string;
  platformEnv?: PlatformPathsEnv;
}): Record<string, unknown> {
  const globalStdio = serverEntry({
    serverPackageRoot: opts.serverPackageRoot,
    dbPath: opts.dbPath,
    scope: "global",
    portable: opts.portable,
    npxPackage: opts.npxPackage,
  });
  const vscodeGlobal = serverEntry({
    serverPackageRoot: opts.serverPackageRoot,
    dbPath: opts.dbPath,
    scope: "global",
    portable: opts.portable,
    npxPackage: opts.npxPackage,
    includeTypeStdio: true,
  });
  const ocGlobal = openCodeEntry({
    serverPackageRoot: opts.serverPackageRoot,
    dbPath: opts.dbPath,
    scope: "global",
    portable: opts.portable,
    npxPackage: opts.npxPackage,
  });

  const dbForward = path.resolve(opts.dbPath).replace(/\\/g, "/");
  const cliJs = path.join(opts.serverPackageRoot, "dist", "cli.js").replace(/\\/g, "/");
  const nodeBin = opts.portable ? "node" : process.execPath;
  const httpUrl = opts.httpUrl ?? "http://127.0.0.1:8765/mcp";

  return {
    claude_desktop: {
      config_path: getGlobalClientConfigPath("claude-desktop", opts.platformEnv),
      config: { mcpServers: { "mcp2-core": globalStdio } },
    },
    claude_code: {
      cli_command: opts.npxPackage
        ? `claude mcp add --scope user mcp2-core -e MCP2_DB_PATH=${dbForward} -- npx -y ${opts.npxPackage}`
        : `claude mcp add --scope user mcp2-core -e MCP2_DB_PATH=${dbForward} -- "${nodeBin}" "${cliJs}"`,
      project_mcp_json: {
        mcpServers: {
          "mcp2-core": serverEntry({
            serverPackageRoot: opts.serverPackageRoot,
            dbPath: opts.dbPath,
            workspaceRoot: opts.workspaceRoot,
            scope: "project",
            portable: opts.portable,
            npxPackage: opts.npxPackage,
          }),
        },
      },
    },
    cursor: {
      global_config_path: getGlobalClientConfigPath("cursor", opts.platformEnv),
      config: { mcpServers: { "mcp2-core": globalStdio } },
    },
    vscode_copilot: {
      user_config_path: getGlobalClientConfigPath("vscode", opts.platformEnv),
      workspace_config_path: ".vscode/mcp.json",
      config: { servers: { "mcp2-core": vscodeGlobal } },
      http_config: { servers: { "mcp2-core": { type: "http", url: httpUrl } } },
    },
    windsurf: {
      config_path: getGlobalClientConfigPath("windsurf", opts.platformEnv),
      config: { mcpServers: { "mcp2-core": globalStdio } },
    },
    opencode: {
      config_path: getGlobalClientConfigPath("opencode", opts.platformEnv),
      config: { mcp: { servers: { "mcp2-core": ocGlobal } } },
    },
    cline: {
      config_path: getGlobalClientConfigPath("cline", opts.platformEnv),
      config: { mcpServers: { "mcp2-core": globalStdio } },
    },
    roo_code: {
      global_config_path: getGlobalClientConfigPath("roo", opts.platformEnv),
      config: { mcpServers: { "mcp2-core": globalStdio } },
    },
    streamable_http_server: {
      start_command: `"${nodeBin}" "${cliJs}" --transport streamable-http --host 127.0.0.1 --port 8765`,
      endpoint: httpUrl,
      health: httpUrl.replace(/\/mcp\/?$/, "/health"),
    },
    harness_v2_mcp_yaml: {
      target_file: "core/config/mcp.yaml",
      entry: {
        "mcp2-core": {
          ...globalStdio,
          transport: "stdio",
          version: "0.1.0",
          purpose: "Docs YAML+MD (aidlc-docs), memoria FTS5, known-errors y Design System RAG",
        },
      },
    },
  };
}

function checkConfiguredInClient(client: string, cfgPath: string): {
  installed_client: boolean;
  config_exists: boolean;
  configured: boolean;
} {
  const dirExists = fs.existsSync(path.dirname(cfgPath));
  const exists = fs.existsSync(cfgPath);
  if (!exists) {
    return { installed_client: dirExists, config_exists: false, configured: false };
  }
  try {
    const parsed = parseJsonc(fs.readFileSync(cfgPath, "utf8"));
    let configured = false;
    if (client === "vscode") {
      configured = Boolean((parsed.servers as Record<string, unknown> | undefined)?.["mcp2-core"]);
    } else if (client === "opencode") {
      const mcp = parsed.mcp as Record<string, unknown> | undefined;
      configured = Boolean((mcp?.servers as Record<string, unknown> | undefined)?.["mcp2-core"]);
    } else {
      configured = Boolean((parsed.mcpServers as Record<string, unknown> | undefined)?.["mcp2-core"]);
    }
    return { installed_client: true, config_exists: true, configured };
  } catch {
    return { installed_client: true, config_exists: true, configured: false };
  }
}

export function inspectEnvironment(opts: {
  serverPackageRoot: string;
  dbPath: string;
  platformEnv?: PlatformPathsEnv;
}): Record<string, unknown> {
  const [majorStr, minorStr] = process.versions.node.split(".");
  const major = Number(majorStr ?? 0);
  const minor = Number(minorStr ?? 0);
  const nodeOk = major > 22 || (major === 22 && minor >= 5);

  const cliEntry = path.join(opts.serverPackageRoot, "dist", "cli.js");
  const built = fs.existsSync(cliEntry);

  const clientsToCheck = [
    "claude-desktop",
    "claude",
    "cursor",
    "vscode",
    "opencode",
    "windsurf",
    "cline",
    "roo",
    "antigravity",
  ];
  const clients: Record<string, unknown> = {};
  for (const client of clientsToCheck) {
    const cfgPath = getGlobalClientConfigPath(client, opts.platformEnv);
    clients[client] = {
      config_path: cfgPath,
      ...checkConfiguredInClient(client, cfgPath),
    };
  }

  return {
    node_version: process.versions.node,
    node_ok: nodeOk,
    package_root: opts.serverPackageRoot,
    cli_entry: cliEntry,
    cli_built: built,
    db_path: path.resolve(opts.dbPath),
    db_exists: fs.existsSync(opts.dbPath),
    clients,
  };
}
