/** Passive document-to-memory auto-capture and inverse harness doc sync. */
import { CodeKnowledgeBase } from "./code_kb.js";
import { MemoryStore } from "./memory_store.js";
export declare const HARNESS_BLOCK_START = "<!-- mcp2:memory:start -->";
export declare const HARNESS_BLOCK_END = "<!-- mcp2:memory:end -->";
export declare class AutoCapture {
    private readonly memory;
    private readonly kb;
    constructor(memory: MemoryStore, kb: CodeKnowledgeBase);
    captureDocCreate(opts: {
        workspaceRoot: string;
        projectId: string;
        relPath: string;
        template: string;
        variables: Record<string, unknown>;
    }): string[];
    captureFileUpdate(opts: {
        workspaceRoot: string;
        projectId: string;
        relPath: string;
    }): string[];
    private captureYamlDocument;
    private captureMarkdownMap;
    private captureManifest;
    private extractCompose;
    private extractPackageJson;
    syncHarnessMemoryBlock(opts: {
        workspaceRoot: string;
        projectId: string;
        targetRelPath: string;
        maxItems?: number;
    }): {
        path: string;
        synced_entries: number;
    } | null;
}
