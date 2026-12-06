/**
 * Team Design System RAG store: structured foundations, tokens, components, and guidelines
 * searchable via FTS5 + lazy/instant vector embeddings, with portable YAML/JSON/Markdown import & export.
 */
import { Database, type DbRow } from "./db.js";
export declare const DESIGN_SYSTEM_CATEGORIES: readonly ["foundation", "color", "typography", "spacing", "component", "pattern", "accessibility", "guideline", "content", "iconography", "other"];
export type DesignSystemCategory = (typeof DESIGN_SYSTEM_CATEGORIES)[number];
export declare const DESIGN_SYSTEM_CATEGORY_ALIASES: Record<string, DesignSystemCategory>;
export interface DesignSystemConfigInput {
    slug?: string | null;
    name?: string | null;
    version?: string | null;
    ownerTeam?: string | null;
    description?: string | null;
    principles?: string[] | null;
    status?: "active" | "archived";
}
export interface UpsertDesignEntryInput {
    systemSlug?: string | null;
    systemName?: string | null;
    systemVersion?: string | null;
    ownerTeam?: string | null;
    category?: string | null;
    title: string;
    summary?: string | null;
    content?: string | null;
    tokens?: Record<string, unknown> | null;
    dos?: string[] | null;
    donts?: string[] | null;
    tags?: string[] | null;
    sourceRef?: string | null;
    status?: "active" | "deprecated";
}
export declare function normalizeDesignCategory(raw?: string | null): DesignSystemCategory;
export declare function guessDesignCategory(text: string): DesignSystemCategory;
export declare function flattenTokenLeaves(node: unknown, prefix?: string, out?: Record<string, unknown>): Record<string, unknown>;
export declare function canonicalDesignSystemText(row: DbRow): string;
export declare function formatDesignEntryRow(row: DbRow, detailLevel?: "compact" | "full"): Record<string, unknown>;
export declare class DesignSystemStore {
    private readonly db;
    private readonly quickEmbedder;
    constructor(db: Database);
    runInTransaction<T>(fn: () => T): T;
    configureSystem(input?: DesignSystemConfigInput): {
        id: string;
        slug: string;
        name: string;
        version: string;
        action: "created" | "updated";
    };
    private resolveTargetSystem;
    private indexQuickVector;
    upsertEntry(input: UpsertDesignEntryInput): {
        id: string;
        system_slug: string;
        category: DesignSystemCategory;
        action: "created" | "updated";
    };
    getCatalogSummary(systemSlug?: string | null): Record<string, unknown>;
    listEntries(opts?: {
        systemSlug?: string | null;
        category?: string | null;
        status?: string;
        detailLevel?: "compact" | "full";
        includeLinks?: boolean;
        limit?: number;
    }): Array<Record<string, unknown>>;
    deleteTarget(opts: {
        id?: string | null;
        systemSlug?: string | null;
    }): {
        deleted: number;
        target: string;
    };
    checkCompliance(opts?: {
        systemSlug?: string | null;
        component?: string | null;
        content?: string | null;
        hexColors?: string[] | null;
        tokensUsed?: string[] | null;
        classes?: string[] | null;
    }): {
        ok: boolean;
        system_slug: string | null;
        matched_tokens: Array<{
            input: string;
            token: string;
            value: string;
            entry_id: string;
        }>;
        violations: Array<{
            type: string;
            value: string;
            message: string;
        }>;
        warnings: Array<{
            type: string;
            value: string;
            entry_id?: string;
            message: string;
        }>;
    };
    exportBundle(opts?: {
        systemSlug?: string | null;
        fmt?: "yaml" | "md";
    }): {
        content: string;
        fmt: "yaml" | "md";
        system_slug: string;
        system_name: string;
        version: string;
        entries_count: number;
    };
    importContent(rawText: string, opts?: {
        sourceName?: string;
        systemSlug?: string | null;
        name?: string | null;
        version?: string | null;
        ownerTeam?: string | null;
    }): {
        format_detected: "design_system_pack" | "design_tokens_json" | "markdown_guide";
        system_slug: string;
        system_name: string;
        version: string;
        created: number;
        updated: number;
        entry_ids: string[];
    };
}
