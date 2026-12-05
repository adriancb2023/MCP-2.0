/** Knowledge graph helpers: node resolution, link validation, and batch link fetching. */

import { Database, utcNow } from "./db.js";

export const LINK_RELATIONS = [
  "caused_by",
  "solved_by",
  "supersedes",
  "relates_to",
  "enforced_by",
] as const;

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

function buildPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

/** Resolve basic metadata for IDs across memory_entries, code_knowledge, and global_rules. */
export function resolveNodesBatch(
  db: Database,
  ids: string[]
): Map<string, NodeSummary> {
  const map = new Map<string, NodeSummary>();
  const unique = [...new Set(ids.filter((x) => x.trim().length > 0))];
  if (unique.length === 0) return map;

  const ph = buildPlaceholders(unique.length);

  for (const row of db.conn
    .prepare(`SELECT id, kind, title, project_id FROM memory_entries WHERE id IN (${ph})`)
    .all(...unique) as Array<{ id: string; kind: string; title: string; project_id: string | null }>) {
    map.set(row.id, {
      id: row.id,
      table: "memory_entries",
      kind: row.kind,
      title: row.title,
      project_id: row.project_id,
    });
  }

  for (const row of db.conn
    .prepare(`SELECT id, kind, title, origin_project_id FROM code_knowledge WHERE id IN (${ph})`)
    .all(...unique) as Array<{
    id: string;
    kind: string;
    title: string;
    origin_project_id: string | null;
  }>) {
    map.set(row.id, {
      id: row.id,
      table: "code_knowledge",
      kind: row.kind,
      title: row.title,
      project_id: row.origin_project_id,
    });
  }

  for (const row of db.conn
    .prepare(`SELECT id, category, title FROM global_rules WHERE id IN (${ph})`)
    .all(...unique) as Array<{ id: string; category: string; title: string }>) {
    map.set(row.id, {
      id: row.id,
      table: "global_rules",
      kind: row.category,
      title: row.title,
      project_id: null,
    });
  }

  for (const row of db.conn
    .prepare(`SELECT id, category, title FROM design_system_entries WHERE id IN (${ph})`)
    .all(...unique) as Array<{ id: string; category: string; title: string }>) {
    map.set(row.id, {
      id: row.id,
      table: "design_system_entries",
      kind: row.category,
      title: row.title,
      project_id: null,
    });
  }

  return map;
}

/** Create a typed link after validating relation and verifying both endpoints exist. */
export function createValidatedLink(
  db: Database,
  fromId: string,
  toId: string,
  relation: string
): {
  from_id: string;
  to_id: string;
  relation: string;
  from?: NodeSummary;
  to?: NodeSummary;
} {
  if (!LINK_RELATIONS.includes(relation as LinkRelation)) {
    throw new Error(
      `Unsupported relation ${JSON.stringify(relation)}. Valid: ${LINK_RELATIONS.join(", ")}.`
    );
  }
  const cleanFrom = fromId.trim();
  const cleanTo = toId.trim();
  if (!cleanFrom || !cleanTo) {
    throw new Error("Both `from_id` and `to_id` are required.");
  }
  if (cleanFrom === cleanTo) {
    throw new Error("Cannot link a knowledge entry to itself.");
  }

  const nodes = resolveNodesBatch(db, [cleanFrom, cleanTo]);
  const fromNode = nodes.get(cleanFrom);
  if (!fromNode) {
    throw new Error(
      `Source node ${JSON.stringify(cleanFrom)} not found in memory_entries, code_knowledge, global_rules, or design_system_entries.`
    );
  }
  const toNode = nodes.get(cleanTo);
  if (!toNode) {
    throw new Error(
      `Target node ${JSON.stringify(cleanTo)} not found in memory_entries, code_knowledge, global_rules, or design_system_entries.`
    );
  }

  db.conn
    .prepare(
      `INSERT OR IGNORE INTO knowledge_links (from_id, to_id, relation, created_at)
       VALUES (?, ?, ?, ?)`
    )
    .run(cleanFrom, cleanTo, relation, utcNow());

  return {
    from_id: cleanFrom,
    to_id: cleanTo,
    relation,
    from: fromNode,
    to: toNode,
  };
}

/** Fetch outgoing and incoming knowledge links for a set of entry IDs in two batch queries. */
export function getLinksForIds(
  db: Database,
  entryIds: string[]
): Map<string, KnowledgeLinkEdge[]> {
  const result = new Map<string, KnowledgeLinkEdge[]>();
  const unique = [...new Set(entryIds.filter((x) => x.trim().length > 0))];
  if (unique.length === 0) return result;

  const ph = buildPlaceholders(unique.length);
  const rawRows = db.conn
    .prepare(
      `SELECT from_id, to_id, relation
       FROM knowledge_links
       WHERE from_id IN (${ph}) OR to_id IN (${ph})
       ORDER BY created_at DESC`
    )
    .all(...unique, ...unique) as Array<{ from_id: string; to_id: string; relation: string }>;

  if (rawRows.length === 0) return result;

  const targetIds: string[] = [];
  const requestedSet = new Set(unique);
  for (const row of rawRows) {
    if (requestedSet.has(row.from_id)) targetIds.push(row.to_id);
    if (requestedSet.has(row.to_id)) targetIds.push(row.from_id);
  }

  const targetMeta = resolveNodesBatch(db, targetIds);
  const pushEdge = (ownerId: string, edge: KnowledgeLinkEdge): void => {
    const arr = result.get(ownerId) ?? [];
    arr.push(edge);
    result.set(ownerId, arr);
  };

  for (const row of rawRows) {
    if (requestedSet.has(row.from_id)) {
      const meta = targetMeta.get(row.to_id);
      pushEdge(row.from_id, {
        direction: "outgoing",
        relation: row.relation,
        target_id: row.to_id,
        ...(meta
          ? {
              target_table: meta.table,
              target_kind: meta.kind,
              target_title: meta.title,
            }
          : {}),
      });
    }
    if (requestedSet.has(row.to_id)) {
      const meta = targetMeta.get(row.from_id);
      pushEdge(row.to_id, {
        direction: "incoming",
        relation: row.relation,
        target_id: row.from_id,
        ...(meta
          ? {
              target_table: meta.table,
              target_kind: meta.kind,
              target_title: meta.title,
            }
          : {}),
      });
    }
  }

  return result;
}
