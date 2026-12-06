/**
 * Team Design System RAG store: structured foundations, tokens, components, and guidelines
 * searchable via FTS5 + lazy/instant vector embeddings, with portable YAML/JSON/Markdown import & export.
 */

import YAML from "yaml";

import { parseMarkdownSections } from "../docs_engine/md_patcher.js";
import { structureMarkdownBody } from "../docs_engine/md_to_yaml.js";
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
import { TfidfHashEmbedder, packVector, textContentHash } from "./embedders.js";
import { getLinksForIds } from "./links.js";

export const DESIGN_SYSTEM_CATEGORIES = [
  "foundation",
  "color",
  "typography",
  "spacing",
  "component",
  "pattern",
  "accessibility",
  "guideline",
  "content",
  "iconography",
  "other",
] as const;

export type DesignSystemCategory = (typeof DESIGN_SYSTEM_CATEGORIES)[number];

export const DESIGN_SYSTEM_CATEGORY_ALIASES: Record<string, DesignSystemCategory> = {
  tokens: "foundation",
  token: "foundation",
  foundations: "foundation",
  fundamentos: "foundation",
  radius: "foundation",
  shadow: "foundation",
  shadows: "foundation",
  colors: "color",
  colores: "color",
  palette: "color",
  paleta: "color",
  type: "typography",
  fonts: "typography",
  font: "typography",
  tipografia: "typography",
  tipografía: "typography",
  fuentes: "typography",
  space: "spacing",
  layout: "spacing",
  espaciado: "spacing",
  grid: "spacing",
  components: "component",
  componente: "component",
  componentes: "component",
  ui: "component",
  button: "component",
  buttons: "component",
  card: "component",
  input: "component",
  patterns: "pattern",
  patrones: "pattern",
  patron: "pattern",
  patrón: "pattern",
  a11y: "accessibility",
  accesibilidad: "accessibility",
  brand: "guideline",
  marca: "guideline",
  rule: "guideline",
  rules: "guideline",
  regla: "guideline",
  reglas: "guideline",
  copy: "content",
  voice: "content",
  tono: "content",
  icons: "iconography",
  icon: "iconography",
  iconos: "iconography",
  icono: "iconography",
};

export interface DesignSystemConfigInput {
  slug?: string | null;
  name?: string | null;
  version?: string | null;
  ownerTeam?: string | null;
  description?: string | null;
  principles?: string[] | null;
  status?: "active" | "archived";
}

export interface UpsertDesignEntryInput {
  systemSlug?: string | null;
  systemName?: string | null;
  systemVersion?: string | null;
  ownerTeam?: string | null;
  category?: string | null;
  title: string;
  summary?: string | null;
  content?: string | null;
  tokens?: Record<string, unknown> | null;
  dos?: string[] | null;
  donts?: string[] | null;
  tags?: string[] | null;
  sourceRef?: string | null;
  status?: "active" | "deprecated";
}

function slugify(raw: string): string {
  const clean = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "default";
}

export function normalizeDesignCategory(raw?: string | null): DesignSystemCategory {
  const clean = (raw ?? "foundation").trim().toLowerCase();
  const mapped = DESIGN_SYSTEM_CATEGORY_ALIASES[clean] ?? clean;
  if (DESIGN_SYSTEM_CATEGORIES.includes(mapped as DesignSystemCategory)) {
    return mapped as DesignSystemCategory;
  }
  return "other";
}

export function guessDesignCategory(text: string): DesignSystemCategory {
  const lower = text.toLowerCase();
  if (/color|paleta|palette|brand|hex|contraste/.test(lower)) return "color";
  if (/tipograf|typography|font|fuente|heading|tamaño|scale/.test(lower)) return "typography";
  if (/espaci|spacing|grid|margin|padding|layout|breakpoint/.test(lower)) return "spacing";
  if (/accesibil|a11y|wcag|teclado|aria|focus/.test(lower)) return "accessibility";
  if (/icono|icon|svg|lucide/.test(lower)) return "iconography";
  if (/tono|voice|copy|microcopy|texto/.test(lower)) return "content";
  if (/bot[oó]n|button|input|form|card|modal|badge|nav|table|component/.test(lower)) {
    return "component";
  }
  if (/patr[oó]n|pattern|empty|error|loading/.test(lower)) return "pattern";
  if (/regla|rule|principio|guideline|norma/.test(lower)) return "guideline";
  return "foundation";
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function flattenTokenLeaves(
  node: unknown,
  prefix = "",
  out: Record<string, unknown> = {}
): Record<string, unknown> {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    if (prefix && node !== undefined && node !== null) {
      out[prefix] = node;
    }
    return out;
  }

  const obj = node as Record<string, unknown>;
  if ("$value" in obj || "value" in obj) {
    const val = "$value" in obj ? obj.$value : obj.value;
    if (prefix && val !== undefined) out[prefix] = val;
    return out;
  }

  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("$")) continue;
    const nextKey = prefix ? `${prefix}.${k}` : k;
    flattenTokenLeaves(v, nextKey, out);
  }
  return out;
}

