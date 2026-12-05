/**
 * Direct MCP-to-MCP client connector to harvest Figma Design System variables & component context
 * (e.g. Figma Desktop MCP at http://127.0.0.1:3845/mcp or compatible remote HTTPS endpoints)
 * into the local SQLite DesignSystemStore RAG.
 */
import { DesignSystemStore } from "./design_system.js";
export declare const DEFAULT_FIGMA_DESKTOP_MCP_URL = "http://127.0.0.1:3845/mcp";
export declare const DEFAULT_FIGMA_SYNC_TOOLS: readonly ["get_variable_defs", "get_design_context"];
export interface ParsedFigmaTarget {
    canonicalFigmaUrl: string | null;
    fileKey: string | null;
    fileTitle: string | null;
    nodeId: string | null;
}
export interface FigmaToolOutput {
    toolName: string;
    payloads: unknown[];
    rawTexts: string[];
}
export interface FigmaMcpSyncOptions {
    mcpUrl?: string | null;
    figmaUrl?: string | null;
    nodeId?: string | null;
    tools?: string[] | null;
    toolArgs?: Record<string, unknown> | null;
    authToken?: string | null;
    systemSlug?: string | null;
    name?: string | null;
    version?: string | null;
    ownerTeam?: string | null;
}
export interface FigmaMcpSyncResult {
    mcp_url: string;
    figma_url: string | null;
    node_id: string | null;
    file_key: string | null;
    tools_called: string[];
    system_slug: string;
    system_name: string;
    version: string;
    created: number;
    updated: number;
    entry_ids: string[];
    warnings?: string[];
}
/** Extract Figma fileKey, human-readable title, and normalized `XX:YY` nodeId from URL/nodeId inputs. */
export declare function parseFigmaTarget(figmaUrl?: string | null, explicitNodeId?: string | null): ParsedFigmaTarget;
/** Extract JSON objects from `structuredContent`, plain JSON text blocks, or fenced JSON code blocks. */
export declare function extractToolPayloads(callResult: unknown): {
    payloads: unknown[];
    rawTexts: string[];
};
/** Convert parsed & plain-text Figma MCP tool outputs into normalized DesignSystemStore entries. */
export declare function ingestFigmaToolOutputs(store: DesignSystemStore, outputs: FigmaToolOutput[], opts: {
    systemSlug?: string | null;
    name?: string | null;
    version?: string | null;
    ownerTeam?: string | null;
    sourceRef: string;
    figmaTitle?: string | null;
}): {
    system_slug: string;
    system_name: string;
    version: string;
    created: number;
    updated: number;
    entry_ids: string[];
};
/**
 * Connect directly to a Figma MCP server (default: Figma Desktop at http://127.0.0.1:3845/mcp),
 * fetch variables and design context, and store normalized RAG entries in `DesignSystemStore`.
 */
export declare function syncDesignSystemFromMcp(store: DesignSystemStore, opts?: FigmaMcpSyncOptions): Promise<FigmaMcpSyncResult>;
