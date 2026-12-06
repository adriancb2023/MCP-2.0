/** Memory store for project context, business decisions, and structural decisions. */
import { compactRecord, computeHash, dumpJson, loadJsonList, newId, normalizeTags, utcNow, } from "./db.js";
import { createValidatedLink, getLinksForIds, LINK_RELATIONS } from "./links.js";
export { LINK_RELATIONS };
export const MEMORY_KINDS = [
    "context",
    "business_decision",
    "structural_decision",
    "convention",
];
export const MEMORY_KIND_ALIASES = {
    decision: "business_decision",
    architecture: "structural_decision",
    config: "context",
    rule: "convention",
    preference: "convention",
};
export const MEMORY_STATUSES = ["active", "superseded", "deprecated"];
export function formatMemoryRow(row, detailLevel = "compact") {
    const item = {
        id: row.id,
        source: "memory",
        project_id: row.project_id ?? null,
        kind: row.kind,
        title: row.title,
        summary: row.summary,
        status: row.status,
        tags: loadJsonList(row.tags_json),
    };
    if (detailLevel === "full") {
        item.details = row.details ?? null;
        item.source_files = loadJsonList(row.source_files_json);
        item.supersedes_id = row.supersedes_id ?? null;
        item.hit_count = row.hit_count;
        item.updated_at = row.updated_at;
        return item;
    }
    return compactRecord(item, { summary: 240 });
}
export class MemoryStore {
    db;
    constructor(db) {
        this.db = db;
    }
    upsert(input) {
        const status = input.status ?? "active";
        const resolvedKind = MEMORY_KIND_ALIASES[input.kind.trim().toLowerCase()] ?? input.kind.trim();
        if (!MEMORY_KINDS.includes(resolvedKind)) {
            throw new Error(`Unsupported memory kind: ${JSON.stringify(input.kind)}`);
        }
        if (!MEMORY_STATUSES.includes(status)) {
            throw new Error(`Unsupported memory status: ${JSON.stringify(status)}`);
        }
        if (!input.title.trim() || !input.summary.trim()) {
            throw new Error("Both 'title' and 'summary' must be non-empty.");
        }
        const projectId = input.projectId ?? null;
        const normTags = normalizeTags(input.tags);
        const normFiles = [...new Set((input.sourceFiles ?? []).map((f) => f.trim()).filter(Boolean))].sort();
        const dedupHash = computeHash(projectId ?? "__global__", resolvedKind, input.title);
        const now = utcNow();
        return this.db.transaction(() => {
            if (projectId) {
                this.db.ensureProject(projectId, {
                    rootPath: input.projectRoot ?? null,
                    stack: input.projectStack ?? null,
                });
            }
            const existing = this.db.conn
                .prepare("SELECT id, tags_json, source_files_json FROM memory_entries WHERE dedup_hash = ?")
                .get(dedupHash);
            let entryId;
            let action;
            if (existing) {
                entryId = existing.id;
                const mergedTags = normalizeTags([...loadJsonList(existing.tags_json), ...normTags]);
                const mergedFiles = [
                    ...new Set([...loadJsonList(existing.source_files_json), ...normFiles]),
                ].sort();
                this.db.conn
                    .prepare(`UPDATE memory_entries
             SET summary = ?,
                 details = COALESCE(?, details),
                 status = ?,
                 supersedes_id = COALESCE(?, supersedes_id),
                 tags_json = ?,
                 source_files_json = ?,
                 updated_at = ?
             WHERE id = ?`)
                    .run(input.summary.trim(), input.details ?? null, status, input.supersedesId ?? null, dumpJson(mergedTags), dumpJson(mergedFiles), now, entryId);
                action = "updated";
            }
            else {
                entryId = newId("mem");
                this.db.conn
                    .prepare(`INSERT INTO memory_entries (
               id, project_id, kind, title, summary, details, status,
               supersedes_id, tags_json, source_files_json, dedup_hash,
               hit_count, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
                    .run(entryId, projectId, resolvedKind, input.title.trim(), input.summary.trim(), input.details ?? null, status, input.supersedesId ?? null, dumpJson(normTags), dumpJson(normFiles), dedupHash, now, now);
                action = "created";
            }
            if (input.supersedesId) {
                this.markSuperseded(entryId, input.supersedesId, now);
            }
            return { id: entryId, action, project_id: projectId, kind: resolvedKind };
        });
    }
    supersede(input) {
        const oldRow = this.db.conn
            .prepare("SELECT id, project_id, kind FROM memory_entries WHERE id = ?")
            .get(input.oldId);
        if (!oldRow) {
            throw new Error(`Memory entry ${JSON.stringify(input.oldId)} not found.`);
        }
        const created = this.upsert({
            kind: input.kind ?? oldRow.kind,
            title: input.title,
            summary: input.summary,
            projectId: input.projectId !== undefined ? input.projectId : oldRow.project_id,
            details: input.details ?? null,
            status: "active",
            supersedesId: input.oldId,
            tags: input.tags ?? null,
            sourceFiles: input.sourceFiles ?? null,
        });
        return { new_id: created.id, superseded_id: input.oldId, action: created.action };
    }
    link(fromId, toId, relation) {
        return createValidatedLink(this.db, fromId, toId, relation);
    }
    get(entryId, detailLevel = "full") {
        const row = this.db.conn
            .prepare("SELECT * FROM memory_entries WHERE id = ?")
            .get(entryId);
        if (!row)
            return null;
        const formatted = formatMemoryRow(row, detailLevel);
        const links = getLinksForIds(this.db, [entryId]).get(entryId);
        if (links && links.length > 0)
            formatted.links = links;
        return formatted;
    }
    getIndex() {
        const projects = this.db.conn
            .prepare("SELECT id, name, root_path, stack_json, updated_at FROM projects ORDER BY updated_at DESC LIMIT 20")
            .all().map((r) => ({
            id: r.id,
            name: r.name,
            root_path: r.root_path,
            stack: loadJsonList(r.stack_json),
            updated_at: r.updated_at,
        }));
        const activeMemCounts = {};
        for (const r of this.db.conn
            .prepare("SELECT kind, COUNT(*) AS cnt FROM memory_entries WHERE status = 'active' GROUP BY kind")
            .all()) {
            activeMemCounts[r.kind] = Number(r.cnt);
        }
        const kbCounts = {};
        for (const r of this.db.conn
            .prepare("SELECT kind, COUNT(*) AS cnt FROM code_knowledge GROUP BY kind")
            .all()) {
            kbCounts[r.kind] = Number(r.cnt);
        }
        const recentDecisions = this.db.conn
            .prepare(`SELECT id, project_id, kind, title, summary
         FROM memory_entries
         WHERE status = 'active'
           AND kind IN ('business_decision', 'structural_decision')
         ORDER BY updated_at DESC
         LIMIT 8`)
            .all();
        const topCodeKnowledge = this.db.conn
            .prepare(`SELECT id, kind, language, title, times_reused
         FROM code_knowledge
         ORDER BY times_reused DESC, updated_at DESC
         LIMIT 5`)
            .all();
        const globalRulesCount = this.db.conn.prepare("SELECT COUNT(*) AS cnt FROM global_rules WHERE enabled = 1").get().cnt;
        const topGlobalRules = this.db.conn
            .prepare(`SELECT id, rule_key, category, title, enforcement
         FROM global_rules
         WHERE enabled = 1
         ORDER BY CASE enforcement WHEN 'required' THEN 1 WHEN 'guideline' THEN 2 ELSE 3 END,
                  priority ASC, updated_at DESC
         LIMIT 6`)
            .all();
        return {
            projects,
            active_memory_counts: activeMemCounts,
            code_knowledge_counts: kbCounts,
            global_rules_count: Number(globalRulesCount),
            recent_decisions: recentDecisions,
            top_code_knowledge: topCodeKnowledge,
            active_global_rules: topGlobalRules,
        };
    }
    getProjectSummary(projectId) {
        const proj = this.db.conn
            .prepare("SELECT * FROM projects WHERE id = ?")
            .get(projectId);
        const rows = this.db.conn
            .prepare(`SELECT * FROM memory_entries
         WHERE project_id = ? AND status = 'active'
         ORDER BY
           CASE kind
             WHEN 'business_decision' THEN 1
             WHEN 'structural_decision' THEN 2
             WHEN 'convention' THEN 3
             ELSE 4
           END,
           updated_at DESC
         LIMIT 25`)
            .all(projectId);
        const formatted = rows.map((r) => formatMemoryRow(r, "compact"));
        if (formatted.length > 0) {
            const linkMap = getLinksForIds(this.db, formatted.map((e) => String(e.id)));
            for (const entry of formatted) {
                const edges = linkMap.get(String(entry.id));
                if (edges && edges.length > 0) {
                    entry.links = edges;
                }
            }
        }
        return {
            project: {
                id: proj?.id ?? projectId,
                name: proj?.name ?? projectId,
                root_path: proj?.root_path ?? null,
                stack: proj ? loadJsonList(proj.stack_json) : [],
            },
            entries: formatted,
        };
    }
    markSuperseded(newIdVal, oldId, now) {
        if (newIdVal === oldId)
            return;
        this.db.conn
            .prepare("UPDATE memory_entries SET status = 'superseded', updated_at = ? WHERE id = ?")
            .run(now, oldId);
        this.db.conn
            .prepare(`INSERT OR IGNORE INTO knowledge_links (from_id, to_id, relation, created_at)
         VALUES (?, ?, 'supersedes', ?)`)
            .run(newIdVal, oldId, now);
    }
}
