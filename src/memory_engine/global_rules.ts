/** Project-independent general rules store (`global_rules` + `global_rules_fts`). */

import type { SQLInputValue } from "node:sqlite";

import { normalizeExtList, normalizeHarnessProfile } from "../file_policy.js";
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
import { extractSearchTokens } from "./hybrid_search.js";
import { getLinksForIds } from "./links.js";

export const GLOBAL_RULE_CATEGORIES = [
  "general",
  "coding",
  "docs",
  "workflow",
  "security",
  "harness",
] as const;

export const GLOBAL_RULE_ENFORCEMENTS = ["required", "guideline", "prefer"] as const;

export type GlobalRuleCategory = (typeof GLOBAL_RULE_CATEGORIES)[number];
export type GlobalRuleEnforcement = (typeof GLOBAL_RULE_ENFORCEMENTS)[number];

const CATEGORY_ALIASES: Record<string, GlobalRuleCategory> = {
  style: "coding",
  code: "coding",
  documentation: "docs",
  doc: "docs",
  process: "workflow",
  sec: "security",
  client: "harness",
  ide: "harness",
};

const ENFORCEMENT_ALIASES: Record<string, GlobalRuleEnforcement> = {
  must: "required",
  strict: "required",
  mandatory: "required",
  should: "guideline",
  recommended: "guideline",
  optional: "prefer",
};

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

function normalizeCategory(raw?: string): GlobalRuleCategory {
  const norm = (raw ?? "general").trim().toLowerCase();
  const mapped = CATEGORY_ALIASES[norm] ?? norm;
  if (!GLOBAL_RULE_CATEGORIES.includes(mapped as GlobalRuleCategory)) {
    throw new Error(
      `Unsupported global rule category: ${JSON.stringify(raw)}. Valid: ${GLOBAL_RULE_CATEGORIES.join(", ")}.`
    );
  }
  return mapped as GlobalRuleCategory;
}

function normalizeEnforcement(raw?: string): GlobalRuleEnforcement {
  const norm = (raw ?? "guideline").trim().toLowerCase();
  const mapped = ENFORCEMENT_ALIASES[norm] ?? norm;
  if (!GLOBAL_RULE_ENFORCEMENTS.includes(mapped as GlobalRuleEnforcement)) {
    throw new Error(
      `Unsupported enforcement: ${JSON.stringify(raw)}. Valid: ${GLOBAL_RULE_ENFORCEMENTS.join(", ")}.`
    );
  }
  return mapped as GlobalRuleEnforcement;
}

function normalizeHarnesses(items?: string[] | null): string[] {
  if (!items || items.length === 0) return ["*"];
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.trim().toLowerCase();
    if (!clean) continue;
    const norm = clean === "*" || clean === "all" ? "*" : normalizeHarnessProfile(clean);
    if (!out.includes(norm)) out.push(norm);
  }
  return out.length > 0 ? out : ["*"];
}

function normalizeRuleExtensions(items?: string[] | null): string[] {
  if (!items || items.length === 0) return ["*"];
  const wild = items.some((x) => {
    const c = x.trim().toLowerCase();
    return c === "*" || c === "all";
  });
  if (wild) return ["*"];
  const exts = normalizeExtList(items);
  return exts.length > 0 ? exts : ["*"];
}

export function formatGlobalRuleRow(
  row: DbRow,
  detailLevel: "compact" | "full" = "compact"
): Record<string, unknown> {
  const item: Record<string, unknown> = {
    id: row.id,
    record_type: "global_rule",
    rule_key: row.rule_key ?? null,
    category: row.category,
    title: row.title,
    instruction: row.instruction,
    enforcement: row.enforcement,
    priority: Number(row.priority ?? 100),
    enabled: Boolean(row.enabled),
    applies_to_harnesses: loadJsonList(row.applies_to_harnesses_json as string | null),
    applies_to_extensions: loadJsonList(row.applies_to_extensions_json as string | null),
    tags: loadJsonList(row.tags_json as string | null),
  };
  if (detailLevel === "full") {
    item.created_at = row.created_at;
    item.updated_at = row.updated_at;
    return item;
  }
  return compactRecord(item, { instruction: 240 });
}

function matchesScopeList(ruleItems: string[], target: string | null | undefined): boolean {
  if (!target) return true;
  if (ruleItems.length === 0 || ruleItems.includes("*")) return true;
  const norm = target.trim().toLowerCase();
  return ruleItems.some((x) => x.toLowerCase() === norm);
}

