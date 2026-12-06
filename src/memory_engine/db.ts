/** Node.js built-in SQLite WAL database manager with FTS5 triggers and helpers. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  DEFAULT_BLOCKED_PATHS,
  getHarnessPreset,
  isManagedOutputExtension,
  MANAGED_OUTPUT_EXTENSIONS,
  normalizeExtList,
  normalizePathPatternList,
} from "../file_policy.js";

export const SCHEMA_VERSION = 7;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root_path TEXT,
    stack_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_entries (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN (
        'context', 'business_decision', 'structural_decision', 'convention'
    )),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    details TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deprecated')),
    supersedes_id TEXT REFERENCES memory_entries(id) ON DELETE SET NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    source_files_json TEXT NOT NULL DEFAULT '[]',
    dedup_hash TEXT UNIQUE,
    hit_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS code_knowledge (
    id TEXT PRIMARY KEY,
    origin_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'project')),
    kind TEXT NOT NULL CHECK (kind IN (
        'error_fix', 'test_pattern', 'lint_rule', 'antipattern', 'snippet_recipe'
    )),
    language TEXT,
    framework TEXT,
    severity TEXT NOT NULL DEFAULT 'medium'
        CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    title TEXT NOT NULL,
    symptom TEXT,
    root_cause TEXT,
    solution TEXT NOT NULL,
    bad_example TEXT,
    good_example TEXT,
    verified_with TEXT,
    source_ref TEXT,
    ttl_days INTEGER,
    tags_json TEXT NOT NULL DEFAULT '[]',
    dedup_hash TEXT UNIQUE,
    times_reused INTEGER NOT NULL DEFAULT 0,
    last_reused_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_links (
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    relation TEXT NOT NULL CHECK (relation IN (
        'caused_by', 'solved_by', 'supersedes', 'relates_to', 'enforced_by'
    )),
    created_at TEXT NOT NULL,
    PRIMARY KEY (from_id, to_id, relation)
);

CREATE TABLE IF NOT EXISTS workspace_prefs (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    workspace_root TEXT NOT NULL,
    harness_profile TEXT NOT NULL DEFAULT 'generic',
    docs_dir TEXT NOT NULL DEFAULT 'docs',
    managed_extensions_json TEXT NOT NULL DEFAULT '[".yaml",".yml",".md"]',
    blocked_extensions_json TEXT NOT NULL DEFAULT '[]',
    allowed_paths_json TEXT NOT NULL DEFAULT '[]',
    blocked_paths_json TEXT NOT NULL DEFAULT '["package.json","package-lock.json","tsconfig.json",".env",".env.*"]',
    preferred_format TEXT DEFAULT 'yaml+md',
    auto_capture INTEGER NOT NULL DEFAULT 1,
    configured INTEGER NOT NULL DEFAULT 0,
    configured_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS embeddings (
    entry_id TEXT NOT NULL,
    source_table TEXT NOT NULL CHECK (source_table IN ('memory_entries', 'code_knowledge', 'design_system_entries')),
    model_name TEXT NOT NULL,
    dims INTEGER NOT NULL,
    vector_blob BLOB NOT NULL,
    content_hash TEXT NOT NULL,
    embedded_at TEXT NOT NULL,
    PRIMARY KEY (entry_id, model_name)
);

CREATE TABLE IF NOT EXISTS design_systems (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '1.0.0',
    owner_team TEXT,
    description TEXT,
    principles_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS design_system_entries (
    id TEXT PRIMARY KEY,
    system_id TEXT NOT NULL REFERENCES design_systems(id) ON DELETE CASCADE,
    category TEXT NOT NULL DEFAULT 'foundation'
        CHECK (category IN (
            'foundation', 'color', 'typography', 'spacing', 'component',
            'pattern', 'accessibility', 'guideline', 'content', 'iconography', 'other'
        )),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    content TEXT,
    tokens_json TEXT NOT NULL DEFAULT '{}',
    dos_donts_json TEXT NOT NULL DEFAULT '{}',
    tags_json TEXT NOT NULL DEFAULT '[]',
    source_ref TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
    dedup_hash TEXT UNIQUE,
    times_queried INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_design_entries_filter
    ON design_system_entries(system_id, status, category);

CREATE INDEX IF NOT EXISTS idx_memory_project_kind
    ON memory_entries(project_id, kind, status);
CREATE INDEX IF NOT EXISTS idx_knowledge_filters
    ON code_knowledge(scope, kind, language, framework);
CREATE INDEX IF NOT EXISTS idx_embeddings_source
    ON embeddings(source_table, model_name);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    entry_id UNINDEXED,
    title,
    summary,
    details,
    tags,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE IF NOT EXISTS code_knowledge_fts USING fts5(
    entry_id UNINDEXED,
    title,
    symptom,
    root_cause,
    solution,
    language,
    framework,
    tags,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS trg_memory_ai AFTER INSERT ON memory_entries BEGIN
    INSERT INTO memory_fts (entry_id, title, summary, details, tags)
    VALUES (NEW.id, NEW.title, NEW.summary, COALESCE(NEW.details, ''), NEW.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_au AFTER UPDATE ON memory_entries BEGIN
    DELETE FROM memory_fts WHERE entry_id = OLD.id;
    INSERT INTO memory_fts (entry_id, title, summary, details, tags)
    VALUES (NEW.id, NEW.title, NEW.summary, COALESCE(NEW.details, ''), NEW.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_ad AFTER DELETE ON memory_entries BEGIN
    DELETE FROM memory_fts WHERE entry_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_ck_ai AFTER INSERT ON code_knowledge BEGIN
    INSERT INTO code_knowledge_fts (
        entry_id, title, symptom, root_cause, solution, language, framework, tags
    )
    VALUES (
        NEW.id,
        NEW.title,
        COALESCE(NEW.symptom, ''),
        COALESCE(NEW.root_cause, ''),
        NEW.solution,
        COALESCE(NEW.language, ''),
        COALESCE(NEW.framework, ''),
        NEW.tags_json
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_ck_au AFTER UPDATE ON code_knowledge BEGIN
    DELETE FROM code_knowledge_fts WHERE entry_id = OLD.id;
    INSERT INTO code_knowledge_fts (
        entry_id, title, symptom, root_cause, solution, language, framework, tags
    )
    VALUES (
        NEW.id,
        NEW.title,
        COALESCE(NEW.symptom, ''),
        COALESCE(NEW.root_cause, ''),
        NEW.solution,
        COALESCE(NEW.language, ''),
        COALESCE(NEW.framework, ''),
        NEW.tags_json
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_ck_ad AFTER DELETE ON code_knowledge BEGIN
    DELETE FROM code_knowledge_fts WHERE entry_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS global_rules (
    id TEXT PRIMARY KEY,
    rule_key TEXT UNIQUE,
    category TEXT NOT NULL DEFAULT 'general'
        CHECK (category IN ('general', 'coding', 'docs', 'workflow', 'security', 'harness')),
    title TEXT NOT NULL,
    instruction TEXT NOT NULL,
    applies_to_harnesses_json TEXT NOT NULL DEFAULT '["*"]',
    applies_to_extensions_json TEXT NOT NULL DEFAULT '["*"]',
    enforcement TEXT NOT NULL DEFAULT 'guideline'
        CHECK (enforcement IN ('required', 'guideline', 'prefer')),
    priority INTEGER NOT NULL DEFAULT 100,
    enabled INTEGER NOT NULL DEFAULT 1,
    tags_json TEXT NOT NULL DEFAULT '[]',
    dedup_hash TEXT UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_global_rules_filter
    ON global_rules(enabled, category, priority);

CREATE VIRTUAL TABLE IF NOT EXISTS global_rules_fts USING fts5(
    entry_id UNINDEXED,
    rule_key,
    title,
    instruction,
    tags,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS trg_gr_ai AFTER INSERT ON global_rules BEGIN
    INSERT INTO global_rules_fts (entry_id, rule_key, title, instruction, tags)
    VALUES (NEW.id, COALESCE(NEW.rule_key, ''), NEW.title, NEW.instruction, NEW.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_gr_au AFTER UPDATE ON global_rules BEGIN
    DELETE FROM global_rules_fts WHERE entry_id = OLD.id;
    INSERT INTO global_rules_fts (entry_id, rule_key, title, instruction, tags)
    VALUES (NEW.id, COALESCE(NEW.rule_key, ''), NEW.title, NEW.instruction, NEW.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_gr_ad AFTER DELETE ON global_rules BEGIN
    DELETE FROM global_rules_fts WHERE entry_id = OLD.id;
END;

CREATE VIRTUAL TABLE IF NOT EXISTS design_system_fts USING fts5(
    entry_id UNINDEXED,
    category,
    title,
    summary,
    content,
    tokens_text,
    tags,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS trg_ds_ai AFTER INSERT ON design_system_entries BEGIN
    INSERT INTO design_system_fts (entry_id, category, title, summary, content, tokens_text, tags)
    VALUES (
        NEW.id,
        NEW.category,
        NEW.title,
        NEW.summary,
        COALESCE(NEW.content, ''),
        COALESCE(NEW.tokens_json, '{}'),
        NEW.tags_json
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_ds_au AFTER UPDATE ON design_system_entries BEGIN
    DELETE FROM design_system_fts WHERE entry_id = OLD.id;
    INSERT INTO design_system_fts (entry_id, category, title, summary, content, tokens_text, tags)
    VALUES (
        NEW.id,
        NEW.category,
        NEW.title,
        NEW.summary,
        COALESCE(NEW.content, ''),
        COALESCE(NEW.tokens_json, '{}'),
        NEW.tags_json
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_ds_ad AFTER DELETE ON design_system_entries BEGIN
    DELETE FROM design_system_fts WHERE entry_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS token_metrics (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    ops_count INTEGER NOT NULL DEFAULT 0,
    bytes_input_vars INTEGER NOT NULL DEFAULT 0,
    bytes_written INTEGER NOT NULL DEFAULT 0,
    estimated_tokens_saved INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);
`;

export function utcNow(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function normalizeText(value: string | null | undefined): string {
  if (!value) return "";
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function computeHash(...parts: Array<string | null | undefined>): string {
  const joined = parts.map((p) => normalizeText(p)).join("|");
  return crypto.createHash("sha256").update(joined, "utf8").digest("hex");
}

export function normalizeTags(tags?: string[] | null): string[] {
  if (!tags || tags.length === 0) return [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const tag of tags) {
    const item = tag.trim().toLowerCase();
    if (item && !seen.has(item)) {
      seen.add(item);
      cleaned.push(item);
    }
  }
  return cleaned;
}

export function dumpJson(data: unknown): string {
  return JSON.stringify(data);
}

export function loadJsonList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

export function truncateCompactText(value: unknown, maxChars = 240): string {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

/** Strip null/undefined/empty values and bound long text fields for token-saving compact search payloads. */
export function compactRecord(
  row: Record<string, unknown>,
  textLimits: Record<string, number> = {}
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    if (typeof v === "string" && k in textLimits) {
      out[k] = truncateCompactText(v, textLimits[k]);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export type DbRow = Record<string, unknown>;

export class Database {
  readonly dbPath: string;
  readonly conn: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.conn = new DatabaseSync(this.dbPath);
    this.conn.exec("PRAGMA journal_mode = WAL;");
    this.conn.exec("PRAGMA busy_timeout = 5000;");
    this.conn.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.conn.exec(SCHEMA_SQL);
    this.migrateWorkspacePrefsColumns();
    this.migrateCodeKnowledgeColumns();
    const row = this.conn.prepare("SELECT MAX(version) AS v FROM schema_meta").get() as
      | { v: number | null }
      | undefined;
    const current = row?.v ?? 0;
    if (current < 5) {
      this.migrateWorkspacePrefsToYamlAndMd(current);
    }
    if (current > 0 && current < 6) {
      this.migrateEmbeddingsSourceConstraint();
    }
    if (current < SCHEMA_VERSION) {
      this.conn
        .prepare("INSERT OR REPLACE INTO schema_meta (version, applied_at) VALUES (?, ?)")
        .run(SCHEMA_VERSION, utcNow());
    }
  }

  private migrateEmbeddingsSourceConstraint(): void {
    const tbl = this.conn
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'embeddings'")
      .get() as { sql?: string } | undefined;
    if (tbl?.sql?.includes("design_system_entries")) return;

    this.transaction(() => {
      this.conn.exec(`
        CREATE TABLE embeddings_v6 (
            entry_id TEXT NOT NULL,
            source_table TEXT NOT NULL CHECK (source_table IN ('memory_entries', 'code_knowledge', 'design_system_entries')),
            model_name TEXT NOT NULL,
            dims INTEGER NOT NULL,
            vector_blob BLOB NOT NULL,
            content_hash TEXT NOT NULL,
            embedded_at TEXT NOT NULL,
            PRIMARY KEY (entry_id, model_name)
        );
        INSERT INTO embeddings_v6 (entry_id, source_table, model_name, dims, vector_blob, content_hash, embedded_at)
        SELECT entry_id, source_table, model_name, dims, vector_blob, content_hash, embedded_at FROM embeddings;
        DROP TABLE embeddings;
        ALTER TABLE embeddings_v6 RENAME TO embeddings;
        CREATE INDEX IF NOT EXISTS idx_embeddings_source ON embeddings(source_table, model_name);
      `);
    });
  }

  private migrateWorkspacePrefsToYamlAndMd(fromVersion: number): void {
    const rows = this.conn
      .prepare("SELECT project_id, managed_extensions_json, blocked_extensions_json, preferred_format FROM workspace_prefs")
      .all() as Array<{
      project_id: string;
      managed_extensions_json: string;
      blocked_extensions_json: string;
      preferred_format: string | null;
    }>;

    const update = this.conn.prepare(
      `UPDATE workspace_prefs
       SET managed_extensions_json = ?,
           blocked_extensions_json = ?,
           preferred_format = ?
       WHERE project_id = ?`
    );

    for (const r of rows) {
      const currentManaged = normalizeExtList(loadJsonList(r.managed_extensions_json)).filter(
        isManagedOutputExtension
      );
      const currentBlocked = normalizeExtList(loadJsonList(r.blocked_extensions_json));
      const wasDefaultYamlOnly =
        currentManaged.length === 2 &&
        currentManaged.includes(".yaml") &&
        currentManaged.includes(".yml") &&
        !currentBlocked.includes(".md");

      const nextManaged =
        currentManaged.length === 0 || (fromVersion >= 4 && wasDefaultYamlOnly)
          ? [...MANAGED_OUTPUT_EXTENSIONS]
          : currentManaged;
      const nextBlocked = currentBlocked.filter((e) => e !== ".json" && e !== ".mdc" && e !== ".markdown");
      const nextPref =
        !r.preferred_format || r.preferred_format === "yaml" ? "yaml+md" : r.preferred_format;
      update.run(dumpJson(nextManaged), dumpJson(nextBlocked), nextPref, r.project_id);
    }
  }

  private migrateWorkspacePrefsColumns(): void {
    const cols = new Set(
      (this.conn.prepare("PRAGMA table_info(workspace_prefs)").all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    const additions: Array<[string, string]> = [
      ["blocked_extensions_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["allowed_paths_json", "TEXT NOT NULL DEFAULT '[]'"],
      [
        "blocked_paths_json",
        `TEXT NOT NULL DEFAULT '${JSON.stringify(DEFAULT_BLOCKED_PATHS).replace(/'/g, "''")}'`,
      ],
      ["preferred_format", "TEXT"],
    ];
    for (const [col, def] of additions) {
      if (!cols.has(col)) {
        this.conn.exec(`ALTER TABLE workspace_prefs ADD COLUMN ${col} ${def};`);
      }
    }
  }

  private migrateCodeKnowledgeColumns(): void {
    const cols = new Set(
      (this.conn.prepare("PRAGMA table_info(code_knowledge)").all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    if (!cols.has("source_ref")) {
      this.conn.exec("ALTER TABLE code_knowledge ADD COLUMN source_ref TEXT;");
    }
    if (!cols.has("ttl_days")) {
      this.conn.exec("ALTER TABLE code_knowledge ADD COLUMN ttl_days INTEGER;");
    }
  }

  private txDepth = 0;
  private txSeq = 0;

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${++this.txSeq}`;
      this.conn.exec(`SAVEPOINT ${sp};`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.conn.exec(`RELEASE SAVEPOINT ${sp};`);
        return result;
      } catch (err) {
        try {
          this.conn.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          this.conn.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch {
          // ignore rollback failure if outer transaction already aborted
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.conn.exec("BEGIN IMMEDIATE;");
    this.txDepth = 1;
    try {
      const result = fn();
      this.conn.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.conn.exec("ROLLBACK;");
      } catch {
        // ignore rollback failure if already aborted
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  ensureProject(
    projectId: string,
    opts: { name?: string | null; rootPath?: string | null; stack?: string[] | null } = {}
  ): string {
    const now = utcNow();
    const existing = this.conn
      .prepare("SELECT id, stack_json FROM projects WHERE id = ?")
      .get(projectId) as { id: string; stack_json: string } | undefined;

    if (existing) {
      if (opts.stack !== undefined || opts.rootPath !== undefined || opts.name !== undefined) {
        const mergedStack = loadJsonList(existing.stack_json);
        for (const item of normalizeTags(opts.stack)) {
          if (!mergedStack.includes(item)) mergedStack.push(item);
        }
        this.conn
          .prepare(
            `UPDATE projects
             SET name = COALESCE(?, name),
                 root_path = COALESCE(?, root_path),
                 stack_json = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(opts.name ?? null, opts.rootPath ?? null, dumpJson(mergedStack), now, projectId);
      }
      return existing.id;
    }

    this.conn
      .prepare(
        `INSERT INTO projects (id, name, root_path, stack_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        projectId,
        opts.name ?? projectId,
        opts.rootPath ?? null,
        dumpJson(normalizeTags(opts.stack)),
        now,
        now
      );
    return projectId;
  }

  getWorkspacePrefs(projectId: string): Record<string, unknown> | null {
    const row = this.conn
      .prepare("SELECT * FROM workspace_prefs WHERE project_id = ?")
      .get(projectId) as DbRow | undefined;
    if (!row) return null;
    const profile = String(row.harness_profile ?? "generic");
    const preset = getHarnessPreset(profile);
    return {
      project_id: row.project_id,
      workspace_root: row.workspace_root,
      harness_profile: profile,
      docs_dir: row.docs_dir,
      managed_extensions: loadJsonList(row.managed_extensions_json as string | null),
      blocked_extensions: loadJsonList(row.blocked_extensions_json as string | null),
      allowed_paths: loadJsonList(row.allowed_paths_json as string | null),
      blocked_paths: loadJsonList(row.blocked_paths_json as string | null),
      preferred_format: (row.preferred_format as string | null | undefined) ?? preset.preferred_format,
      auto_capture: Boolean(row.auto_capture),
      configured: Boolean(row.configured),
      configured_at: row.configured_at ?? null,
      updated_at: row.updated_at,
    };
  }

  upsertWorkspacePrefs(opts: {
    projectId: string;
    workspaceRoot: string;
    harnessProfile?: string;
    docsDir?: string;
    managedExtensions?: string[];
    blockedExtensions?: string[];
    allowedPaths?: string[];
    blockedPaths?: string[];
    preferredFormat?: string | null;
    autoCapture?: boolean;
    configured?: boolean;
  }): Record<string, unknown> {
    const now = utcNow();
    const existing = this.getWorkspacePrefs(opts.projectId);
    const harnessProfile =
      opts.harnessProfile ?? (existing?.harness_profile as string | undefined) ?? "generic";
    const preset = getHarnessPreset(harnessProfile);
    const docsDir = opts.docsDir ?? (existing?.docs_dir as string | undefined) ?? "docs";
    const managedExts = opts.managedExtensions
      ? normalizeExtList(opts.managedExtensions)
      : ((existing?.managed_extensions as string[] | undefined) ?? [...preset.managed_extensions]);
    const blockedExts = opts.blockedExtensions
      ? normalizeExtList(opts.blockedExtensions)
      : ((existing?.blocked_extensions as string[] | undefined) ?? [...preset.blocked_extensions]);
    const allowedPaths = opts.allowedPaths
      ? normalizePathPatternList(opts.allowedPaths)
      : ((existing?.allowed_paths as string[] | undefined) ?? [...preset.allowed_paths]);
    const blockedPaths = opts.blockedPaths
      ? normalizePathPatternList(opts.blockedPaths)
      : ((existing?.blocked_paths as string[] | undefined) ?? [...preset.blocked_paths]);
    const preferredFormat =
      opts.preferredFormat !== undefined
        ? opts.preferredFormat
        : ((existing?.preferred_format as string | null | undefined) ?? preset.preferred_format);
    const autoCapture =
      opts.autoCapture ?? (existing?.auto_capture as boolean | undefined) ?? true;
    const configured =
      opts.configured ?? (existing?.configured as boolean | undefined) ?? false;
    const configuredAt = configured
      ? ((existing?.configured_at as string | null | undefined) ?? now)
      : null;

    this.conn
      .prepare(
        `INSERT INTO workspace_prefs (
           project_id, workspace_root, harness_profile, docs_dir,
           managed_extensions_json, blocked_extensions_json, allowed_paths_json,
           blocked_paths_json, preferred_format, auto_capture, configured, configured_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           workspace_root = excluded.workspace_root,
           harness_profile = excluded.harness_profile,
           docs_dir = excluded.docs_dir,
           managed_extensions_json = excluded.managed_extensions_json,
           blocked_extensions_json = excluded.blocked_extensions_json,
           allowed_paths_json = excluded.allowed_paths_json,
           blocked_paths_json = excluded.blocked_paths_json,
           preferred_format = excluded.preferred_format,
           auto_capture = excluded.auto_capture,
           configured = excluded.configured,
           configured_at = COALESCE(workspace_prefs.configured_at, excluded.configured_at),
           updated_at = excluded.updated_at`
      )
      .run(
        opts.projectId,
        opts.workspaceRoot,
        harnessProfile,
        docsDir,
        dumpJson(managedExts),
        dumpJson(blockedExts),
        dumpJson(allowedPaths),
        dumpJson(blockedPaths),
        preferredFormat,
        autoCapture ? 1 : 0,
        configured ? 1 : 0,
        configuredAt,
        now
      );

    return this.getWorkspacePrefs(opts.projectId)!;
  }

  recordTokenMetrics(bytesInputVars: number, bytesWritten: number): void {
    const cleanIn = Math.max(0, Math.round(bytesInputVars));
    const cleanOut = Math.max(0, Math.round(bytesWritten));
    const tokensSaved = Math.max(0, Math.round((cleanOut - cleanIn) / 4));
    const now = utcNow();
    this.conn
      .prepare(
        `INSERT INTO token_metrics (id, ops_count, bytes_input_vars, bytes_written, estimated_tokens_saved, updated_at)
         VALUES (1, 1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           ops_count = token_metrics.ops_count + 1,
           bytes_input_vars = token_metrics.bytes_input_vars + excluded.bytes_input_vars,
           bytes_written = token_metrics.bytes_written + excluded.bytes_written,
           estimated_tokens_saved = token_metrics.estimated_tokens_saved + excluded.estimated_tokens_saved,
           updated_at = excluded.updated_at`
      )
      .run(cleanIn, cleanOut, tokensSaved, now);
  }

  getTokenMetrics(): {
    ops_count: number;
    bytes_input_vars: number;
    bytes_written: number;
    estimated_tokens_saved: number;
    savings_ratio: number;
    updated_at: string | null;
  } {
    const row = this.conn
      .prepare("SELECT * FROM token_metrics WHERE id = 1")
      .get() as
      | {
          ops_count: number;
          bytes_input_vars: number;
          bytes_written: number;
          estimated_tokens_saved: number;
          updated_at: string;
        }
      | undefined;
    if (!row) {
      return {
        ops_count: 0,
        bytes_input_vars: 0,
        bytes_written: 0,
        estimated_tokens_saved: 0,
        savings_ratio: 0,
        updated_at: null,
      };
    }
    const written = Number(row.bytes_written ?? 0);
    const inputBytes = Number(row.bytes_input_vars ?? 0);
    const ratio = written > 0 ? Number(((written - inputBytes) / written).toFixed(3)) : 0;
    return {
      ops_count: Number(row.ops_count ?? 0),
      bytes_input_vars: inputBytes,
      bytes_written: written,
      estimated_tokens_saved: Number(row.estimated_tokens_saved ?? 0),
      savings_ratio: ratio,
      updated_at: row.updated_at ?? null,
    };
  }

  close(): void {
    this.conn.close();
  }
}
