/** FTS5 BM25 + optional lazy semantic search with Reciprocal Rank Fusion (RRF). */

import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { formatKbRow, isKbRowStale } from "./code_kb.js";
import { Database, type DbRow, loadJsonList } from "./db.js";
import { formatDesignEntryRow, normalizeDesignCategory } from "./design_system.js";
import { getLinksForIds } from "./links.js";
import { formatMemoryRow } from "./memory_store.js";

const TOKEN_RE = /[0-9A-Za-z\u00C0-\u024F_]+/g;
const CAMEL_RE = /([a-z0-9])([A-Z])/g;

export type VectorSearchFn = (
  conn: DatabaseSync,
  target: string,
  query: string,
  limit: number
) => Array<[string, number]>;

export interface SearchQueryInput {
  target?: string;
  query?: string;
  projectId?: string | null;
  kinds?: string[] | null;
  language?: string | null;
  framework?: string | null;
  tags?: string[] | null;
  scope?: string;
  status?: string;
  mode?: string;
  detailLevel?: "compact" | "full";
  includeLinks?: boolean;
  limit?: number;
  maxAgeDays?: number | null;
  includeStale?: boolean;
}

export function extractSearchTokens(query: string): string[] {
  const rawTokens = (query || "").match(TOKEN_RE) ?? [];
  const expanded: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawTokens) {
    const parts = [raw];
    const camelSplit = raw.replace(CAMEL_RE, "$1 $2").split(" ");
    if (camelSplit.length > 1) parts.push(...camelSplit);
    for (const sub of raw.split("_")) {
      if (sub && sub !== raw) parts.push(sub);
    }
    for (const part of parts) {
      const norm = part.toLowerCase();
      if (norm.length < 2 || seen.has(norm)) continue;
      seen.add(norm);
      expanded.push(norm);
    }
  }
  return expanded.slice(0, 16);
}

export function buildFtsMatchExpression(query: string): string {
  const tokens = extractSearchTokens(query);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

function collectRows(
  rows: DbRow[],
  opts: {
    tags?: string[] | null;
    limit: number;
    formatter: (row: DbRow) => Record<string, unknown>;
    scorer: (row: DbRow) => number;
  }
): Array<Record<string, unknown>> {
  const requiredTags = new Set((opts.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
  const items: Array<Record<string, unknown>> = [];

  for (const row of rows) {
    const rowTags = new Set(loadJsonList(row.tags_json as string | null));
    if (requiredTags.size > 0) {
      let hasAll = true;
      for (const req of requiredTags) {
        if (!rowTags.has(req)) {
          hasAll = false;
          break;
        }
      }
      if (!hasAll) continue;
    }
    const formatted = opts.formatter(row);
    formatted.score = Number(opts.scorer(row).toFixed(4));
    items.push(formatted);
    if (items.length >= opts.limit) break;
  }
  return items;
}

function rrfMerge(
  ftsHits: Array<Record<string, unknown>>,
  vecHits: Array<Record<string, unknown>>,
  limit: number,
  k = 60
): Array<Record<string, unknown>> {
  const scores = new Map<string, number>();
  const items = new Map<string, Record<string, unknown>>();

  ftsHits.forEach((item, idx) => {
    const id = String(item.id);
    scores.set(id, (scores.get(id) ?? 0) + 1 / (k + idx + 1));
    items.set(id, item);
  });

  vecHits.forEach((item, idx) => {
    const id = String(item.id);
    scores.set(id, (scores.get(id) ?? 0) + 1 / (k + idx + 1));
    if (!items.has(id)) items.set(id, item);
  });

  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id, score]) => ({
      ...items.get(id)!,
      score: Number(score.toFixed(6)),
    }));
}

export class HybridSearchEngine {
  private readonly vectorSearchFn: VectorSearchFn | null;
  private readonly maxLimit: number;

  constructor(
    private readonly db: Database,
    opts: { vectorSearchFn?: VectorSearchFn | null; maxLimit?: number } = {}
  ) {
    this.vectorSearchFn = opts.vectorSearchFn ?? null;
    this.maxLimit = opts.maxLimit ?? 15;
  }

