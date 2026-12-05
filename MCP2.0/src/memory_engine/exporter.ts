/** Export SQLite memory and code knowledge into workspace Markdown/YAML files. */

import path from "node:path";
import YAML from "yaml";

import { TemplateEngine } from "../docs_engine/templates.js";
import { atomicWriteText, resolveSafePath } from "../security.js";
import { formatKbRow } from "./code_kb.js";
import { Database, type DbRow } from "./db.js";
import { formatMemoryRow } from "./memory_store.js";

export class MemoryExporter {
  constructor(
    private readonly db: Database,
    private readonly templates: TemplateEngine
  ) {}

  exportDocs(opts: {
    workspaceRoot: string;
    path: string;
    dataset?: string;
    projectId?: string | null;
    fmt?: string;
    dryRun?: boolean;
  }): Record<string, unknown> {
    const dataset = opts.dataset ?? "decisions";
    const fmt = opts.fmt ?? "md";
    if (!["decisions", "pitfalls", "all"].includes(dataset)) {
      throw new Error(`Unsupported export dataset: ${JSON.stringify(dataset)}`);
    }
    if (!["md", "yaml"].includes(fmt)) {
      throw new Error(`Unsupported export format: ${JSON.stringify(fmt)}`);
    }

    const target = resolveSafePath(opts.workspaceRoot, opts.path);
    const projectId = opts.projectId ?? null;

    let memRows: DbRow[] = [];
    let kbRows: DbRow[] = [];

    if (dataset === "decisions" || dataset === "all") {
      memRows = (
        projectId
          ? this.db.conn
              .prepare(
                `SELECT * FROM memory_entries
                 WHERE status = 'active' AND (project_id = ? OR project_id IS NULL)
                 ORDER BY updated_at DESC`
              )
              .all(projectId)
          : this.db.conn
              .prepare(
                "SELECT * FROM memory_entries WHERE status = 'active' ORDER BY updated_at DESC"
              )
              .all()
      ) as DbRow[];
    }

    if (dataset === "pitfalls" || dataset === "all") {
      kbRows = (
        projectId
          ? this.db.conn
              .prepare(
                `SELECT * FROM code_knowledge
                 WHERE scope = 'global' OR origin_project_id = ?
                 ORDER BY times_reused DESC, updated_at DESC`
              )
              .all(projectId)
          : this.db.conn
              .prepare(
                "SELECT * FROM code_knowledge ORDER BY times_reused DESC, updated_at DESC"
              )
              .all()
      ) as DbRow[];
    }

    const memItems = memRows.map((r) => formatMemoryRow(r, "compact"));
    const kbItems = kbRows.map((r) => formatKbRow(r, "compact"));

    let content: string;
    if (fmt === "yaml") {
      const payload: Record<string, unknown> = { project_id: projectId };
      if (memItems.length > 0) payload.memory = memItems;
      if (kbItems.length > 0) payload.code_knowledge = kbItems;
      content = YAML.stringify(payload, { indent: 2 });
    } else if (dataset === "decisions") {
      content = this.templates.render("decisions-export", {
        project_id: projectId,
        entries: memItems,
      });
    } else if (dataset === "pitfalls") {
      content = this.templates.render("pitfalls-export", {
        project_id: projectId,
        entries: kbItems,
      });
    } else {
      const partA = this.templates.render("decisions-export", {
        project_id: projectId,
        entries: memItems,
      });
      const partB = this.templates.render("pitfalls-export", {
        project_id: projectId,
        entries: kbItems,
      });
      content = `${partA.trimEnd()}\n\n---\n\n${partB}`;
    }

    if (!opts.dryRun) {
      atomicWriteText(target, content);
    }

    const relPath = path.relative(path.resolve(opts.workspaceRoot), target).replace(/\\/g, "/");
    return {
      op: "memory.export_docs",
      status: opts.dryRun ? "dry_run" : "ok",
      path: relPath,
      count: memItems.length + kbItems.length,
      bytes: Buffer.byteLength(content, "utf8"),
    };
  }
}