export class GlobalRulesStore {
  constructor(private readonly db: Database) {}

  upsert(input: UpsertGlobalRuleInput): {
    id: string;
    rule_key: string | null;
    action: "created" | "updated";
    category: GlobalRuleCategory;
    enforcement: GlobalRuleEnforcement;
  } {
    const category = normalizeCategory(input.category);
    const enforcement = normalizeEnforcement(input.enforcement);
    const cleanKey = input.ruleKey ? input.ruleKey.trim().toLowerCase() : null;
    const harnesses = normalizeHarnesses(input.appliesToHarnesses);
    const extensions = normalizeRuleExtensions(input.appliesToExtensions);
    const normTags = normalizeTags(input.tags);
    const priority = Number.isFinite(input.priority) ? Number(input.priority) : 100;
    const enabled = input.enabled !== false ? 1 : 0;
    const dedupHash = cleanKey
      ? computeHash("global_rule", "key", cleanKey)
      : computeHash("global_rule", category, input.title);
    const now = utcNow();

    return this.db.transaction(() => {
      const existing = (
        cleanKey
          ? this.db.conn
              .prepare("SELECT * FROM global_rules WHERE rule_key = ? OR dedup_hash = ?")
              .get(cleanKey, dedupHash)
          : this.db.conn
              .prepare("SELECT * FROM global_rules WHERE dedup_hash = ?")
              .get(dedupHash)
      ) as DbRow | undefined;

      if (existing) {
        const ruleId = String(existing.id);
        const mergedTags = normalizeTags([
          ...loadJsonList(existing.tags_json as string | null),
          ...normTags,
        ]);
        const finalKey = cleanKey ?? (existing.rule_key as string | null) ?? null;

        this.db.conn
          .prepare(
            `UPDATE global_rules
             SET rule_key = ?,
                 category = ?,
                 title = ?,
                 instruction = ?,
                 applies_to_harnesses_json = ?,
                 applies_to_extensions_json = ?,
                 enforcement = ?,
                 priority = ?,
                 enabled = ?,
                 tags_json = ?,
                 dedup_hash = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            finalKey,
            category,
            input.title.trim(),
            input.instruction.trim(),
            dumpJson(harnesses),
            dumpJson(extensions),
            enforcement,
            priority,
            enabled,
            dumpJson(mergedTags),
            dedupHash,
            now,
            ruleId
          );

        return { id: ruleId, rule_key: finalKey, action: "updated", category, enforcement };
      }

      const ruleId = newId("gr");
      this.db.conn
        .prepare(
          `INSERT INTO global_rules (
             id, rule_key, category, title, instruction,
             applies_to_harnesses_json, applies_to_extensions_json,
             enforcement, priority, enabled, tags_json, dedup_hash,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          ruleId,
          cleanKey,
          category,
          input.title.trim(),
          input.instruction.trim(),
          dumpJson(harnesses),
          dumpJson(extensions),
          enforcement,
          priority,
          enabled,
          dumpJson(normTags),
          dedupHash,
          now,
          now
        );

      return { id: ruleId, rule_key: cleanKey, action: "created", category, enforcement };
    });
  }

  private findByIdOrKey(idOrKey: string): DbRow | undefined {
    const clean = idOrKey.trim();
    return (
      (this.db.conn.prepare("SELECT * FROM global_rules WHERE id = ?").get(clean) as
        | DbRow
        | undefined) ??
      (this.db.conn
        .prepare("SELECT * FROM global_rules WHERE rule_key = ?")
        .get(clean.toLowerCase()) as DbRow | undefined)
    );
  }

  get(
    idOrKey: string,
    detailLevel: "compact" | "full" = "full"
  ): Record<string, unknown> | null {
    const row = this.findByIdOrKey(idOrKey);
    if (!row) return null;
    const formatted = formatGlobalRuleRow(row, detailLevel);
    const links = getLinksForIds(this.db, [String(row.id)]).get(String(row.id));
    if (links && links.length > 0) formatted.links = links;
    return formatted;
  }

  toggle(idOrKey: string, enabled: boolean): { id: string; rule_key: string | null; enabled: boolean } {
    const existing = this.findByIdOrKey(idOrKey);
    if (!existing) {
      throw new Error(`Global rule ${JSON.stringify(idOrKey)} not found.`);
    }
    const id = String(existing.id);
    this.db.conn
      .prepare("UPDATE global_rules SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, utcNow(), id);
    return {
      id,
      rule_key: (existing.rule_key as string | null) ?? null,
      enabled: Boolean(enabled),
    };
  }

  remove(idOrKey: string): { id: string; rule_key: string | null; deleted: boolean } {
    const existing = this.findByIdOrKey(idOrKey);
    if (!existing) {
      throw new Error(`Global rule ${JSON.stringify(idOrKey)} not found.`);
    }
    const id = String(existing.id);
    return this.db.transaction(() => {
      this.db.conn
        .prepare("DELETE FROM knowledge_links WHERE from_id = ? OR to_id = ?")
        .run(id, id);
      this.db.conn.prepare("DELETE FROM global_rules WHERE id = ?").run(id);
      return {
        id,
        rule_key: (existing.rule_key as string | null) ?? null,
        deleted: true,
      };
    });
  }

  list(opts: {
    query?: string;
    categories?: string[] | null;
    harness?: string | null;
    extension?: string | null;
    tags?: string[] | null;
    enabledOnly?: boolean;
    detailLevel?: "compact" | "full";
    includeLinks?: boolean;
    limit?: number;
  } = {}): Array<Record<string, unknown>> {
    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (opts.enabledOnly !== false) {
      where.push("r.enabled = 1");
    }
    if (opts.categories && opts.categories.length > 0) {
      const cats = opts.categories.map((c) => normalizeCategory(c));
      where.push(`r.category IN (${cats.map(() => "?").join(",")})`);
      params.push(...cats);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
    const tokens = extractSearchTokens(opts.query ?? "");
    const matchExpr = tokens.map((t) => `"${t}"*`).join(" OR ");

    const orderBy = `
      ORDER BY
        CASE r.enforcement WHEN 'required' THEN 1 WHEN 'guideline' THEN 2 ELSE 3 END,
        r.priority ASC,
        r.updated_at DESC
    `;

    const rows = (
      matchExpr
        ? this.db.conn
            .prepare(
              `SELECT r.*, (-bm25(global_rules_fts, 0.0, 4.0, 5.0, 3.0, 3.5)) AS rank_score
               FROM global_rules_fts
               JOIN global_rules r ON r.id = global_rules_fts.entry_id
               ${whereSql} ${whereSql ? "AND" : "WHERE"} global_rules_fts MATCH ?
               ORDER BY rank_score DESC, r.priority ASC, r.updated_at DESC
               LIMIT ?`
            )
            .all(...params, matchExpr, Math.max(limit * 4, 40))
        : this.db.conn
            .prepare(
              `SELECT r.* FROM global_rules r
               ${whereSql}
               ${orderBy}
               LIMIT ?`
            )
            .all(...params, Math.max(limit * 4, 40))
    ) as DbRow[];

    const normHarness = opts.harness ? normalizeHarnessProfile(opts.harness) : null;
    const normExt = opts.extension
      ? opts.extension.startsWith(".")
        ? opts.extension.toLowerCase()
        : `.${opts.extension.toLowerCase()}`
      : null;
    const reqTags = new Set((opts.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
    const detailLevel = opts.detailLevel ?? "compact";

    const filtered: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const ruleHarnesses = loadJsonList(row.applies_to_harnesses_json as string | null);
      if (!matchesScopeList(ruleHarnesses, normHarness)) continue;

      const ruleExts = loadJsonList(row.applies_to_extensions_json as string | null);
      if (!matchesScopeList(ruleExts, normExt)) continue;

      if (reqTags.size > 0) {
        const rowTags = new Set(loadJsonList(row.tags_json as string | null));
        let ok = true;
        for (const rt of reqTags) {
          if (!rowTags.has(rt)) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
      }

      const formatted = formatGlobalRuleRow(row, detailLevel);
      if (typeof row.rank_score === "number") {
        formatted.score = Number(Number(row.rank_score).toFixed(4));
      }
      filtered.push(formatted);
      if (filtered.length >= limit) break;
    }

    if ((opts.includeLinks || detailLevel === "full") && filtered.length > 0) {
      const linkMap = getLinksForIds(
        this.db,
        filtered.map((item) => String(item.id))
      );
      for (const item of filtered) {
        const edges = linkMap.get(String(item.id));
        if (edges && edges.length > 0) {
          item.links = edges;
        }
      }
    }

    return filtered;
  }
}