export function canonicalDesignSystemText(row: DbRow): string {
  const tags = loadJsonList(row.tags_json as string | null).join(" ");
  const tokensObj = parseJsonObject(row.tokens_json);
  const tokensStr = Object.entries(tokensObj)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join(" ");
  const dosDonts = parseJsonObject(row.dos_donts_json);
  const dos = Array.isArray(dosDonts.do) ? dosDonts.do.map((x) => String(x)).join(" ") : "";
  const donts = Array.isArray(dosDonts.dont) ? dosDonts.dont.map((x) => String(x)).join(" ") : "";
  return [
    row.category,
    row.title,
    row.summary,
    row.content ?? "",
    tokensStr,
    dos,
    donts,
    tags,
  ]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean)
    .join(" | ");
}

export function formatDesignEntryRow(
  row: DbRow,
  detailLevel: "compact" | "full" = "compact"
): Record<string, unknown> {
  const item: Record<string, unknown> = {
    id: row.id,
    source: "design_system",
    system_slug: row.system_slug ?? "default",
    category: row.category,
    title: row.title,
    summary: row.summary,
    status: row.status,
    tags: loadJsonList(row.tags_json as string | null),
  };

  if (detailLevel === "full") {
    const tokens = parseJsonObject(row.tokens_json);
    const dosDonts = parseJsonObject(row.dos_donts_json);
    item.system_name = row.system_name ?? "Team Design System";
    item.system_version = row.system_version ?? "1.0.0";
    item.content = row.content ?? null;
    if (Object.keys(tokens).length > 0) item.tokens = tokens;
    if (Object.keys(dosDonts).length > 0) item.dos_donts = dosDonts;
    item.source_ref = row.source_ref ?? null;
    item.times_queried = row.times_queried ?? 0;
    item.updated_at = row.updated_at;
    return item;
  }
  return compactRecord(item, { summary: 240 });
}

export class DesignSystemStore {
  private readonly quickEmbedder = new TfidfHashEmbedder("tfidf-hash-512");

