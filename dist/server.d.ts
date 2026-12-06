/** MCP 2.0 server factory (`mcp2-core`) using @modelcontextprotocol/server v2 + Skills. */
import { McpServer } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { type WorkspaceScanResult } from "./bootstrap.js";
import { type Settings, type SettingsOverrides } from "./config.js";
import { TemplateEngine } from "./docs_engine/templates.js";
import { AutoCapture } from "./memory_engine/auto_capture.js";
import { CodeKnowledgeBase } from "./memory_engine/code_kb.js";
import { Database } from "./memory_engine/db.js";
import { DesignSystemStore } from "./memory_engine/design_system.js";
import { MemoryExporter } from "./memory_engine/exporter.js";
import { HybridSearchEngine } from "./memory_engine/hybrid_search.js";
import { GlobalRulesStore } from "./memory_engine/global_rules.js";
import { MemoryStore } from "./memory_engine/memory_store.js";
export declare const CAPABILITIES_CATALOG: Array<{
    op: string;
    args: string;
}>;
export interface MCP2Context {
    settings: Settings;
    db: Database;
    memory: MemoryStore;
    kb: CodeKnowledgeBase;
    rules: GlobalRulesStore;
    designSystem: DesignSystemStore;
    templates: TemplateEngine;
    exporter: MemoryExporter;
    autoCapture: AutoCapture;
    searchEngine: HybridSearchEngine;
    skillsCatalog: SkillCatalog | null;
    scanCache: Map<string, {
        scan: WorkspaceScanResult;
        expiresAt: number;
    }>;
}
export declare function createContext(overrides?: SettingsOverrides): Promise<MCP2Context>;
/** Trim lower-priority fields first when serialized search payload exceeds `maxChars`. */
export declare function enforceSearchBudget(payload: Record<string, unknown>, maxChars: number): Record<string, unknown>;
export declare function createMcpServer(ctx: MCP2Context): McpServer;
