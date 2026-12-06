/**
 * YAML + Markdown file policy and per-harness presets (`mcp2-core` only writes `.yaml`, `.yml`, and `.md`).
 */

import path from "node:path";

import { resolveDocTargetPath } from "./docs_engine/md_to_yaml.js";

export const MANAGED_OUTPUT_EXTENSIONS = [".yaml", ".yml", ".md"] as const;
export const YAML_ONLY_EXTENSIONS = [".yaml", ".yml"] as const;
export const CONVERTIBLE_INPUT_EXTENSIONS = [".json", ".mdc", ".markdown"] as const;

export interface FilePolicy {
  harness_profile: string;
  docs_dir: string;
  managed_extensions: string[];
  blocked_extensions: string[];
  allowed_paths: string[];
  blocked_paths: string[];
  preferred_format: string | null;
}

export interface HarnessFilePreset {
  profile: string;
  managed_extensions: string[];
  blocked_extensions: string[];
  allowed_paths: string[];
  blocked_paths: string[];
  recommended_templates: string[];
  preferred_format: string;
  format_notes: string;
}

export const DEFAULT_BLOCKED_PATHS = [
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  ".env",
  ".env.*",
];

function buildDocPreset(
  profile: string,
  opts: {
    extraBlockedPaths?: string[];
    recommendedTemplates: string[];
    formatNotes: string;
  }
): HarnessFilePreset {
  return {
    profile,
    managed_extensions: [...MANAGED_OUTPUT_EXTENSIONS],
    blocked_extensions: [],
    allowed_paths: [],
    blocked_paths: [...DEFAULT_BLOCKED_PATHS, ...(opts.extraBlockedPaths ?? [])],
    recommended_templates: opts.recommendedTemplates,
    preferred_format: "yaml+md",
    format_notes: opts.formatNotes,
  };
}

export const HARNESS_FILE_PRESETS: Record<string, HarnessFilePreset> = {
  cursor: buildDocPreset("cursor", {
    extraBlockedPaths: [".cursor/mcp.json"],
    recommendedTemplates: ["cursor-rule", "adr", "readme", "compose"],
    formatNotes:
      "Modo YAML + Markdown: Cursor usa `.yaml`/`.yml` para configs/parches/reglas y `.md` para documentación.",
  }),
  claude: buildDocPreset("claude", {
    extraBlockedPaths: [".mcp.json", ".claude/settings.json"],
    recommendedTemplates: ["claude-rule", "adr", "readme", "github-workflow"],
    formatNotes:
      "Modo YAML + Markdown: reglas/configs en `.yaml`/`.yml` y specs/ADRs en `.md` o `.yaml` vía MCP.",
  }),
  vscode: buildDocPreset("vscode", {
    extraBlockedPaths: [".vscode/mcp.json"],
    recommendedTemplates: ["copilot-instructions", "adr", "readme", "github-workflow"],
    formatNotes:
      "Modo YAML + Markdown: instrucciones, docs `.md` y workflows `.yml` vía MCP.",
  }),
  opencode: buildDocPreset("opencode", {
    extraBlockedPaths: ["opencode.json", "opencode.jsonc"],
    recommendedTemplates: ["agents", "adr", "readme", "compose"],
    formatNotes:
      "Modo YAML + Markdown: instrucciones `.md` y configs `.yaml`/`.yml` vía MCP.",
  }),
  windsurf: buildDocPreset("windsurf", {
    recommendedTemplates: ["adr", "readme", "compose"],
    formatNotes: "Modo YAML + Markdown: Windsurf delega docs `.md` y configs `.yaml`/`.yml` al MCP.",
  }),
  cline: buildDocPreset("cline", {
    recommendedTemplates: ["adr", "readme", "compose"],
    formatNotes: "Modo YAML + Markdown: Cline delega docs `.md` y configs `.yaml`/`.yml` al MCP.",
  }),
  roo: buildDocPreset("roo", {
    extraBlockedPaths: [".roo/mcp.json"],
    recommendedTemplates: ["adr", "readme", "compose"],
    formatNotes: "Modo YAML + Markdown: Roo Code delega docs `.md` y configs `.yaml`/`.yml` al MCP.",
  }),
  aidlc: buildDocPreset("aidlc", {
    extraBlockedPaths: [
      ".factory/**",
      ".aidlc-orchestrator/**",
      "aidlc-docs/runs/*/journal.yaml",
      "aidlc-docs/runs/*/audit.yaml",
      "aidlc-docs/runs/*/journal.lock",
      "aidlc-docs/runs/*/approval.*.yaml",
      "**/*approval.*.yaml",
      "aidlc-docs/audit.md",
      "aidlc-docs/audit.md.lock",
      "aidlc-docs/known-errors.md",
      ".engram/**",
      ".codegraph/**",
      ".caveman.json",
      ".mcp.json",
      ".cursor/mcp.json",
      ".vscode/mcp.json",
      ".github/mcp.json",
    ],
    recommendedTemplates: [
      "spec",
      "product",
      "design",
      "architecture",
      "adr",
      "changelog",
      "questions",
      "questions-round",
      "plan-index",
      "unit-plan",
      "qa-report",
      "review-issues",
      "living-doc",
    ],
    formatNotes:
      "Modo AIDLC / Harness v2: escribe docs vivos (`spec.md`, `product.md`, `design.md`, `architecture.md`, `plan/*.plan.md`) en `aidlc-docs/` vía `.md`/`.yaml`; `.factory/`, `journal.yaml`, `audit.yaml` y `known-errors.md` quedan protegidos para el CLI `factory`.",
  }),
  "apex-harness": buildDocPreset("apex-harness", {
    recommendedTemplates: ["agents", "skill", "adr", "readme"],
    formatNotes: "Modo YAML + Markdown: Apex Harness delega docs `.md` y specs/configs `.yaml`/`.yml` al MCP.",
  }),
  antigravity: buildDocPreset("antigravity", {
    recommendedTemplates: ["agents", "skill", "adr", "readme"],
    formatNotes: "Modo YAML + Markdown: Antigravity delega docs `.md`, skills e instrucciones `.yaml`/`.md` al MCP.",
  }),
  generic: buildDocPreset("generic", {
    recommendedTemplates: ["adr", "readme", "compose", "github-workflow"],
    formatNotes: "Modo YAML + Markdown: `mcp2-core` genera exclusivamente `.yaml`, `.yml` y `.md`.",
  }),
};

