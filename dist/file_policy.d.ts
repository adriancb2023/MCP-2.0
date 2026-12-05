/**
 * YAML + Markdown file policy and per-harness presets (`mcp2-core` only writes `.yaml`, `.yml`, and `.md`).
 */
export declare const MANAGED_OUTPUT_EXTENSIONS: readonly [".yaml", ".yml", ".md"];
export declare const YAML_ONLY_EXTENSIONS: readonly [".yaml", ".yml"];
export declare const CONVERTIBLE_INPUT_EXTENSIONS: readonly [".json", ".mdc", ".markdown"];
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
export declare const DEFAULT_BLOCKED_PATHS: string[];
export declare const HARNESS_FILE_PRESETS: Record<string, HarnessFilePreset>;
export declare function normalizeHarnessProfile(raw?: string | null): string;
export declare function getHarnessPreset(profile?: string | null): HarnessFilePreset;
export declare function normalizeExtList(exts?: string[] | null): string[];
export declare function isYamlExtension(ext: string): boolean;
export declare function isManagedOutputExtension(ext: string): boolean;
/** Validate that managed_extensions stays strictly within `.yaml`, `.yml`, and `.md`. */
export declare function validateManagedExtensions(exts: string[]): string[];
export declare function normalizePathPatternList(patterns?: string[] | null): string[];
export declare function matchesPathPattern(relPath: string, pattern: string): boolean;
export declare function extractFilePolicy(prefs: Record<string, unknown>): FilePolicy;
export interface PolicyCheckResult {
    allowed: boolean;
    outputPath?: string;
    outputFormat?: "yaml" | "md";
    convertedFrom?: string | null;
    conversion?: string | null;
    rule?: "yaml_or_md_only" | "blocked_paths" | "blocked_extensions" | "managed_extensions" | "allowed_paths";
    reason?: string;
}
/**
 * Validate `relPath` against active project policy so disk writes are strictly
 * `.yaml`, `.yml`, or `.md` (converting `.json`/`.mdc` -> `.yaml` and `.markdown` -> `.md`).
 */
export declare function resolveDocWritePolicy(relPath: string, policy: FilePolicy): PolicyCheckResult;
export declare function checkFilePolicy(relPath: string, policy: FilePolicy): PolicyCheckResult;