  constructor(private readonly db: Database) {}

  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  configureSystem(input: DesignSystemConfigInput = {}): {
    id: string;
    slug: string;
    name: string;
    version: string;
    action: "created" | "updated";
  } {
    const now = utcNow();
    const cleanName = input.name?.trim() || "Team Design System";
    const slug = slugify(input.slug?.trim() || (input.name ? cleanName : "default"));

    return this.db.transaction(() => {
      const existing = this.db.conn
        .prepare("SELECT * FROM design_systems WHERE slug = ?")
        .get(slug) as DbRow | undefined;

      if (existing) {
        const nextName = input.name?.trim() || String(existing.name);
        const nextVersion = input.version?.trim() || String(existing.version);
        const nextOwner =
          input.ownerTeam !== undefined
            ? (input.ownerTeam?.trim() || null)
            : ((existing.owner_team as string | null) ?? null);
        const nextDesc =
          input.description !== undefined
            ? (input.description?.trim() || null)
            : ((existing.description as string | null) ?? null);
        const nextPrinciples =
          input.principles !== undefined && input.principles !== null
            ? input.principles.map((p) => String(p).trim()).filter(Boolean)
            : loadJsonList(existing.principles_json as string | null);
        const nextStatus = input.status ?? (String(existing.status) as "active" | "archived");

        this.db.conn
          .prepare(
            `UPDATE design_systems
             SET name = ?, version = ?, owner_team = ?, description = ?,
                 principles_json = ?, status = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            nextName,
            nextVersion,
            nextOwner,
            nextDesc,
            dumpJson(nextPrinciples),
            nextStatus,
            now,
            String(existing.id)
          );

        return {
          id: String(existing.id),
          slug,
          name: nextName,
          version: nextVersion,
          action: "updated",
        };
      }

      const id = newId("ds");
      const version = input.version?.trim() || "1.0.0";
      const principles = (input.principles ?? []).map((p) => String(p).trim()).filter(Boolean);
      this.db.conn
        .prepare(
          `INSERT INTO design_systems (
             id, slug, name, version, owner_team, description, principles_json, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          slug,
          cleanName,
          version,
          input.ownerTeam?.trim() || null,
          input.description?.trim() || null,
          dumpJson(principles),
          input.status ?? "active",
          now,
          now
        );

      return { id, slug, name: cleanName, version, action: "created" };
    });
  }

  private resolveTargetSystem(systemSlug?: string | null): DbRow | null {
    if (systemSlug && systemSlug.trim()) {
      const slug = slugify(systemSlug);
      return (
        (this.db.conn.prepare("SELECT * FROM design_systems WHERE slug = ?").get(slug) as
          | DbRow
          | undefined) ?? null
      );
    }
    return (
      (this.db.conn
        .prepare(
          `SELECT * FROM design_systems
           WHERE status = 'active'
           ORDER BY CASE WHEN slug = 'default' THEN 1 ELSE 0 END, updated_at DESC
           LIMIT 1`
        )
        .get() as DbRow | undefined) ?? null
    );
  }

  private indexQuickVector(entryId: string, row: DbRow, now: string): void {
    const canonical = canonicalDesignSystemText(row);
    const vec = this.quickEmbedder.vectorizeSync(canonical);
    const hash = textContentHash(canonical);
    this.db.conn
      .prepare(
        `INSERT INTO embeddings (
           entry_id, source_table, model_name, dims, vector_blob, content_hash, embedded_at
         ) VALUES (?, 'design_system_entries', ?, ?, ?, ?, ?)
         ON CONFLICT(entry_id, model_name) DO UPDATE SET
           dims = excluded.dims,
           vector_blob = excluded.vector_blob,
           content_hash = excluded.content_hash,
           embedded_at = excluded.embedded_at`
      )
      .run(entryId, this.quickEmbedder.modelName, vec.length, packVector(vec), hash, now);
  }

  upsertEntry(input: UpsertDesignEntryInput): {
    id: string;
    system_slug: string;
    category: DesignSystemCategory;
    action: "created" | "updated";
  } {
    const cleanTitle = input.title.trim();
    if (!cleanTitle) {
      throw new Error("Design system entry requires a non-empty 'title'.");
    }

    const category = normalizeDesignCategory(input.category);
    const tokensObj =
      input.tokens && typeof input.tokens === "object" && !Array.isArray(input.tokens)
        ? input.tokens
        : {};
    const cleanContent = input.content?.trim() || null;
    const summaryText =
      input.summary?.trim() ||
      cleanContent?.split(/\r?\n/)[0]?.trim() ||
      Object.entries(tokensObj)
        .slice(0, 4)
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(", ") ||
      cleanTitle;

    const dos = (input.dos ?? []).map((x) => String(x).trim()).filter(Boolean);
    const donts = (input.donts ?? []).map((x) => String(x).trim()).filter(Boolean);
    const dosDontsObj: Record<string, string[]> = {};
    if (dos.length > 0) dosDontsObj.do = dos;
    if (donts.length > 0) dosDontsObj.dont = donts;

    const normTags = normalizeTags([...(input.tags ?? []), category]);
    const status = input.status ?? "active";
    const now = utcNow();

    return this.db.transaction(() => {
      const existingSys =
        input.systemSlug || input.systemName
          ? this.configureSystem({
              slug: input.systemSlug,
              name: input.systemName,
              version: input.systemVersion,
              ownerTeam: input.ownerTeam,
            })
          : (() => {
              const found = this.resolveTargetSystem(null);
              return found
                ? {
                    id: String(found.id),
                    slug: String(found.slug),
                    name: String(found.name),
                    version: String(found.version),
                  }
                : this.configureSystem({ slug: "default", name: "Team Design System" });
            })();

      const dedupHash = computeHash(existingSys.id, category, cleanTitle);
      const existing = this.db.conn
        .prepare("SELECT * FROM design_system_entries WHERE dedup_hash = ?")
        .get(dedupHash) as DbRow | undefined;

      let entryId: string;
      let action: "created" | "updated";

      if (existing) {
        entryId = String(existing.id);
        const mergedTags = normalizeTags([...loadJsonList(existing.tags_json as string | null), ...normTags]);
        const mergedTokens = {
          ...parseJsonObject(existing.tokens_json),
          ...tokensObj,
        };
        const existingDosDonts = parseJsonObject(existing.dos_donts_json);
        const mergedDosDonts: Record<string, unknown> = { ...existingDosDonts, ...dosDontsObj };

        this.db.conn
          .prepare(
            `UPDATE design_system_entries
             SET summary = ?,
                 content = COALESCE(?, content),
                 tokens_json = ?,
                 dos_donts_json = ?,
                 tags_json = ?,
                 source_ref = COALESCE(?, source_ref),
                 status = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            summaryText,
            cleanContent,
            dumpJson(mergedTokens),
            dumpJson(mergedDosDonts),
            dumpJson(mergedTags),
            input.sourceRef?.trim() || null,
            status,
            now,
            entryId
          );
        action = "updated";
      } else {
        entryId = newId("dsx");
        this.db.conn
          .prepare(
            `INSERT INTO design_system_entries (
               id, system_id, category, title, summary, content, tokens_json,
               dos_donts_json, tags_json, source_ref, status, dedup_hash,
               times_queried, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .run(
            entryId,
            existingSys.id,
            category,
            cleanTitle,
            summaryText,
            cleanContent,
            dumpJson(tokensObj),
            dumpJson(dosDontsObj),
            dumpJson(normTags),
            input.sourceRef?.trim() || null,
            status,
            dedupHash,
            now,
            now
          );
        action = "created";
      }

      const fresh = this.db.conn
        .prepare("SELECT * FROM design_system_entries WHERE id = ?")
        .get(entryId) as DbRow;
      this.indexQuickVector(entryId, fresh, now);

      return { id: entryId, system_slug: existingSys.slug, category, action };
    });
  }

  getCatalogSummary(systemSlug?: string | null): Record<string, unknown> {
    const systems = (
      this.db.conn
        .prepare("SELECT * FROM design_systems WHERE status = 'active' ORDER BY updated_at DESC")
        .all() as DbRow[]
    ).map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      version: s.version,
      owner_team: s.owner_team ?? null,
      description: s.description ?? null,
      principles: loadJsonList(s.principles_json as string | null),
      updated_at: s.updated_at,
    }));

    const active = systemSlug
      ? systems.find((s) => s.slug === slugify(systemSlug)) ?? null
      : systems[0] ?? null;

    if (!active) {
      return {
        configured: false,
        systems: [],
        total_entries: 0,
        categories: {},
        hint: "Guarda entradas con design_system.upsert o importa un archivo con design_system.import.",
      };
    }

    const entries = this.db.conn
      .prepare(
        `SELECT id, category, title
         FROM design_system_entries
         WHERE system_id = ? AND status = 'active'
         ORDER BY category ASC, times_queried DESC, title ASC`
      )
      .all(String(active.id)) as Array<{ id: string; category: string; title: string }>;

    const grouped: Record<string, Array<{ id: string; title: string }>> = {};
    for (const e of entries) {
      const list = grouped[e.category] ?? [];
      list.push({ id: e.id, title: e.title });
      grouped[e.category] = list;
    }

    return {
      configured: true,
      active_system: active,
      systems_count: systems.length,
      total_entries: entries.length,
      categories: grouped,
    };
  }

  listEntries(opts: {
    systemSlug?: string | null;
    category?: string | null;
    status?: string;
    detailLevel?: "compact" | "full";
    includeLinks?: boolean;
    limit?: number;
  } = {}): Array<Record<string, unknown>> {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if ((opts.status ?? "active") === "active") {
      where.push("d.status = 'active'");
    }
    if (opts.systemSlug) {
      where.push("ds.slug = ?");
      params.push(slugify(opts.systemSlug));
    }
    if (opts.category) {
      where.push("d.category = ?");
      params.push(normalizeDesignCategory(opts.category));
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));

    const rows = this.db.conn
      .prepare(
        `SELECT d.*, ds.slug AS system_slug, ds.name AS system_name, ds.version AS system_version
         FROM design_system_entries d
         JOIN design_systems ds ON ds.id = d.system_id
         ${whereSql}
         ORDER BY d.category ASC, d.times_queried DESC, d.updated_at DESC
         LIMIT ?`
      )
      .all(...params, limit) as DbRow[];

    const formatted = rows.map((r) => formatDesignEntryRow(r, opts.detailLevel ?? "compact"));
    if (formatted.length > 0) {
      const linkMap = getLinksForIds(
        this.db,
        formatted.map((x) => String(x.id))
      );
      for (const item of formatted) {
        const edges = linkMap.get(String(item.id));
        if (!edges || edges.length === 0) continue;
        if (opts.detailLevel === "full" || opts.includeLinks) {
          item.links = edges;
        } else {
          item.link_count = edges.length;
        }
      }
    }
    return formatted;
  }

