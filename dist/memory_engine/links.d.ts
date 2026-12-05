/** Knowledge graph helpers: node resolution, link validation, and batch link fetching. */
import { Database } from "./db.js";
export declare const LINK_RELATIONS: readonly ["caused_by", "solved_by", "supersedes", "relates_to", "enforced_by"];
export type LinkRelation = (typeof LINK_RELATIONS)[number];
export interface NodeSummary {
    id: string;
    table: "memory_entries" | "code_knowledge" | "global_rules" | "design_system_entries";
    kind: string;
    title: string;
    project_id: string | null;
}
export interface KnowledgeLinkEdge {
    direction: "outgoing" | "incoming";
    relation: string;
    target_id: string;
    target_table?: string;
    target_kind?: string;
    target_title?: string;
}
/** Resolve basic metadata for IDs across memory_entries, code_knowledge, and global_rules. */
export declare function resolveNodesBatch(db: Database, ids: string[]): Map<string, NodeSummary>;
/** Create a typed link after validating relation and verifying both endpoints exist. */
export declare function createValidatedLink(db: Database, fromId: string, toId: string, relation: string): {
    from_id: string;
    to_id: string;
    relation: string;
    from?: NodeSummary;
    to?: NodeSummary;
};
/** Fetch outgoing and incoming knowledge links for a set of entry IDs in two batch queries. */
export declare function getLinksForIds(db: Database, entryIds: string[]): Map<string, KnowledgeLinkEdge[]>;
