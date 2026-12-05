/** Node.js built-in SQLite WAL database manager with FTS5 triggers and helpers. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 1;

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
    managed_extensions_json TEXT NOT NULL DEFAULT '[".md",".yaml",".yml",".json"]',
    auto_capture INTEGER NOT NULL DEFAULT 1,
    configured INTEGER NOT NULL DEFAULT 0,
    configured_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS embeddings (
    entry_id TEXT NOT NULL,
    source_table TEXT NOT NULL CHECK (source_table IN ('memory_entries', 'code_knowledge')),
    model_name TEXT NOT NULL,
    dims INTEGER NOT NULL,
    vector_blob BLOB NOT NULL,
    content_hash TEXT NOT NULL,
    embedded_at TEXT NOT NULL,
    PRIMARY KEY (entry_id, model_name)
);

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
    const row = this.conn.prepare("SELECT MAX(version) AS v FROM schema_meta").get() as
      | { v: number | null }
      | undefined;
    const current = row?.v ?? 0;
    if (current < SCHEMA_VERSION) {
      this.conn
        .prepare("INSERT OR REPLACE INTO schema_meta (version, applied_at) VALUES (?, ?)")
        .run(SCHEMA_VERSION, utcNow());
    }
  }

  transaction<T>(fn: () => T): T {
    this.conn.exec("BEGIN IMMEDIATE;");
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
    return {
      project_id: row.project_id,
      workspace_root: row.workspace_root,
      harness_profile: row.harness_profile,
      docs_dir: row.docs_dir,
      managed_extensions: loadJsonList(row.managed_extensions_json as string | null),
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
    autoCapture?: boolean;
    configured?: boolean;
  }): Record<string, unknown> {
    const now = utcNow();
    const existing = this.getWorkspacePrefs(opts.projectId);
    const harnessProfile =
      opts.harnessProfile ?? (existing?.harness_profile as string | undefined) ?? "generic";
    const docsDir = opts.docsDir ?? (existing?.docs_dir as string | undefined) ?? "docs";
    const managedExts =
      opts.managedExtensions ??
      (existing?.managed_extensions as string[] | undefined) ?? [
        ".md",
        ".yaml",
        ".yml",
        ".json",
      ];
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
           managed_extensions_json, auto_capture, configured, configured_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           workspace_root = excluded.workspace_root,
           harness_profile = excluded.harness_profile,
           docs_dir = excluded.docs_dir,
           managed_extensions_json = excluded.managed_extensions_json,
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
        autoCapture ? 1 : 0,
        configured ? 1 : 0,
        configuredAt,
        now
      );

    return this.getWorkspacePrefs(opts.projectId)!;
  }

  close(): void {
    this.conn.close();
  }
}
