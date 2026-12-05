/** Project-independent general rules store (`global_rules` + `global_rules_fts`). */
import { Database, type DbRow } from "./db.js";
export declare const GLOBAL_RULE_CATEGORIES: readonly ["general", "coding", "docs", "workflow", "security", "harness"];
export declare const GLOBAL_RULE_ENFORCEMENTS: readonly ["required", "guideline", "prefer"];
export type GlobalRuleCategory = (typeof GLOBAL_RULE_CATEGORIES)[number];
export type GlobalRuleEnforcement = (typeof GLOBAL_RULE_ENFORCEMENTS)[number];
export interface UpsertGlobalRuleInput {
    ruleKey?: string | null;
    category?: string;
    title: string;
    instruction: string;
    appliesToHarnesses?: string[] | null;
    appliesToExtensions?: string[] | null;
    enforcement?: string;
    priority?: number;
    enabled?: boolean;
    tags?: string[] | null;
}
export declare function formatGlobalRuleRow(row: DbRow, detailLevel?: "compact" | "full"): Record<string, unknown>;
export declare class GlobalRulesStore {
    private readonly db;
    constructor(db: Database);
    upsert(input: UpsertGlobalRuleInput): {
        id: string;
        rule_key: string | null;
        action: "created" | "updated";
        category: GlobalRuleCategory;
        enforcement: GlobalRuleEnforcement;
    };
    private findByIdOrKey;
    get(idOrKey: string, detailLevel?: "compact" | "full"): Record<string, unknown> | null;
    toggle(idOrKey: string, enabled: boolean): {
        id: string;
        rule_key: string | null;
        enabled: boolean;
    };
    remove(idOrKey: string): {
        id: string;
        rule_key: string | null;
        deleted: boolean;
    };
    list(opts?: {
        query?: string;
        categories?: string[] | null;
        harness?: string | null;
        extension?: string | null;
        tags?: string[] | null;
        enabledOnly?: boolean;
        detailLevel?: "compact" | "full";
        includeLinks?: boolean;
        limit?: number;
    }): Array<Record<string, unknown>>;
}