export function normalizeHarnessProfile(raw?: string | null): string {
  const norm = (raw ?? "generic").trim().toLowerCase();
  if (norm === "copilot" || norm === "github-copilot" || norm === "vs-code") return "vscode";
  if (norm === "claude-code" || norm === "claude-desktop") return "claude";
  if (norm === "roo-code") return "roo";
  if (norm === "factory" || norm === "harness-v2" || norm === "aidlc-v2") return "aidlc";
  return norm in HARNESS_FILE_PRESETS ? norm : norm || "generic";
}

export function getHarnessPreset(profile?: string | null): HarnessFilePreset {
  const key = normalizeHarnessProfile(profile);
  return HARNESS_FILE_PRESETS[key] ?? HARNESS_FILE_PRESETS.generic!;
}

export function normalizeExtList(exts?: string[] | null): string[] {
  if (!exts) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of exts) {
    const clean = String(raw).trim().toLowerCase();
    if (!clean) continue;
    const withDot = clean.startsWith(".") ? clean : `.${clean}`;
    if (!seen.has(withDot)) {
      seen.add(withDot);
      out.push(withDot);
    }
  }
  return out;
}

export function isYamlExtension(ext: string): boolean {
  const norm = ext.trim().toLowerCase();
  return norm === ".yaml" || norm === ".yml";
}

export function isManagedOutputExtension(ext: string): boolean {
  const norm = ext.trim().toLowerCase();
  return norm === ".yaml" || norm === ".yml" || norm === ".md";
}

/** Validate that managed_extensions stays strictly within `.yaml`, `.yml`, and `.md`. */
export function validateManagedExtensions(exts: string[]): string[] {
  const normalized = normalizeExtList(exts);
  const invalid = normalized.filter((e) => !isManagedOutputExtension(e));
  if (invalid.length > 0) {
    throw new Error(
      `YAML+Markdown mode: managed_extensions only supports .yaml, .yml, and .md (rejected: ${invalid.join(", ")}).`
    );
  }
  return normalized.length > 0 ? normalized : [...MANAGED_OUTPUT_EXTENSIONS];
}

