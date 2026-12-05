/** Self-describing SQLite schema, graph relations, taxonomy, and per-harness presets. */
import { HARNESS_FILE_PRESETS } from "../file_policy.js";
import { KB_KIND_ALIASES, KB_KINDS, KB_SCOPES, KB_SEVERITIES } from "./code_kb.js";
import { SCHEMA_VERSION } from "./db.js";
import { GLOBAL_RULE_CATEGORIES, GLOBAL_RULE_ENFORCEMENTS } from "./global_rules.js";
import { LINK_RELATIONS } from "./links.js";
import { MEMORY_KIND_ALIASES, MEMORY_KINDS, MEMORY_STATUSES } from "./memory_store.js";
function countTableRows(db, sql) {
    const row = db.conn.prepare(sql).get();
    return Number(row?.cnt ?? 0);
}
export function describeKnowledgeSchema(db) {
    const counts = {
        projects: countTableRows(db, "SELECT COUNT(*) AS cnt FROM projects"),
        workspace_prefs: countTableRows(db, "SELECT COUNT(*) AS cnt FROM workspace_prefs"),
        global_rules: countTableRows(db, "SELECT COUNT(*) AS cnt FROM global_rules"),
        memory_entries: countTableRows(db, "SELECT COUNT(*) AS cnt FROM memory_entries"),
        code_knowledge: countTableRows(db, "SELECT COUNT(*) AS cnt FROM code_knowledge"),
        knowledge_links: countTableRows(db, "SELECT COUNT(*) AS cnt FROM knowledge_links"),
        embeddings: countTableRows(db, "SELECT COUNT(*) AS cnt FROM embeddings"),
    };
    return {
        schema_version: SCHEMA_VERSION,
        row_counts: counts,
        tables: [
            {
                name: "projects",
                scope: "per_project",
                purpose: "Registered project roots, display names, and detected technology stack.",
                columns: ["id", "name", "root_path", "stack_json", "created_at", "updated_at"],
            },
            {
                name: "workspace_prefs",
                scope: "per_project",
                purpose: "Per-project harness profile, docs_dir, allowed/blocked file formats and paths, auto_capture.",
                columns: [
                    "project_id",
                    "workspace_root",
                    "harness_profile",
                    "docs_dir",
                    "managed_extensions_json",
                    "blocked_extensions_json",
                    "allowed_paths_json",
                    "blocked_paths_json",
                    "preferred_format",
                    "auto_capture",
                    "configured",
                ],
            },
            {
                name: "global_rules",
                scope: "project_independent",
                purpose: "Project-independent user/team rules enforced across all repositories and harnesses.",
                columns: [
                    "id",
                    "rule_key",
                    "category",
                    "title",
                    "instruction",
                    "applies_to_harnesses_json",
                    "applies_to_extensions_json",
                    "enforcement",
                    "priority",
                    "enabled",
                    "tags_json",
                ],
                fts_table: "global_rules_fts",
            },
            {
                name: "memory_entries",
                scope: "project_or_global",
                purpose: "Project context, business decisions, architectural choices, and repo conventions.",
                columns: [
                    "id",
                    "project_id",
                    "kind",
                    "title",
                    "summary",
                    "details",
                    "status",
                    "supersedes_id",
                    "tags_json",
                    "source_files_json",
                    "hit_count",
                ],
                fts_table: "memory_fts",
            },
            {
                name: "code_knowledge",
                scope: "cross_project_or_project",
                purpose: "Reusable verified bugfixes, lint rules, test patterns, antipatterns, and code recipes.",
                columns: [
                    "id",
                    "origin_project_id",
                    "scope",
                    "kind",
                    "language",
                    "framework",
                    "severity",
                    "title",
                    "symptom",
                    "root_cause",
                    "solution",
                    "bad_example",
                    "good_example",
                    "verified_with",
                    "tags_json",
                    "times_reused",
                ],
                fts_table: "code_knowledge_fts",
            },
            {
                name: "knowledge_links",
                scope: "graph",
                purpose: "Directed semantic graph edges linking memory_entries, code_knowledge, and global_rules.",
                columns: ["from_id", "to_id", "relation", "created_at"],
            },
            {
                name: "embeddings",
                scope: "vector_index",
                purpose: "Cached non-LLM vectors for lazy/hybrid RRF retrieval.",
                columns: ["entry_id", "source_table", "model_name", "dims", "vector_blob"],
            },
        ],
        sql_relations: [
            { from: "memory_entries.project_id", to: "projects.id", on_delete: "CASCADE" },
            { from: "workspace_prefs.project_id", to: "projects.id", on_delete: "CASCADE" },
            { from: "code_knowledge.origin_project_id", to: "projects.id", on_delete: "SET NULL" },
            { from: "memory_entries.supersedes_id", to: "memory_entries.id", on_delete: "SET NULL" },
        ],
        graph_relations: {
            table: "knowledge_links",
            supported_nodes: ["memory_entries (mem_*)", "code_knowledge (ck_*)", "global_rules (gr_*)"],
            relations: {
                caused_by: "Entry A was caused by B (e.g. bug caused by architecture decision)",
                solved_by: "Decision or issue A was resolved by B (e.g. verified error_fix)",
                supersedes: "New entry A replaces older decision B",
                relates_to: "General associative link across memory, code_knowledge, or global_rules",
                enforced_by: "Decision or convention A is enforced by B (e.g. lint_rule or global_rule)",
            },
            enum: LINK_RELATIONS,
        },
        taxonomy: {
            memory_kinds: MEMORY_KINDS,
            memory_kind_aliases: MEMORY_KIND_ALIASES,
            memory_statuses: MEMORY_STATUSES,
            code_knowledge_kinds: KB_KINDS,
            code_knowledge_kind_aliases: KB_KIND_ALIASES,
            code_knowledge_scopes: KB_SCOPES,
            code_knowledge_severities: KB_SEVERITIES,
            global_rule_categories: GLOBAL_RULE_CATEGORIES,
            global_rule_enforcements: GLOBAL_RULE_ENFORCEMENTS,
        },
        harness_presets: Object.values(HARNESS_FILE_PRESETS).map((p) => ({
            profile: p.profile,
            managed_extensions: p.managed_extensions,
            recommended_templates: p.recommended_templates,
            preferred_format: p.preferred_format,
            format_notes: p.format_notes,
        })),
    };
}
