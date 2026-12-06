/** Cross-project code knowledge base for errors, tests, lint rules, and antipatterns. */
import { Database, type DbRow } from "./db.js";
export declare const KB_KINDS: readonly ["error_fix", "test_pattern", "lint_rule", "antipattern", "snippet_recipe"];
export declare const KB_KIND_ALIASES: Record<string, KbKind>;
export declare const KB_SCOPES: readonly ["global", "project"];
export declare const KB_SEVERITIES: readonly ["low", "medium", "high", "critical"];
export type KbKind = (typeof KB_KINDS)[number];
export type KbScope = (typeof KB_SCOPES)[number];
export type KbSeverity = (typeof KB_SEVERITIES)[number];
export interface RecordKnowledgeInput {
    kind: string;
    title: string;
    solution: string;
    scope?: string;
    originProjectId?: string | null;
    language?: string | null;
    framework?: string | null;
    severity?: string;
    symptom?: string | null;
    rootCause?: string | null;
    badExample?: string | null;
    goodExample?: string | null;
    verifiedWith?: string | null;
    sourceRef?: string | null;
    ttlDays?: number | null;
    tags?: string[] | null;
}
export declare function isKbRowStale(row: DbRow, maxAgeDays?: number | null): {
    stale: boolean;
    ageDays: number;
};
export declare function formatKbRow(row: DbRow, detailLevel?: "compact" | "full"): Record<string, unknown>;
export declare class CodeKnowledgeBase {
    private readonly db;
    constructor(db: Database);
    record(input: RecordKnowledgeInput): {
        id: string;
        action: "created" | "updated";
        kind: string;
        scope: string;
    };
    bump(entryId: string): {
        id: string;
        times_reused: number;
    };
    get(entryId: string, detailLevel?: "compact" | "full"): Record<string, unknown> | null;
}
