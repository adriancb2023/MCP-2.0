/** Memory store for project context, business decisions, and structural decisions. */

import {
  Database,
  type DbRow,
  compactRecord,
  computeHash,
  dumpJson,
  loadJsonList,
  newId,
  normalizeTags,
  utcNow,
} from "./db.js";
import { createValidatedLink, getLinksForIds, LINK_RELATIONS, type LinkRelation } from "./links.js";

export { LINK_RELATIONS, type LinkRelation };

export const MEMORY_KINDS = [
  "context",
  "business_decision",
  "structural_decision",
  "convention",
] as const;
export const MEMORY_KIND_ALIASES: Record<string, MemoryKind> = {
  decision: "business_decision",
  architecture: "structural_decision",
  config: "context",
  rule: "convention",
  preference: "convention",
};
export const MEMORY_STATUSES = ["active", "superseded", "deprecated"] as const;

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

export function formatMemoryRow(
  row: DbRow,
  detailLevel: "compact" | "full" = "compact"
): Record<string, unknown> {
  const item: Record<string, unknown> = {
    id: row.id,
    source: "memory",
    project_id: row.project_id ?? null,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    status: row.status,
    tags: loadJsonList(row.tags_json as string | null),
  };
  if (detailLevel === "full") {
    item.details = row.details ?? null;
    item.source_files = loadJsonList(row.source_files_json as string | null);
    item.supersedes_id = row.supersedes_id ?? null;
    item.hit_count = row.hit_count;
    item.updated_at = row.updated_at;
    return item;
  }
  return compactRecord(item, { summary: 240 });
}

export class MemoryStore {
  constructor(private readonly db: Database) {}