  search(input: SearchQueryInput): {
    hits: Array<Record<string, unknown>>;
    total: number;
    search_mode_used: string;
  } {
    const target = input.target ?? "all";
    const query = input.query ?? "";
    const scope = input.scope ?? "all";
    const status = input.status ?? "active";
    const detailLevel = input.detailLevel ?? "compact";
    const cappedLimit = Math.max(1, Math.min(input.limit ?? 5, this.maxLimit));
    const searchMode = ["auto", "fts", "hybrid", "semantic"].includes(input.mode ?? "auto")
      ? (input.mode ?? "auto")
      : "auto";
    const matchExpr = buildFtsMatchExpression(query);

    let hits: Array<Record<string, unknown>> = [];
    let modeUsed = "fts";

    if (searchMode === "auto" || searchMode === "fts" || searchMode === "hybrid") {
      hits = this.searchFts({
        target,
        matchExpr,
        projectId: input.projectId ?? null,
        kinds: input.kinds ?? null,
        language: input.language ?? null,
        framework: input.framework ?? null,
        tags: input.tags ?? null,
        scope,
        status,
        detailLevel,
        limit: searchMode === "hybrid" ? cappedLimit * 3 : cappedLimit,
        maxAgeDays: input.maxAgeDays ?? null,
        includeStale: input.includeStale,
      });
    }

    const shouldTryVector =
      this.vectorSearchFn !== null &&
      query.trim().length > 0 &&
      (searchMode === "hybrid" ||
        searchMode === "semantic" ||
        (searchMode === "auto" && hits.length === 0));

    if (shouldTryVector) {
      const vecHits = this.searchVector({
        target,
        query,
        projectId: input.projectId ?? null,
        kinds: input.kinds ?? null,
        language: input.language ?? null,
        framework: input.framework ?? null,
        tags: input.tags ?? null,
        scope,
        status,
        detailLevel,
        limit: cappedLimit * 3,
        maxAgeDays: input.maxAgeDays ?? null,
        includeStale: input.includeStale,
      });
      if (vecHits.length > 0) {
        if (searchMode === "hybrid" && hits.length > 0) {
          hits = rrfMerge(hits, vecHits, cappedLimit);
          modeUsed = "hybrid_rrf";
        } else {
          hits = vecHits.slice(0, cappedLimit);
          modeUsed = "semantic_lazy";
        }
      } else if (searchMode === "hybrid" || searchMode === "semantic") {
        modeUsed = hits.length > 0 ? "fts_fallback" : "no_embeddings";
      }
    }

    if (hits.length === 0 && searchMode === "auto" && !matchExpr) {
      hits = this.searchFts({
        target,
        matchExpr: "",
        projectId: input.projectId ?? null,
        kinds: input.kinds ?? null,
        language: input.language ?? null,
        framework: input.framework ?? null,
        tags: input.tags ?? null,
        scope,
        status,
        detailLevel,
        limit: cappedLimit,
      });
    }

    const finalHits = hits.slice(0, cappedLimit);
    if (finalHits.length > 0) {
      const linkMap = getLinksForIds(
        this.db,
        finalHits.map((h) => String(h.id))
      );
      for (const hit of finalHits) {
        const edges = linkMap.get(String(hit.id));
        if (!edges || edges.length === 0) continue;
        if (detailLevel === "full" || input.includeLinks) {
          hit.links = edges;
        } else {
          hit.link_count = edges.length;
        }
      }
    }

    return {
      hits: finalHits,
      total: finalHits.length,
      search_mode_used: modeUsed,
    };
  }

