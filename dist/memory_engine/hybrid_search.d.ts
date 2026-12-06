/** FTS5 BM25 + optional lazy semantic search with Reciprocal Rank Fusion (RRF). */
import type { DatabaseSync } from "node:sqlite";
import { Database } from "./db.js";
export type VectorSearchFn = (conn: DatabaseSync, target: string, query: string, limit: number) => Array<[string, number]>;
export interface SearchQueryInput {
    target?: string;
    query?: string;
    projectId?: string | null;
    kinds?: string[] | null;
    language?: string | null;
    framework?: string | null;
    tags?: string[] | null;
    scope?: string;
    status?: string;
    mode?: string;
    detailLevel?: "compact" | "full";
    includeLinks?: boolean;
    limit?: number;
    maxAgeDays?: number | null;
    includeStale?: boolean;
}
export declare function extractSearchTokens(query: string): string[];
export declare function buildFtsMatchExpression(query: string): string;
export declare class HybridSearchEngine {
    private readonly db;
    private readonly vectorSearchFn;
    private readonly maxLimit;
    constructor(db: Database, opts?: {
        vectorSearchFn?: VectorSearchFn | null;
        maxLimit?: number;
    });
    search(input: SearchQueryInput): {
        hits: Array<Record<string, unknown>>;
        total: number;
        search_mode_used: string;
    };
    private searchFts;
    private queryDesignFts;
    private queryMemoryFts;
    private queryKbFts;
    private searchVector;
}
