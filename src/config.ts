/** Runtime configuration and workspace identity helpers. */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface Settings {
  dbPath: string;
  defaultWorkspace: string;
  hasExplicitWorkspace: boolean;
  packageRoot: string;
  templatesDir: string;
  customTemplatesDir: string | null;
  skillsDir: string;
  embedProvider: string;
  embedModel: string;
  autoSyncHarnessDocs: boolean;
  maxBatchOps: number;
  maxSearchLimit: number;
  npxPackage: string | null;
}

export interface SettingsOverrides {
  dbPath?: string;
  workspace?: string;
  customTemplatesDir?: string | null;
}

function findPackageRoot(): string {
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    const pkgFile = path.join(current, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as { name?: string };
        if (parsed.name === "mcp2-core") {
          return current;
        }
      } catch {
        // continue walking up
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function expandHome(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

export function defaultDbPath(): string {
  return path.join(os.homedir(), ".mcp2-memory", "knowledge.db");
}

export function loadSettings(overrides: SettingsOverrides = {}): Settings {
  const pkgRoot = findPackageRoot();
  const rawDb = overrides.dbPath ?? process.env.MCP2_DB_PATH;
  const resolvedDb = rawDb ? path.resolve(expandHome(rawDb)) : defaultDbPath();

  const rawWs = overrides.workspace ?? process.env.MCP2_DEFAULT_WORKSPACE;
  const hasExplicitWorkspace = Boolean(rawWs && rawWs.trim());
  const resolvedWs = path.resolve(hasExplicitWorkspace ? expandHome(rawWs!.trim()) : process.cwd());

  const rawCustomTpl =
    overrides.customTemplatesDir !== undefined
      ? overrides.customTemplatesDir
      : process.env.MCP2_TEMPLATES_DIR;
  const customTpl = rawCustomTpl ? path.resolve(expandHome(rawCustomTpl)) : null;

  const autoSyncRaw = (process.env.MCP2_AUTO_SYNC_HARNESS_DOCS ?? "false").trim().toLowerCase();
  const autoSync = ["1", "true", "yes", "on"].includes(autoSyncRaw);

  return {
    dbPath: resolvedDb,
    defaultWorkspace: resolvedWs,
    hasExplicitWorkspace,
    packageRoot: pkgRoot,
    templatesDir: path.join(pkgRoot, "templates"),
    customTemplatesDir: customTpl,
    skillsDir: path.join(pkgRoot, "skills"),
    embedProvider: (process.env.MCP2_EMBED_PROVIDER ?? "tfidf").trim().toLowerCase(),
    embedModel: (process.env.MCP2_EMBED_MODEL ?? "Xenova/multilingual-e5-small").trim(),
    autoSyncHarnessDocs: autoSync,
    maxBatchOps: Number.parseInt(process.env.MCP2_MAX_BATCH_OPS ?? "20", 10) || 20,
    maxSearchLimit: Number.parseInt(process.env.MCP2_MAX_SEARCH_LIMIT ?? "15", 10) || 15,
    npxPackage: process.env.MCP2_NPX_PACKAGE?.trim() || null,
  };
}

/** Create a stable, readable project identifier from a workspace path. */
export function deriveProjectId(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const slug =
    path
      .basename(resolved)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "workspace";
  const digest = crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 6);
  return `${slug}-${digest}`;
}

/** Check whether the current module was invoked directly as a CLI entrypoint (including npm shims). */
export function isDirectCliRun(importMetaUrl: string): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const resolvedArg = fs.realpathSync(argv1);
    const resolvedSelf = fs.realpathSync(fileURLToPath(importMetaUrl));
    return process.platform === "win32"
      ? resolvedArg.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedArg === resolvedSelf;
  } catch {
    return false;
  }
}

/**
 * Detect GUI-launcher / OS system directories (e.g. Claude Desktop spawning in System32, /, or ~)
 * so global MCP clients without an open project do not pollute the DB with fake workspaces.
 */
export function isLikelySystemOrHomeDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const norm = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const parsed = path.parse(resolved);
  if (norm === (process.platform === "win32" ? parsed.root.toLowerCase() : parsed.root)) {
    return true;
  }

  const home = path.resolve(os.homedir());
  if (norm === (process.platform === "win32" ? home.toLowerCase() : home)) {
    return true;
  }

  const systemCandidates = [
    process.env.SystemRoot,
    process.env.WINDIR,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    os.tmpdir(),
    "/Applications",
    "/System",
    "/usr",
    "/bin",
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const candidate of systemCandidates) {
    const base = path.resolve(candidate);
    const cmpBase = process.platform === "win32" ? base.toLowerCase() : base;
    if (norm === cmpBase) return true;
    // Direct matches under OS system folders (System32, SysWOW64, WindowsApps, Claude.exe dir, etc.)
    if (process.platform === "win32") {
      const winRoot = path.resolve(process.env.SystemRoot || "C:\\Windows").toLowerCase();
      if (norm.startsWith(`${winRoot}${path.sep}`)) return true;
      const localApp = process.env.LOCALAPPDATA
        ? path.resolve(process.env.LOCALAPPDATA).toLowerCase()
        : null;
      if (localApp && (norm.startsWith(`${localApp}\\programs`) || norm.startsWith(`${localApp}\\anthropic`) || norm.startsWith(`${localApp}\\claude`))) {
        return true;
      }
    } else if (norm.startsWith("/applications/") || norm.startsWith("/system/") || norm.startsWith("/usr/")) {
      return true;
    }
  }

  return false;
}