  deleteTarget(opts: { id?: string | null; systemSlug?: string | null }): {
    deleted: number;
    target: string;
  } {
    if (opts.id && opts.id.trim()) {
      const cleanId = opts.id.trim();
      return this.db.transaction(() => {
        this.db.conn.prepare("DELETE FROM embeddings WHERE entry_id = ?").run(cleanId);
        this.db.conn
          .prepare("DELETE FROM knowledge_links WHERE from_id = ? OR to_id = ?")
          .run(cleanId, cleanId);
        const res = this.db.conn
          .prepare("DELETE FROM design_system_entries WHERE id = ?")
          .run(cleanId);
        return { deleted: Number(res.changes ?? 0), target: cleanId };
      });
    }

    if (opts.systemSlug && opts.systemSlug.trim()) {
      const slug = slugify(opts.systemSlug);
      return this.db.transaction(() => {
        const sys = this.db.conn
          .prepare("SELECT id FROM design_systems WHERE slug = ?")
          .get(slug) as { id: string } | undefined;
        if (!sys) return { deleted: 0, target: slug };

        const ids = (
          this.db.conn
            .prepare("SELECT id FROM design_system_entries WHERE system_id = ?")
            .all(sys.id) as Array<{ id: string }>
        ).map((r) => r.id);
        for (const eid of ids) {
          this.db.conn.prepare("DELETE FROM embeddings WHERE entry_id = ?").run(eid);
          this.db.conn
            .prepare("DELETE FROM knowledge_links WHERE from_id = ? OR to_id = ?")
            .run(eid, eid);
        }
        this.db.conn.prepare("DELETE FROM design_systems WHERE id = ?").run(sys.id);
        return { deleted: ids.length + 1, target: slug };
      });
    }

    throw new Error("Specify `id` or `system_slug` to delete.");
  }

