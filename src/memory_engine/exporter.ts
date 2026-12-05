/** Export SQLite memory and code knowledge into workspace Markdown/YAML files. */

import path from "node:path";
import YAML from "yaml";

import { isManagedDocFilePath, TemplateEngine } from "../docs_engine/templates.js";
import { resolveDocTargetPath, structuredDataToMarkdown } from "../docs_engine/md_to_yaml.js";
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
    const resolved = resolveDocTargetPath(opts.path);
    if (!resolved.outputFormat || !isManagedDocFilePath(resolved.outputPath)) {
      throw new Error(
        `YAML+Markdown mode: export path ${JSON.stringify(opts.path)} must be .yaml, .yml, .md, or convertible (.json/.mdc -> .yaml, .markdown -> .md).`
      );
    }

    const rawFmt = (opts.fmt ?? resolved.outputFormat).trim().toLowerCase();
    const fmt =
      rawFmt === "yml" || rawFmt === "json"
        ? "yaml"
        : rawFmt === "markdown"
          ? "md"
          : rawFmt;
    if (!["decisions", "pitfalls", "all"].includes(dataset)) {
      throw new Error(`Unsupported export dataset: ${JSON.stringify(dataset)}`);
    }
    if (fmt !== "yaml" && fmt !== "md") {
      throw new Error(
        `YAML+Markdown mode: memory.export_docs outputs yaml or md (got ${JSON.stringify(opts.fmt)}).`
      );
    }

    let outputPath = resolved.outputPath;
    let convertedFrom = resolved.convertedFrom;
    let conversion = resolved.conversion;
    if (opts.fmt && fmt === "md" && resolved.outputFormat === "yaml" && !opts.path.toLowerCase().endsWith(".json")) {
      const stem = outputPath.slice(0, outputPath.length - path.posix.extname(outputPath).length);
      outputPath = `${stem}.md`;
      convertedFrom = opts.path.replace(/\\/g, "/");
      conversion = "fmt->md";
    }

    const target = resolveSafePath(opts.workspaceRoot, outputPath);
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
    if (dataset === "decisions") {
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
      const payload: Record<string, unknown> = {
        kind: "knowledge_export",
        ...(projectId ? { project_id: projectId } : {}),
        memory: memItems,
        code_knowledge: kbItems,
      };
      content = YAML.stringify(payload, { indent: 2 });
    }

    if (fmt === "md" || path.posix.extname(outputPath).toLowerCase() === ".md") {
      content = structuredDataToMarkdown(YAML.parse(content));
    }

    if (!opts.dryRun) {
      atomicWriteText(target, content);
    }

    const relPath = path.relative(path.resolve(opts.workspaceRoot), target).replace(/\\/g, "/");
    return {
      op: "memory.export_docs",
      status: opts.dryRun ? "dry_run" : "ok",
      path: relPath,
      ...(convertedFrom ? { converted_from: convertedFrom, conversion } : {}),
      count: memItems.length + kbItems.length,
      bytes: Buffer.byteLength(content, "utf8"),
    };
  }
}
