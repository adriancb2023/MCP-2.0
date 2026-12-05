/** Memory store for project context, business decisions, and structural decisions. */
import { Database, type DbRow } from "./db.js";
import { LINK_RELATIONS, type LinkRelation } from "./links.js";
export { LINK_RELATIONS, type LinkRelation };
export declare const MEMORY_KINDS: readonly ["context", "business_decision", "structural_decision", "convention"];
export declare const MEMORY_KIND_ALIASES: Record<string, MemoryKind>;
export declare const MEMORY_STATUSES: readonly ["active", "superseded", "deprecated"];
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export interface UpsertMemoryInput {
    kind: string;
    title: string;
    summary: string;
    projectId?: string | null;
    details?: string | null;
    status?: string;
    supersedesId?: string | null;
    tags?: string[] | null;
    sourceFiles?: string[] | null;
    projectRoot?: string | null;
    projectStack?: string[] | null;
}
export interface SupersedeMemoryInput {
    oldId: string;
    title: string;
    summary: string;
    kind?: string | null;
    projectId?: string | null;
    details?: string | null;
    tags?: string[] | null;
    sourceFiles?: string[] | null;
}
export declare function formatMemoryRow(row: DbRow, detailLevel?: "compact" | "full"): Record<string, unknown>;
export declare class MemoryStore {
    private readonly db;
    constructor(db: Database);
    upsert(input: UpsertMemoryInput): {
        id: string;
        action: "created" | "updated";
        project_id: string | null;
        kind: string;
    };
    supersede(input: SupersedeMemoryInput): {
        new_id: string;
        superseded_id: string;
        action: "created" | "updated";
    };
    link(fromId: string, toId: string, relation: string): {
        from_id: string;
        to_id: string;
        relation: string;
        from?: unknown;
        to?: unknown;
    };
    get(entryId: string, detailLevel?: "compact" | "full"): Record<string, unknown> | null;
    getIndex(): Record<string, unknown>;
    getProjectSummary(projectId: string): {
        project: {
            id: string;
            name: string;
            root_path: string | null;
            stack: string[];
        };
        entries: Array<Record<string, unknown>>;
    };
    private markSuperseded;
}
