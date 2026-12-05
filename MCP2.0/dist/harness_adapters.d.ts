/**
 * Universal MCP client & harness adapters, JSONC-safe config merging,
 * copy-paste snippet generator, and environment diagnostics (`--doctor`).
 */
import { type FilePolicy } from "./file_policy.js";
export declare const PROJECT_DEFAULT_HARNESSES: readonly ["claude", "cursor", "vscode", "antigravity"];
export declare const SUPPORTED_HARNESSES: readonly ["claude", "claude-desktop", "cursor", "vscode", "copilot", "opencode", "windsurf", "cline", "roo", "antigravity"];
export declare const RULES_BLOCK_START = "<!-- mcp2:rules:start -->";
export declare const RULES_BLOCK_END = "<!-- mcp2:rules:end -->";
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
/**
 * Strip `//` line comments, block comments, and trailing commas outside JSON string literals
 * so `.vscode/mcp.json` or `opencode.jsonc` files can be safely parsed and merged.
 */
export declare function parseJsonc(raw: string): Record<string, unknown>;
export declare function getGlobalClientConfigPath(client: string, env?: PlatformPathsEnv): string;
export declare function normalizeHarnessName(raw: string): string;
export declare function detectHarnesses(workspaceRoot: string): string[];
export declare function detectInstalledGlobalClients(env?: PlatformPathsEnv): string[];
export declare function serverEntry(opts: {
    serverPackageRoot: string;
    dbPath: string;
    workspaceRoot?: string | null;
    scope?: InstallScope;
    portable?: boolean;
    npxPackage?: string | null;
    includeTypeStdio?: boolean;
}): Record<string, unknown>;
export declare function applyHarnessConfigs(opts: {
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
}): {
    harnesses: string[];
    scope: InstallScope;
    generated_files: string[];
    status: string;
};
/** Generate ready-to-paste client configs for stdio and streamable-http transports. */
export declare function buildClientConfigSnippets(opts: {
    serverPackageRoot: string;
    dbPath: string;
    workspaceRoot?: string;
    portable?: boolean;
    npxPackage?: string | null;
    httpUrl?: string;
    platformEnv?: PlatformPathsEnv;
}): Record<string, unknown>;
export declare function inspectEnvironment(opts: {
    serverPackageRoot: string;
    dbPath: string;
    platformEnv?: PlatformPathsEnv;
}): Record<string, unknown>;