export function normalizePathPatternList(patterns?: string[] | null): string[] {
  if (!patterns) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of patterns) {
    const clean = String(raw).trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function globToRegex(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const effective = pattern.endsWith("/") ? `${norm}/**` : norm;

  let regexStr = "^";
  let i = 0;
  while (i < effective.length) {
    const ch = effective[i]!;
    if (ch === "*" && effective[i + 1] === "*") {
      if (effective[i + 2] === "/") {
        regexStr += "(?:.+/)?";
        i += 3;
      } else {
        regexStr += ".*";
        i += 2;
      }
      continue;
    }
    if (ch === "*") {
      regexStr += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
      continue;
    }
    regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  regexStr += "$";
  return new RegExp(regexStr, process.platform === "win32" ? "i" : "");
}

export function matchesPathPattern(relPath: string, pattern: string): boolean {
  const normPath = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const cleanPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleanPattern.includes("*") && !cleanPattern.includes("?")) {
    const cmpPath = process.platform === "win32" ? normPath.toLowerCase() : normPath;
    const cmpPat = process.platform === "win32" ? cleanPattern.toLowerCase() : cleanPattern;
    if (cmpPath === cmpPat || cmpPath.startsWith(`${cmpPat}/`)) {
      return true;
    }
  }
  return globToRegex(pattern).test(normPath);
}

export function extractFilePolicy(prefs: Record<string, unknown>): FilePolicy {
  const profile = normalizeHarnessProfile(prefs.harness_profile as string | undefined);
  const preset = getHarnessPreset(profile);
  const rawManaged = Array.isArray(prefs.managed_extensions)
    ? normalizeExtList(prefs.managed_extensions.map((x) => String(x))).filter(isManagedOutputExtension)
    : [...preset.managed_extensions];
  const managed = rawManaged.length > 0 ? rawManaged : [...MANAGED_OUTPUT_EXTENSIONS];

  const blockedExt = Array.isArray(prefs.blocked_extensions)
    ? normalizeExtList(prefs.blocked_extensions.map((x) => String(x))).filter(
        (e) => e !== ".json" && e !== ".mdc" && e !== ".markdown"
      )
    : [...preset.blocked_extensions];
  const allowedPaths = Array.isArray(prefs.allowed_paths)
    ? normalizePathPatternList(prefs.allowed_paths.map((x) => String(x)))
    : [...preset.allowed_paths];
  const blockedPaths = Array.isArray(prefs.blocked_paths)
    ? normalizePathPatternList(prefs.blocked_paths.map((x) => String(x)))
    : [...preset.blocked_paths];

  const rawPref = typeof prefs.preferred_format === "string" ? prefs.preferred_format.trim().toLowerCase() : "";
  const preferredFormat = rawPref || preset.preferred_format;

  return {
    harness_profile: profile,
    docs_dir: String(prefs.docs_dir ?? "docs"),
    managed_extensions: managed,
    blocked_extensions: blockedExt,
    allowed_paths: allowedPaths,
    blocked_paths: blockedPaths,
    preferred_format: preferredFormat,
  };
}

export interface PolicyCheckResult {
  allowed: boolean;
  outputPath?: string;
  outputFormat?: "yaml" | "md";
  convertedFrom?: string | null;
  conversion?: string | null;
  rule?:
    | "yaml_or_md_only"
    | "blocked_paths"
    | "blocked_extensions"
    | "managed_extensions"
    | "allowed_paths";
  reason?: string;
}

/**
 * Validate `relPath` against active project policy so disk writes are strictly
 * `.yaml`, `.yml`, or `.md` (converting `.json`/`.mdc` -> `.yaml` and `.markdown` -> `.md`).
 */
export function resolveDocWritePolicy(relPath: string, policy: FilePolicy): PolicyCheckResult {
  const normInput = relPath.replace(/\\/g, "/").replace(/^\.\//, "");

  // Check protected paths on the original input first (e.g. package.json, tsconfig.json, .env).
  for (const pattern of policy.blocked_paths) {
    if (matchesPathPattern(normInput, pattern)) {
      return {
        allowed: false,
        rule: "blocked_paths",
        reason:
          `Ruta '${normInput}' bloqueada para mcp2-core (regla blocked_paths='${pattern}'). ` +
          "Edita este archivo directamente o actualiza blocked_paths via workspace.configure.",
      };
    }
  }

  const resolved = resolveDocTargetPath(normInput);
  if (!resolved.outputFormat) {
    const inputExt = path.posix.extname(normInput).toLowerCase();
    return {
      allowed: false,
      rule: "yaml_or_md_only",
      reason:
        `Solo YAML y Markdown: '${normInput}' usa '${inputExt || "(sin extensión)"}', que no es .yaml/.yml/.md ni convertible (.json/.mdc -> .yaml, .markdown -> .md). ` +
        "Edita archivos de código con herramientas nativas.",
    };
  }

  const outputPath = resolved.outputPath;
  const finalExt = path.posix.extname(outputPath).toLowerCase();

  for (const pattern of policy.blocked_paths) {
    if (matchesPathPattern(outputPath, pattern)) {
      return {
        allowed: false,
        rule: "blocked_paths",
        reason:
          `Ruta destino '${outputPath}' bloqueada para mcp2-core (regla blocked_paths='${pattern}').`,
      };
    }
  }

  if (policy.blocked_extensions.includes(finalExt)) {
    return {
      allowed: false,
      rule: "blocked_extensions",
      reason:
        `Extensión '${finalExt}' bloqueada explícitamente en este proyecto ` +
        `(permitidas: ${policy.managed_extensions.join(", ") || "ninguna"}).`,
    };
  }

  if (policy.managed_extensions.length > 0 && !policy.managed_extensions.includes(finalExt)) {
    return {
      allowed: false,
      rule: "managed_extensions",
      reason:
        `Extensión '${finalExt}' no delegada a mcp2-core en este proyecto. ` +
        `Permitidas: ${policy.managed_extensions.join(", ")}.`,
    };
  }

  if (
    policy.allowed_paths.length > 0 &&
    !policy.allowed_paths.some((pattern) => matchesPathPattern(outputPath, pattern))
  ) {
    return {
      allowed: false,
      rule: "allowed_paths",
      reason:
        `Ruta '${outputPath}' fuera de allowed_paths (${policy.allowed_paths.join(", ")}). ` +
        "Usa una ruta permitida (p. ej. @docs/...) o actualiza allowed_paths via workspace.configure.",
    };
  }

  return {
    allowed: true,
    outputPath,
    outputFormat: resolved.outputFormat,
    convertedFrom: resolved.convertedFrom,
    conversion: resolved.conversion,
  };
}

export function checkFilePolicy(relPath: string, policy: FilePolicy): PolicyCheckResult {
  return resolveDocWritePolicy(relPath, policy);
}
