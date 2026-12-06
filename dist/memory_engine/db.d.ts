/** Node.js built-in SQLite WAL database manager with FTS5 triggers and helpers. */
import { DatabaseSync } from "node:sqlite";
export declare const SCHEMA_VERSION = 7;
export declare function utcNow(): string;
export declare function newId(prefix: string): string;
export declare function normalizeText(value: string | null | undefined): string;
export declare function computeHash(...parts: Array<string | null | undefined>): string;
export declare function normalizeTags(tags?: string[] | null): string[];
export declare function dumpJson(data: unknown): string;
export declare function loadJsonList(raw: string | null | undefined): string[];
export declare function truncateCompactText(value: unknown, maxChars?: number): string;
/** Strip null/undefined/empty values and bound long text fields for token-saving compact search payloads. */
export declare function compactRecord(row: Record<string, unknown>, textLimits?: Record<string, number>): Record<string, unknown>;
export type DbRow = Record<string, unknown>;
export declare class Database {
    readonly dbPath: string;
    readonly conn: DatabaseSync;
    constructor(dbPath: string);
    private initSchema;
    private migrateEmbeddingsSourceConstraint;
    private migrateWorkspacePrefsToYamlAndMd;
    private migrateWorkspacePrefsColumns;
    private migrateCodeKnowledgeColumns;
    private txDepth;
    private txSeq;
    transaction<T>(fn: () => T): T;
    ensureProject(projectId: string, opts?: {
        name?: string | null;
        rootPath?: string | null;
        stack?: string[] | null;
    }): string;
    getWorkspacePrefs(projectId: string): Record<string, unknown> | null;
    upsertWorkspacePrefs(opts: {
        projectId: string;
        workspaceRoot: string;
        harnessProfile?: string;
        docsDir?: string;
        managedExtensions?: string[];
        blockedExtensions?: string[];
        allowedPaths?: string[];
        blockedPaths?: string[];
        preferredFormat?: string | null;
        autoCapture?: boolean;
        configured?: boolean;
    }): Record<string, unknown>;
    recordTokenMetrics(bytesInputVars: number, bytesWritten: number): void;
    getTokenMetrics(): {
        ops_count: number;
        bytes_input_vars: number;
        bytes_written: number;
        estimated_tokens_saved: number;
        savings_ratio: number;
        updated_at: string | null;
    };
    close(): void;
}
