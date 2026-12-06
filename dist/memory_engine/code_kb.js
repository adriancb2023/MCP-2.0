/** Cross-project code knowledge base for errors, tests, lint rules, and antipatterns. */
import { compactRecord, computeHash, dumpJson, loadJsonList, newId, normalizeTags, utcNow, } from "./db.js";
import { getLinksForIds } from "./links.js";
export const KB_KINDS = [
    "error_fix",
    "test_pattern",
    "lint_rule",
    "antipattern",
    "snippet_recipe",
];
export const KB_KIND_ALIASES = {
    bugfix: "error_fix",
    bug: "error_fix",
    error: "error_fix",
    pattern: "snippet_recipe",
    recipe: "snippet_recipe",
    test: "test_pattern",
    lint: "lint_rule",
    "anti-pattern": "antipattern",
};
export const KB_SCOPES = ["global", "project"];
export const KB_SEVERITIES = ["low", "medium", "high", "critical"];
export function isKbRowStale(row, maxAgeDays) {
    const updatedMs = Date.parse(String(row.updated_at ?? row.created_at ?? ""));
    const ageDays = Number.isFinite(updatedMs)
        ? Math.max(0, (Date.now() - updatedMs) / 86_400_000)
        : 0;
    const ttl = typeof row.ttl_days === "number" && Number.isFinite(row.ttl_days)
        ? row.ttl_days
        : null;
    const expiredTtl = ttl !== null && ageDays > ttl;
    const expiredMaxAge = typeof maxAgeDays === "number" && Number.isFinite(maxAgeDays) && ageDays > maxAgeDays;
    return { stale: expiredTtl || expiredMaxAge, ageDays };
}
export function formatKbRow(row, detailLevel = "compact") {
    const item = {
        id: row.id,
        source: "code_knowledge",
        kind: row.kind,
        scope: row.scope,
        language: row.language ?? null,
        framework: row.framework ?? null,
        severity: row.severity,
        title: row.title,
        root_cause: row.root_cause ?? null,
        solution: row.solution,
        verified_with: row.verified_with ?? null,
        source_ref: row.source_ref ?? null,
        ttl_days: row.ttl_days ?? null,
        tags: loadJsonList(row.tags_json),
        times_reused: row.times_reused,
    };
    if (detailLevel === "full") {
        item.origin_project_id = row.origin_project_id ?? null;
        item.symptom = row.symptom ?? null;
        item.bad_example = row.bad_example ?? null;
        item.good_example = row.good_example ?? null;
        item.last_reused_at = row.last_reused_at ?? null;
        item.updated_at = row.updated_at;
        return item;
    }
    return compactRecord(item, { solution: 260, root_cause: 180 });
}
export class CodeKnowledgeBase {
    db;
    constructor(db) {
        this.db = db;
    }
    record(input) {
        const scope = input.scope ?? "global";
        const severity = input.severity ?? "medium";
        const resolvedKind = KB_KIND_ALIASES[input.kind.trim().toLowerCase()] ?? input.kind.trim();
        if (!KB_KINDS.includes(resolvedKind)) {
            throw new Error(`Unsupported code knowledge kind: ${JSON.stringify(input.kind)}`);
        }
        if (!KB_SCOPES.includes(scope)) {
            throw new Error(`Unsupported scope: ${JSON.stringify(scope)}`);
        }
        if (!KB_SEVERITIES.includes(severity)) {
            throw new Error(`Unsupported severity: ${JSON.stringify(severity)}`);
        }
        if (!input.title.trim() || !input.solution.trim()) {
            throw new Error("Both 'title' and 'solution' must be non-empty.");
        }
        const normLang = input.language ? input.language.trim().toLowerCase() : null;
        const normFw = input.framework ? input.framework.trim().toLowerCase() : null;
        const normTags = normalizeTags(input.tags);
        const originPid = input.originProjectId ?? null;
        const dedupHash = computeHash(scope, scope === "project" ? (originPid ?? "__project__") : "__global__", resolvedKind, normLang, normFw, input.title, input.symptom ?? null);
        const now = utcNow();
        const ttlDays = typeof input.ttlDays === "number" && Number.isFinite(input.ttlDays) && input.ttlDays > 0
            ? Math.round(input.ttlDays)
            : null;
        const sourceRef = input.sourceRef?.trim() || null;
        return this.db.transaction(() => {
            if (originPid) {
                const stack = [normLang, normFw].filter((x) => Boolean(x));
                this.db.ensureProject(originPid, { stack });
            }
            const existing = this.db.conn
                .prepare("SELECT id, tags_json FROM code_knowledge WHERE dedup_hash = ?")
                .get(dedupHash);
            if (existing) {
                const mergedTags = normalizeTags([...loadJsonList(existing.tags_json), ...normTags]);
                this.db.conn
                    .prepare(`UPDATE code_knowledge
             SET severity = ?,
                 symptom = COALESCE(?, symptom),
                 root_cause = COALESCE(?, root_cause),
                 solution = ?,
                 bad_example = COALESCE(?, bad_example),
                 good_example = COALESCE(?, good_example),
                 verified_with = COALESCE(?, verified_with),
                 source_ref = COALESCE(?, source_ref),
                 ttl_days = COALESCE(?, ttl_days),
                 tags_json = ?,
                 times_reused = times_reused + 1,
                 last_reused_at = ?,
                 updated_at = ?
             WHERE id = ?`)
                    .run(severity, input.symptom ?? null, input.rootCause ?? null, input.solution.trim(), input.badExample ?? null, input.goodExample ?? null, input.verifiedWith ?? null, sourceRef, ttlDays, dumpJson(mergedTags), now, now, existing.id);
                return { id: existing.id, action: "updated", kind: resolvedKind, scope };
            }
            const entryId = newId("ck");
            this.db.conn
                .prepare(`INSERT INTO code_knowledge (
             id, origin_project_id, scope, kind, language, framework, severity,
             title, symptom, root_cause, solution, bad_example, good_example,
             verified_with, source_ref, ttl_days, tags_json, dedup_hash, times_reused, last_reused_at,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`)
                .run(entryId, originPid, scope, resolvedKind, normLang, normFw, severity, input.title.trim(), input.symptom ?? null, input.rootCause ?? null, input.solution.trim(), input.badExample ?? null, input.goodExample ?? null, input.verifiedWith ?? null, sourceRef, ttlDays, dumpJson(normTags), dedupHash, now, now);
            return { id: entryId, action: "created", kind: resolvedKind, scope };
        });
    }
    bump(entryId) {
        const now = utcNow();
        const res = this.db.conn
            .prepare(`UPDATE code_knowledge
         SET times_reused = times_reused + 1,
             last_reused_at = ?,
             updated_at = ?
         WHERE id = ?`)
            .run(now, now, entryId);
        if (res.changes === 0) {
            throw new Error(`Code knowledge entry ${JSON.stringify(entryId)} not found.`);
        }
        const row = this.db.conn
            .prepare("SELECT times_reused FROM code_knowledge WHERE id = ?")
            .get(entryId);
        return { id: entryId, times_reused: Number(row.times_reused) };
    }
    get(entryId, detailLevel = "full") {
        const row = this.db.conn
            .prepare("SELECT * FROM code_knowledge WHERE id = ?")
            .get(entryId);
        if (!row)
            return null;
        const formatted = formatKbRow(row, detailLevel);
        const links = getLinksForIds(this.db, [entryId]).get(entryId);
        if (links && links.length > 0)
            formatted.links = links;
        return formatted;
    }
}