  checkCompliance(opts: {
    systemSlug?: string | null;
    component?: string | null;
    content?: string | null;
    hexColors?: string[] | null;
    tokensUsed?: string[] | null;
    classes?: string[] | null;
  } = {}): {
    ok: boolean;
    system_slug: string | null;
    matched_tokens: Array<{ input: string; token: string; value: string; entry_id: string }>;
    violations: Array<{ type: string; value: string; message: string }>;
    warnings: Array<{ type: string; value: string; entry_id?: string; message: string }>;
  } {
    const sys = this.resolveTargetSystem(opts.systemSlug ?? null);
    if (!sys) {
      return {
        ok: true,
        system_slug: null,
        matched_tokens: [],
        violations: [],
        warnings: [
          {
            type: "no_design_system",
            value: "",
            message: "No active design system loaded in SQLite.",
          },
        ],
      };
    }

    const entries = this.listEntries({
      systemSlug: String(sys.slug),
      status: "active",
      detailLevel: "full",
      limit: 200,
    });

    const normalizeHex = (raw: string): string | null => {
      const m = raw.trim().match(/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/);
      if (!m) return null;
      const hex = m[1]!;
      if (hex.length === 3) {
        return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`.toUpperCase();
      }
      return `#${hex.toUpperCase()}`;
    };

    const hexIndex = new Map<string, { token: string; value: string; entry_id: string }>();
    const tokenIndex = new Map<string, { token: string; value: string; entry_id: string }>();

    for (const entry of entries) {
      const entryId = String(entry.id);
      const tokens =
        entry.tokens && typeof entry.tokens === "object"
          ? (entry.tokens as Record<string, unknown>)
          : {};
      for (const [k, v] of Object.entries(tokens)) {
        const valStr = typeof v === "object" ? JSON.stringify(v) : String(v);
        const normKey = k.trim().toLowerCase();
        const cssVar = `--${normKey.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
        const rec = { token: k, value: valStr, entry_id: entryId };
        tokenIndex.set(normKey, rec);
        tokenIndex.set(cssVar, rec);
        const normHex = normalizeHex(valStr);
        if (normHex && !hexIndex.has(normHex)) {
          hexIndex.set(normHex, rec);
        }
      }
    }

    const rawText = [opts.content ?? "", ...(opts.classes ?? [])].join("\n");
    const hexCandidates = new Set<string>();
    for (const h of opts.hexColors ?? []) {
      const norm = normalizeHex(String(h));
      if (norm) hexCandidates.add(norm);
    }
    for (const m of rawText.matchAll(/#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})\b/g)) {
      const norm = normalizeHex(m[0]);
      if (norm) hexCandidates.add(norm);
    }

    const tokenCandidates = new Set<string>();
    for (const t of opts.tokensUsed ?? []) {
      const clean = String(t).trim().toLowerCase();
      if (clean) tokenCandidates.add(clean);
    }
    for (const m of rawText.matchAll(/var\((--[A-Za-z0-9_-]+)\)/g)) {
      if (m[1]) tokenCandidates.add(m[1].toLowerCase());
    }

    const matchedTokens: Array<{ input: string; token: string; value: string; entry_id: string }> = [];
    const violations: Array<{ type: string; value: string; message: string }> = [];
    const warnings: Array<{ type: string; value: string; entry_id?: string; message: string }> = [];

    for (const hex of hexCandidates) {
      const found = hexIndex.get(hex);
      if (found) {
        matchedTokens.push({ input: hex, ...found });
      } else {
        violations.push({
          type: "unregistered_hex",
          value: hex,
          message: `Color ${hex} is not registered in design system '${String(sys.slug)}' tokens.`,
        });
      }
    }

    for (const tok of tokenCandidates) {
      const found = tokenIndex.get(tok);
      if (found) {
        matchedTokens.push({ input: tok, ...found });
      } else {
        warnings.push({
          type: "unknown_token",
          value: tok,
          message: `Token '${tok}' was not found in design system '${String(sys.slug)}'.`,
        });
      }
    }

    const compLower = (opts.component ?? "").trim().toLowerCase();
    const classesLower = (opts.classes ?? []).map((c) => c.toLowerCase());
    for (const entry of entries) {
      const titleLower = String(entry.title ?? "").toLowerCase();
      const entryTags = Array.isArray(entry.tags) ? entry.tags.map((t) => String(t).toLowerCase()) : [];
      const matchesComp =
        compLower &&
        (titleLower.includes(compLower) || entryTags.some((t) => t === compLower));
      if (!matchesComp) continue;

      const dosDonts = entry.dos_donts as { dont?: string[] } | undefined;
      for (const rule of dosDonts?.dont ?? []) {
        const quoted = [...String(rule).matchAll(/`([^`]+)`/g)].map((m) => m[1]!.toLowerCase());
        const hitTerm = quoted.find(
          (q) => rawText.toLowerCase().includes(q) || classesLower.some((c) => c.includes(q))
        );
        if (hitTerm) {
          violations.push({
            type: "dont_rule_violation",
            value: hitTerm,
            message: `${String(entry.title)}: ${rule}`,
          });
        } else {
          warnings.push({
            type: "component_dont_reminder",
            value: String(entry.title),
            entry_id: String(entry.id),
            message: rule,
          });
        }
      }
    }

    return {
      ok: violations.length === 0,
      system_slug: String(sys.slug),
      matched_tokens: matchedTokens,
      violations,
      warnings,
    };
  }

  exportBundle(opts: { systemSlug?: string | null; fmt?: "yaml" | "md" } = {}): {
    content: string;
    fmt: "yaml" | "md";
    system_slug: string;
    system_name: string;
    version: string;
    entries_count: number;
  } {
    const sys = this.resolveTargetSystem(opts.systemSlug ?? null);
    if (!sys) {
      throw new Error("No active design system found in SQLite. Create or import entries first.");
    }

    const entries = this.listEntries({
      systemSlug: String(sys.slug),
      status: "all",
      detailLevel: "full",
      limit: 200,
    });

    const systemObj = {
      slug: String(sys.slug),
      name: String(sys.name),
      version: String(sys.version),
      ...(sys.owner_team ? { owner_team: String(sys.owner_team) } : {}),
      ...(sys.description ? { description: String(sys.description) } : {}),
      principles: loadJsonList(sys.principles_json as string | null),
    };

    const portableEntries = entries.map((e) => {
      const dosDonts = e.dos_donts as { do?: string[]; dont?: string[] } | undefined;
      return {
        category: e.category,
        title: e.title,
        summary: e.summary,
        ...(e.content ? { content: e.content } : {}),
        ...(e.tokens ? { tokens: e.tokens } : {}),
        ...(dosDonts?.do ? { dos: dosDonts.do } : {}),
        ...(dosDonts?.dont ? { donts: dosDonts.dont } : {}),
        ...(Array.isArray(e.tags) && e.tags.length > 0 ? { tags: e.tags } : {}),
        ...(e.source_ref ? { source_ref: e.source_ref } : {}),
      };
    });

    const fmt: "yaml" | "md" = opts.fmt === "md" ? "md" : "yaml";
    if (fmt === "yaml") {
      const pack = {
        kind: "design_system_pack",
        schema_version: 1,
        exported_at: utcNow(),
        system: systemObj,
        entries: portableEntries,
      };
      return {
        content: YAML.stringify(pack, { indent: 2 }),
        fmt,
        system_slug: systemObj.slug,
        system_name: systemObj.name,
        version: systemObj.version,
        entries_count: portableEntries.length,
      };
    }

    const lines: string[] = [
      `# ${systemObj.name} (v${systemObj.version})`,
      "",
      `- **Slug:** ${systemObj.slug}`,
      ...(systemObj.owner_team ? [`- **Equipo:** ${systemObj.owner_team}`] : []),
      ...(systemObj.description ? [`- **Descripción:** ${systemObj.description}`] : []),
      `- **Total piezas RAG:** ${portableEntries.length}`,
      "",
    ];

    if (systemObj.principles.length > 0) {
      lines.push("## Principios", "", ...systemObj.principles.map((p) => `- ${p}`), "");
    }

    for (const item of portableEntries) {
      lines.push(`## [${String(item.category)}] ${String(item.title)}`, "");
      lines.push(String(item.summary), "");
      if (item.content && String(item.content) !== String(item.summary)) {
        lines.push(String(item.content), "");
      }
      if (item.tokens && typeof item.tokens === "object") {
        lines.push("| Token | Valor |", "| --- | --- |");
        for (const [k, v] of Object.entries(item.tokens as Record<string, unknown>)) {
          lines.push(`| ${k} | ${typeof v === "object" ? JSON.stringify(v) : String(v)} |`);
        }
        lines.push("");
      }
      if (Array.isArray(item.dos) && item.dos.length > 0) {
        lines.push("**Hacer:**", ...item.dos.map((d) => `- ${String(d)}`), "");
      }
      if (Array.isArray(item.donts) && item.donts.length > 0) {
        lines.push("**Evitar:**", ...item.donts.map((d) => `- ${String(d)}`), "");
      }
    }

    return {
      content: `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`,
      fmt,
      system_slug: systemObj.slug,
      system_name: systemObj.name,
      version: systemObj.version,
      entries_count: portableEntries.length,
    };
  }

  importContent(
    rawText: string,
    opts: {
      sourceName?: string;
      systemSlug?: string | null;
      name?: string | null;
      version?: string | null;
      ownerTeam?: string | null;
    } = {}
  ): {
    format_detected: "design_system_pack" | "design_tokens_json" | "markdown_guide";
    system_slug: string;
    system_name: string;
    version: string;
    created: number;
    updated: number;
    entry_ids: string[];
  } {
    const trimmed = rawText.trim();
    if (!trimmed) {
      throw new Error("Design system import content is empty.");
    }

    const sourceLower = (opts.sourceName ?? "").toLowerCase();
    let parsedStructured: unknown = null;
    if (!sourceLower.endsWith(".md") && !sourceLower.endsWith(".markdown")) {
      try {
        parsedStructured = YAML.parse(trimmed);
      } catch {
        parsedStructured = null;
      }
    }

    const stats = { created: 0, updated: 0, entryIds: [] as string[] };
    const recordOutcome = (res: { id: string; action: "created" | "updated" }) => {
      if (res.action === "created") stats.created += 1;
      else stats.updated += 1;
      stats.entryIds.push(res.id);
    };

    // 1. Portable YAML/JSON pack exported by mcp2-core
    if (
      parsedStructured &&
      typeof parsedStructured === "object" &&
      !Array.isArray(parsedStructured) &&
      Array.isArray((parsedStructured as Record<string, unknown>).entries)
    ) {
      const obj = parsedStructured as Record<string, unknown>;
      const sysMeta =
        obj.system && typeof obj.system === "object" && !Array.isArray(obj.system)
          ? (obj.system as Record<string, unknown>)
          : {};
      const sys = this.configureSystem({
        slug: opts.systemSlug ?? (sysMeta.slug as string | undefined) ?? undefined,
        name: opts.name ?? (sysMeta.name as string | undefined) ?? undefined,
        version: opts.version ?? (sysMeta.version as string | undefined) ?? undefined,
        ownerTeam: opts.ownerTeam ?? (sysMeta.owner_team as string | undefined) ?? undefined,
        description: (sysMeta.description as string | undefined) ?? undefined,
        principles: Array.isArray(sysMeta.principles)
          ? sysMeta.principles.map((p) => String(p))
          : undefined,
      });

      this.db.transaction(() => {
        for (const rawEntry of obj.entries as Array<Record<string, unknown>>) {
          if (!rawEntry || typeof rawEntry !== "object" || !rawEntry.title) continue;
          const res = this.upsertEntry({
            systemSlug: sys.slug,
            category: rawEntry.category ? String(rawEntry.category) : "foundation",
            title: String(rawEntry.title),
            summary: rawEntry.summary ? String(rawEntry.summary) : null,
            content: rawEntry.content ? String(rawEntry.content) : null,
            tokens:
              rawEntry.tokens && typeof rawEntry.tokens === "object"
                ? (rawEntry.tokens as Record<string, unknown>)
                : undefined,
            dos: Array.isArray(rawEntry.dos)
              ? rawEntry.dos.map((x) => String(x))
              : undefined,
            donts: Array.isArray(rawEntry.donts)
              ? rawEntry.donts.map((x) => String(x))
              : undefined,
            tags: Array.isArray(rawEntry.tags)
              ? rawEntry.tags.map((x) => String(x))
              : undefined,
            sourceRef:
              (rawEntry.source_ref as string | undefined) ?? opts.sourceName ?? null,
          });
          recordOutcome(res);
        }
      });

      return {
        format_detected: "design_system_pack",
        system_slug: sys.slug,
        system_name: sys.name,
        version: sys.version,
        created: stats.created,
        updated: stats.updated,
        entry_ids: stats.entryIds,
      };
    }

    // 2. W3C Design Tokens / Figma Variables JSON / generic nested token YAML
    if (
      parsedStructured &&
      typeof parsedStructured === "object" &&
      !Array.isArray(parsedStructured)
    ) {
      const root = parsedStructured as Record<string, unknown>;
      const sys = this.configureSystem({
        slug: opts.systemSlug ?? undefined,
        name: opts.name ?? (typeof root.name === "string" ? root.name : "Team Design System"),
        version: opts.version ?? (typeof root.version === "string" ? root.version : "1.0.0"),
        ownerTeam: opts.ownerTeam ?? undefined,
      });

      this.db.transaction(() => {
        for (const [groupKey, groupVal] of Object.entries(root)) {
          if (groupKey.startsWith("$") || ["name", "version", "description"].includes(groupKey)) {
            continue;
          }
          const tokens = flattenTokenLeaves(groupVal, groupKey);
          const tokenEntries = Object.entries(tokens);
          if (tokenEntries.length === 0) continue;

          const preview = tokenEntries
            .slice(0, 5)
            .map(([k, v]) => `${k}: ${String(v)}`)
            .join(", ");
          const fullLines = tokenEntries.map(([k, v]) => `- ${k}: ${String(v)}`).join("\n");

          const res = this.upsertEntry({
            systemSlug: sys.slug,
            category: guessDesignCategory(groupKey),
            title: `Tokens: ${groupKey}`,
            summary: `${tokenEntries.length} tokens en ${groupKey} (${preview})`,
            content: fullLines,
            tokens,
            tags: ["tokens", groupKey.toLowerCase()],
            sourceRef: opts.sourceName ?? "tokens-import",
          });
          recordOutcome(res);
        }
      });

      if (stats.entryIds.length > 0) {
        return {
          format_detected: "design_tokens_json",
          system_slug: sys.slug,
          system_name: sys.name,
          version: sys.version,
          created: stats.created,
          updated: stats.updated,
          entry_ids: stats.entryIds,
        };
      }
    }

    // 3. Markdown Design System guide -> split by headings into RAG chunks
    const lines = trimmed.replace(/\r\n/g, "\n").split("\n");
    const sections = parseMarkdownSections(lines);
    const h1 = sections.find((s) => s.level === 1)?.title ?? null;
    const sys = this.configureSystem({
      slug: opts.systemSlug ?? undefined,
      name: opts.name ?? h1 ?? "Team Design System",
      version: opts.version ?? "1.0.0",
      ownerTeam: opts.ownerTeam ?? undefined,
    });

    const chunkSections = sections.filter((s) => s.level >= 2);
    const targetSections = chunkSections.length > 0 ? chunkSections : sections;

    this.db.transaction(() => {
      if (targetSections.length === 0) {
        const res = this.upsertEntry({
          systemSlug: sys.slug,
          category: "guideline",
          title: sys.name,
          summary: trimmed.replace(/\s+/g, " ").slice(0, 220),
          content: trimmed,
          sourceRef: opts.sourceName ?? "markdown-import",
        });
        recordOutcome(res);
        return;
      }

      for (let i = 0; i < targetSections.length; i += 1) {
        const sec = targetSections[i]!;
        const bodyStart = sec.headingLine + 1;
        const nextSectionLine =
          i + 1 < targetSections.length ? targetSections[i + 1]!.headingLine : sec.endLine;
        const bodyEnd = Math.min(sec.endLine, nextSectionLine);
        const bodyText = lines.slice(bodyStart, bodyEnd).join("\n").trim();
        if (!bodyText) continue;

        const structured = structureMarkdownBody(bodyText);
        const extractedTokens =
          structured && typeof structured === "object" && !Array.isArray(structured)
            ? flattenTokenLeaves(structured)
            : {};
        const firstLine =
          bodyText
            .split("\n")
            .map((l) => l.trim())
            .find((l) => l && !l.startsWith("#")) ?? sec.title;

        const res = this.upsertEntry({
          systemSlug: sys.slug,
          category: guessDesignCategory(`${sec.title} ${firstLine}`),
          title: sec.title,
          summary: firstLine.replace(/^[-*]\s+/, "").slice(0, 220),
          content: bodyText,
          tokens: Object.keys(extractedTokens).length > 0 ? extractedTokens : undefined,
          sourceRef: opts.sourceName ?? "markdown-import",
        });
        recordOutcome(res);
      }
    });

    return {
      format_detected: "markdown_guide",
      system_slug: sys.slug,
      system_name: sys.name,
      version: sys.version,
      created: stats.created,
      updated: stats.updated,
      entry_ids: stats.entryIds,
    };
  }
}