  private searchFts(opts: {
    target: string;
    matchExpr: string;
    projectId: string | null;
    kinds: string[] | null;
    language: string | null;
    framework: string | null;
    tags: string[] | null;
    scope: string;
    status: string;
    detailLevel: "compact" | "full";
    limit: number;
    maxAgeDays?: number | null;
    includeStale?: boolean;
  }): Array<Record<string, unknown>> {
    const results: Array<Record<string, unknown>> = [];
    if (opts.target === "memory" || opts.target === "all") {
      results.push(...this.queryMemoryFts(opts));
    }
    if (opts.target === "code_knowledge" || opts.target === "all") {
      results.push(...this.queryKbFts(opts));
    }
    if (opts.target === "design_system" || opts.target === "all") {
      results.push(...this.queryDesignFts(opts));
    }
    results.sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0));
    return results.slice(0, opts.limit);
  }

  private queryDesignFts(opts: {
    matchExpr: string;
    kinds: string[] | null;
    framework: string | null;
    tags: string[] | null;
    status: string;
    detailLevel: "compact" | "full";
    limit: number;
    maxAgeDays?: number | null;
    includeStale?: boolean;
  }): Array<Record<string, unknown>> {
    const where: string[] = [];
    const params: SQLInputValue[] = ["active"];
    where.push("ds.status = ?");
    if (opts.status === "active") {
      where.push("d.status = 'active'");
    }
    if (opts.framework) {
      where.push("LOWER(ds.slug) = ?");
      params.push(opts.framework.trim().toLowerCase());
    }
    if (opts.kinds && opts.kinds.length > 0) {
      const cats = [...new Set(opts.kinds.map((k) => normalizeDesignCategory(k)))];
      where.push(`d.category IN (${cats.map(() => "?").join(",")})`);
      params.push(...cats);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const fetchLimit = opts.tags && opts.tags.length > 0 ? Math.max(opts.limit * 10, 100) : opts.limit * 2;

    const rows = (
      opts.matchExpr
        ? this.db.conn
            .prepare(
              `SELECT d.*, ds.slug AS system_slug, ds.name AS system_name, ds.version AS system_version,
                      (-bm25(design_system_fts, 0.0, 3.0, 5.0, 3.0, 2.0, 2.5, 4.0)) AS rank_score
               FROM design_system_fts
               JOIN design_system_entries d ON d.id = design_system_fts.entry_id
               JOIN design_systems ds ON ds.id = d.system_id
               ${whereSql} ${whereSql ? "AND" : "WHERE"} design_system_fts MATCH ?
               ORDER BY rank_score DESC, d.times_queried DESC, d.updated_at DESC
               LIMIT ?`
            )
            .all(...params, opts.matchExpr, fetchLimit)
        : this.db.conn
            .prepare(
              `SELECT d.*, ds.slug AS system_slug, ds.name AS system_name, ds.version AS system_version,
                      (1.0 + d.times_queried * 0.05) AS rank_score
               FROM design_system_entries d
               JOIN design_systems ds ON ds.id = d.system_id
               ${whereSql}
               ORDER BY d.times_queried DESC, d.updated_at DESC
               LIMIT ?`
            )
            .all(...params, fetchLimit)
    ) as DbRow[];

    return collectRows(rows, {
      tags: opts.tags,
      limit: opts.limit,
      formatter: (r) => formatDesignEntryRow(r, opts.detailLevel),
      scorer: (r) => Math.max(0.01, Number(r.rank_score ?? 1)),
    });
  }

  private queryMemoryFts(opts: {
    matchExpr: string;
    projectId: string | null;
    kinds: string[] | null;
    tags: string[] | null;
    scope: string;
    status: string;
    detailLevel: "compact" | "full";
    limit: number;
    maxAgeDays?: number | null;
    includeStale?: boolean;
  }): Array<Record<string, unknown>> {
    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (opts.status === "active") where.push("m.status = 'active'");
    if (opts.scope === "global") {
      where.push("m.project_id IS NULL");
    } else if (opts.scope === "project" && opts.projectId) {
      where.push("m.project_id = ?");
      params.push(opts.projectId);
    } else if (opts.projectId) {
      where.push("(m.project_id = ? OR m.project_id IS NULL)");
      params.push(opts.projectId);
    }

    if (opts.kinds && opts.kinds.length > 0) {
      where.push(`m.kind IN (${opts.kinds.map(() => "?").join(",")})`);
      params.push(...opts.kinds);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const fetchLimit = opts.tags && opts.tags.length > 0 ? Math.max(opts.limit * 10, 100) : opts.limit * 2;

    const rows = (
      opts.matchExpr
        ? this.db.conn
            .prepare(
              `SELECT m.*, (-bm25(memory_fts, 0.0, 5.0, 2.5, 1.0, 4.0)) AS rank_score
               FROM memory_fts
               JOIN memory_entries m ON m.id = memory_fts.entry_id
               ${whereSql} ${whereSql ? "AND" : "WHERE"} memory_fts MATCH ?
               ORDER BY rank_score DESC, m.updated_at DESC
               LIMIT ?`
            )
            .all(...params, opts.matchExpr, fetchLimit)
        : this.db.conn
            .prepare(
              `SELECT m.*, 1.0 AS rank_score
               FROM memory_entries m
               ${whereSql}
               ORDER BY m.updated_at DESC
               LIMIT ?`
            )
            .all(...params, fetchLimit)
    ) as DbRow[];

    return collectRows(rows, {
      tags: opts.tags,
      limit: opts.limit,
      formatter: (r) => formatMemoryRow(r, opts.detailLevel),
      scorer: (r) =>
        Math.max(0.01, Number(r.rank_score ?? 1)) *
        (opts.projectId && r.project_id === opts.projectId ? 1.25 : 1.0),
    });
  }

  private queryKbFts(opts: {
    matchExpr: string;
    projectId: string | null;
    kinds: string[] | null;
    language: string | null;
    framework: string | null;
    tags: string[] | null;
    scope: string;
    detailLevel: "compact" | "full";
    limit: number;
    maxAgeDays?: number | null;
    includeStale?: boolean;
  }): Array<Record<string, unknown>> {
    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (opts.scope === "global") {
      where.push("k.scope = 'global'");
    } else if (opts.scope === "project" && opts.projectId) {
      where.push("k.origin_project_id = ?");
      params.push(opts.projectId);
    } else if (opts.projectId) {
      where.push("(k.scope = 'global' OR k.origin_project_id = ?)");
      params.push(opts.projectId);
    }

    if (opts.kinds && opts.kinds.length > 0) {
      where.push(`k.kind IN (${opts.kinds.map(() => "?").join(",")})`);
      params.push(...opts.kinds);
    }
    if (opts.language) {
      where.push("LOWER(k.language) = ?");
      params.push(opts.language.trim().toLowerCase());
    }
    if (opts.framework) {
      where.push("LOWER(k.framework) = ?");
      params.push(opts.framework.trim().toLowerCase());
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const fetchLimit = opts.tags && opts.tags.length > 0 ? Math.max(opts.limit * 10, 100) : opts.limit * 2;

    const rows = (
      opts.matchExpr
        ? this.db.conn
            .prepare(
              `SELECT k.*,
                      (-bm25(code_knowledge_fts, 0.0, 5.0, 3.0, 2.0, 2.0, 1.5, 1.5, 4.0)) AS rank_score
               FROM code_knowledge_fts
               JOIN code_knowledge k ON k.id = code_knowledge_fts.entry_id
               ${whereSql} ${whereSql ? "AND" : "WHERE"} code_knowledge_fts MATCH ?
               ORDER BY rank_score DESC, k.times_reused DESC, k.updated_at DESC
               LIMIT ?`
            )
            .all(...params, opts.matchExpr, fetchLimit)
        : this.db.conn
            .prepare(
              `SELECT k.*, (1.0 + k.times_reused * 0.1) AS rank_score
               FROM code_knowledge k
               ${whereSql}
               ORDER BY k.times_reused DESC, k.updated_at DESC
               LIMIT ?`
            )
            .all(...params, fetchLimit)
    ) as DbRow[];

    const freshRows = rows.filter((r) => {
      const { stale } = isKbRowStale(r, opts.maxAgeDays);
      return !(stale && opts.includeStale !== true);
    });

    return collectRows(freshRows, {
      tags: opts.tags,
      limit: opts.limit,
      formatter: (r) => {
        const out = formatKbRow(r, opts.detailLevel);
        const { stale } = isKbRowStale(r, opts.maxAgeDays);
        if (stale) out.stale = true;
        return out;
      },
      scorer: (r) =>
        Math.max(0.01, Number(r.rank_score ?? 1)) *
        (1.0 + Math.min(0.5, Number(r.times_reused ?? 0) * 0.05)),
    });
  }

  private searchVector(opts: {
    target: string;
    query: string;
    projectId: string | null;
    kinds: string[] | null;
    language: string | null;
    framework: string | null;
    tags: string[] | null;
    scope: string;
    status: string;
    detailLevel: "compact" | "full";
    limit: number;
    maxAgeDays?: number | null;
    includeStale?: boolean;
  }): Array<Record<string, unknown>> {
    if (!this.vectorSearchFn) return [];
    const ranked = this.vectorSearchFn(this.db.conn, opts.target, opts.query, opts.limit * 3);
    if (ranked.length === 0) return [];

    const reqTags = new Set((opts.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
    const results: Array<Record<string, unknown>> = [];

    for (const [entryId, sim] of ranked) {
      let formatted: Record<string, unknown> | null = null;
      if (entryId.startsWith("mem_")) {
        if (opts.target !== "memory" && opts.target !== "all") continue;
        const row = this.db.conn
          .prepare("SELECT * FROM memory_entries WHERE id = ?")
          .get(entryId) as DbRow | undefined;
        if (!row) continue;
        if (opts.status === "active" && row.status !== "active") continue;
        if (opts.kinds && !opts.kinds.includes(String(row.kind))) continue;
        if (opts.scope === "global" && row.project_id !== null) continue;
        if (opts.scope === "project" && opts.projectId && row.project_id !== opts.projectId) continue;
        if (
          opts.projectId &&
          opts.scope === "all" &&
          row.project_id !== opts.projectId &&
          row.project_id !== null
        ) {
          continue;
        }
        if (reqTags.size > 0) {
          const rowTags = new Set(loadJsonList(row.tags_json as string | null));
          if ([...reqTags].some((t) => !rowTags.has(t))) continue;
        }
        formatted = formatMemoryRow(row, opts.detailLevel);
      } else if (entryId.startsWith("dsx_")) {
        if (opts.target !== "design_system" && opts.target !== "all") continue;
        const row = this.db.conn
          .prepare(
            `SELECT d.*, ds.slug AS system_slug, ds.name AS system_name, ds.version AS system_version
             FROM design_system_entries d
             JOIN design_systems ds ON ds.id = d.system_id
             WHERE d.id = ?`
          )
          .get(entryId) as DbRow | undefined;
        if (!row) continue;
        if (opts.status === "active" && row.status !== "active") continue;
        if (opts.framework && String(row.system_slug).toLowerCase() !== opts.framework.toLowerCase()) {
          continue;
        }
        if (opts.kinds && opts.kinds.length > 0) {
          const cats = opts.kinds.map((k) => normalizeDesignCategory(k));
          if (!cats.includes(normalizeDesignCategory(String(row.category)))) continue;
        }
        if (reqTags.size > 0) {
          const rowTags = new Set(loadJsonList(row.tags_json as string | null));
          if ([...reqTags].some((t) => !rowTags.has(t))) continue;
        }
        formatted = formatDesignEntryRow(row, opts.detailLevel);
      } else {
        if (opts.target !== "code_knowledge" && opts.target !== "all") continue;
        const row = this.db.conn
          .prepare("SELECT * FROM code_knowledge WHERE id = ?")
          .get(entryId) as DbRow | undefined;
        if (!row) continue;
        if (opts.kinds && !opts.kinds.includes(String(row.kind))) continue;
        if (opts.language && String(row.language ?? "").toLowerCase() !== opts.language.toLowerCase()) {
          continue;
        }
        if (
          opts.framework &&
          String(row.framework ?? "").toLowerCase() !== opts.framework.toLowerCase()
        ) {
          continue;
        }
        if (opts.scope === "global" && row.scope !== "global") continue;
        if (
          opts.scope === "project" &&
          opts.projectId &&
          row.origin_project_id !== opts.projectId
        ) {
          continue;
        }
        if (
          opts.projectId &&
          opts.scope === "all" &&
          row.scope !== "global" &&
          row.origin_project_id !== opts.projectId
        ) {
          continue;
        }
        if (reqTags.size > 0) {
          const rowTags = new Set(loadJsonList(row.tags_json as string | null));
          if ([...reqTags].some((t) => !rowTags.has(t))) continue;
        }
        const { stale } = isKbRowStale(row, opts.maxAgeDays);
        if (stale && opts.includeStale !== true) continue;
        formatted = formatKbRow(row, opts.detailLevel);
        if (stale) formatted.stale = true;
      }

      formatted.score = Number(sim.toFixed(4));
      results.push(formatted);
      if (results.length >= opts.limit) break;
    }
    return results;
  }
}