  upsert(input: UpsertMemoryInput): {
    id: string;
    action: "created" | "updated";
    project_id: string | null;
    kind: string;
  } {
    const status = input.status ?? "active";
    const resolvedKind =
      MEMORY_KIND_ALIASES[input.kind.trim().toLowerCase()] ?? input.kind.trim();
    if (!MEMORY_KINDS.includes(resolvedKind as MemoryKind)) {
      throw new Error(`Unsupported memory kind: ${JSON.stringify(input.kind)}`);
    }
    if (!MEMORY_STATUSES.includes(status as MemoryStatus)) {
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
        .get(dedupHash) as { id: string; tags_json: string; source_files_json: string } | undefined;

      let entryId: string;
      let action: "created" | "updated";

      if (existing) {
        entryId = existing.id;
        const mergedTags = normalizeTags([...loadJsonList(existing.tags_json), ...normTags]);
        const mergedFiles = [
          ...new Set([...loadJsonList(existing.source_files_json), ...normFiles]),
        ].sort();
        this.db.conn
          .prepare(
            `UPDATE memory_entries
             SET summary = ?,
                 details = COALESCE(?, details),
                 status = ?,
                 supersedes_id = COALESCE(?, supersedes_id),
                 tags_json = ?,
                 source_files_json = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            input.summary.trim(),
            input.details ?? null,
            status,
            input.supersedesId ?? null,
            dumpJson(mergedTags),
            dumpJson(mergedFiles),
            now,
            entryId
          );
        action = "updated";
      } else {
        entryId = newId("mem");
        this.db.conn
          .prepare(
            `INSERT INTO memory_entries (
               id, project_id, kind, title, summary, details, status,
               supersedes_id, tags_json, source_files_json, dedup_hash,
               hit_count, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .run(
            entryId,
            projectId,
            resolvedKind,
            input.title.trim(),
            input.summary.trim(),
            input.details ?? null,
            status,
            input.supersedesId ?? null,
            dumpJson(normTags),
            dumpJson(normFiles),
            dedupHash,
            now,
            now
          );
        action = "created";
      }

      if (input.supersedesId) {
        this.markSuperseded(entryId, input.supersedesId, now);
      }

      return { id: entryId, action, project_id: projectId, kind: resolvedKind };
    });
  }

  supersede(input: SupersedeMemoryInput): {
    new_id: string;
    superseded_id: string;
    action: "created" | "updated";
  } {
    const oldRow = this.db.conn
      .prepare("SELECT id, project_id, kind FROM memory_entries WHERE id = ?")
      .get(input.oldId) as { id: string; project_id: string | null; kind: string } | undefined;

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

  link(fromId: string, toId: string, relation: string): {
    from_id: string;
    to_id: string;
    relation: string;
    from?: unknown;
    to?: unknown;
  } {
    return createValidatedLink(this.db, fromId, toId, relation);
  }

  get(entryId: string, detailLevel: "compact" | "full" = "full"): Record<string, unknown> | null {
    const row = this.db.conn
      .prepare("SELECT * FROM memory_entries WHERE id = ?")
      .get(entryId) as DbRow | undefined;
    if (!row) return null;
    const formatted = formatMemoryRow(row, detailLevel);
    const links = getLinksForIds(this.db, [entryId]).get(entryId);
    if (links && links.length > 0) formatted.links = links;
    return formatted;
  }

  getIndex(): Record<string, unknown> {
    const projects = (
      this.db.conn
        .prepare("SELECT id, name, root_path, stack_json, updated_at FROM projects ORDER BY updated_at DESC LIMIT 20")
        .all() as Array<{ id: string; name: string; root_path: string | null; stack_json: string; updated_at: string }>
    ).map((r) => ({
      id: r.id,
      name: r.name,
      root_path: r.root_path,
      stack: loadJsonList(r.stack_json),
      updated_at: r.updated_at,
    }));

    const activeMemCounts: Record<string, number> = {};
    for (const r of this.db.conn
      .prepare(
        "SELECT kind, COUNT(*) AS cnt FROM memory_entries WHERE status = 'active' GROUP BY kind"
      )
      .all() as Array<{ kind: string; cnt: number }>) {
      activeMemCounts[r.kind] = Number(r.cnt);
    }

    const kbCounts: Record<string, number> = {};
    for (const r of this.db.conn
      .prepare("SELECT kind, COUNT(*) AS cnt FROM code_knowledge GROUP BY kind")
      .all() as Array<{ kind: string; cnt: number }>) {
      kbCounts[r.kind] = Number(r.cnt);
    }

    const recentDecisions = this.db.conn
      .prepare(
        `SELECT id, project_id, kind, title, summary
         FROM memory_entries
         WHERE status = 'active'
           AND kind IN ('business_decision', 'structural_decision')
         ORDER BY updated_at DESC
         LIMIT 8`
      )
      .all();

    const topCodeKnowledge = this.db.conn
      .prepare(
        `SELECT id, kind, language, title, times_reused
         FROM code_knowledge
         ORDER BY times_reused DESC, updated_at DESC
         LIMIT 5`
      )
      .all();

    const globalRulesCount = (
      this.db.conn.prepare("SELECT COUNT(*) AS cnt FROM global_rules WHERE enabled = 1").get() as {
        cnt: number;
      }
    ).cnt;

    const topGlobalRules = this.db.conn
      .prepare(
        `SELECT id, rule_key, category, title, enforcement
         FROM global_rules
         WHERE enabled = 1
         ORDER BY CASE enforcement WHEN 'required' THEN 1 WHEN 'guideline' THEN 2 ELSE 3 END,
                  priority ASC, updated_at DESC
         LIMIT 6`
      )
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

  getProjectSummary(projectId: string): {
    project: { id: string; name: string; root_path: string | null; stack: string[] };
    entries: Array<Record<string, unknown>>;
  } {
    const proj = this.db.conn
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(projectId) as
      | { id: string; name: string; root_path: string | null; stack_json: string }
      | undefined;

    const rows = this.db.conn
      .prepare(
        `SELECT * FROM memory_entries
         WHERE project_id = ? AND status = 'active'
         ORDER BY
           CASE kind
             WHEN 'business_decision' THEN 1
             WHEN 'structural_decision' THEN 2
             WHEN 'convention' THEN 3
             ELSE 4
           END,
           updated_at DESC
         LIMIT 25`
      )
      .all(projectId) as DbRow[];

    const formatted = rows.map((r) => formatMemoryRow(r, "compact"));
    if (formatted.length > 0) {
      const linkMap = getLinksForIds(
        this.db,
        formatted.map((e) => String(e.id))
      );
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

  private markSuperseded(newIdVal: string, oldId: string, now: string): void {
    if (newIdVal === oldId) return;
    this.db.conn
      .prepare("UPDATE memory_entries SET status = 'superseded', updated_at = ? WHERE id = ?")
      .run(now, oldId);
    this.db.conn
      .prepare(
        `INSERT OR IGNORE INTO knowledge_links (from_id, to_id, relation, created_at)
         VALUES (?, ?, 'supersedes', ?)`
      )
      .run(newIdVal, oldId, now);
  }
}
