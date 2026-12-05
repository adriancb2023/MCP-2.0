/** Runtime configuration and workspace identity helpers. */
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
export declare function defaultDbPath(): string;
export declare function loadSettings(overrides?: SettingsOverrides): Settings;
/** Create a stable, readable project identifier from a workspace path. */
export declare function deriveProjectId(workspaceRoot: string): string;
/** Check whether the current module was invoked directly as a CLI entrypoint (including npm shims). */
export declare function isDirectCliRun(importMetaUrl: string): boolean;
/**
 * Detect GUI-launcher / OS system directories (e.g. Claude Desktop spawning in System32, /, or ~)
 * so global MCP clients without an open project do not pollute the DB with fake workspaces.
 */
export declare function isLikelySystemOrHomeDir(dirPath: string): boolean;
