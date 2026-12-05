/** Eta template engine for token-saving document and configuration creation. */

import fs from "node:fs";
import path from "node:path";
import { Eta } from "eta";

import { atomicWriteText, resolveSafePath, summarizeDiff } from "../security.js";

export interface TemplateMeta {
  file: string;
  description: string;
  required: string[];
  optional: string[];
}

export const TEMPLATE_METADATA: Record<string, TemplateMeta> = {
  adr: {
    file: "adr.md.eta",
    description: "Architecture Decision Record (.md)",
    required: ["title", "context", "decision"],
    optional: ["number", "status", "date", "consequences", "supersedes", "tags"],
  },
  readme: {
    file: "readme.md.eta",
    description: "Project README (.md)",
    required: ["name", "summary"],
    optional: ["stack", "install", "usage", "sections"],
  },
  skill: {
    file: "skill.md.eta",
    description: "Agent Skill definition (SKILL.md)",
    required: ["name", "description", "rules"],
    optional: ["examples"],
  },
  agents: {
    file: "agents.md.eta",
    description: "Repository AGENTS.md instructions",
    required: ["project_name"],
    optional: ["stack", "commands", "rules"],
  },
  "github-workflow": {
    file: "github-workflow.yml.eta",
    description: "GitHub Actions CI workflow (.yml)",
    required: ["name", "runtime"],
    optional: ["branches", "install_cmd", "lint_cmd", "test_cmd"],
  },
  compose: {
    file: "compose.yml.eta",
    description: "Docker Compose service file (.yml)",
    required: ["services"],
    optional: ["project_name", "networks", "volumes"],
  },
  "decisions-export": {
    file: "decisions_export.md.eta",
    description: "Exported decisions & context report (.md)",
    required: ["entries"],
    optional: ["project_id"],
  },
  "pitfalls-export": {
    file: "pitfalls_export.md.eta",
    description: "Exported cross-project pitfalls & fixes (.md)",
    required: ["entries"],
    optional: ["project_id"],
  },
};

export class TemplateEngine {
  private readonly defaultEta: Eta;
  private readonly customEta: Eta | null;

  constructor(
    private readonly templatesDir: string,
    private readonly customDir: string | null = null
  ) {
    this.defaultEta = new Eta({
      views: templatesDir,
      autoEscape: false,
      autoTrim: false,
    });
    this.customEta =
      customDir && fs.existsSync(customDir)
        ? new Eta({ views: customDir, autoEscape: false, autoTrim: false })
        : null;
  }

  catalog(extraDirs: string[] = []): Array<Record<string, unknown>> {
    const items: Array<Record<string, unknown>> = [];
    const knownFiles = new Set(Object.values(TEMPLATE_METADATA).map((m) => m.file));

    for (const dir of extraDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir).sort()) {
        if (
          file.endsWith(".eta") ||
          file.endsWith(".md") ||
          file.endsWith(".yml") ||
          file.endsWith(".yaml")
        ) {
          items.push({
            template: file.replace(/\.[^.]+\.eta$/, "").replace(/\.eta$/, ""),
            file,
            description: `Workspace template (${dir})`,
            required: [],
            optional: [],
          });
        }
      }
    }

    for (const [name, meta] of Object.entries(TEMPLATE_METADATA)) {
      items.push({ template: name, ...meta });
    }

    for (const dir of [this.customDir, this.templatesDir]) {
      if (!dir || !fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir).sort()) {
        if (file.endsWith(".eta") && !knownFiles.has(file)) {
          items.push({
            template: file.replace(/\.[^.]+\.eta$/, "").replace(/\.eta$/, ""),
            file,
            description: "Custom template",
            required: [],
            optional: [],
          });
        }
      }
    }
    return items;
  }

  render(
    templateName: string,
    variables: Record<string, unknown> = {},
    extraDirs: string[] = []
  ): string {
    const meta = TEMPLATE_METADATA[templateName];
    let filename = meta ? meta.file : templateName;

    if (!filename.endsWith(".eta") && !fs.existsSync(path.join(this.templatesDir, filename))) {
      const files = fs.existsSync(this.templatesDir) ? fs.readdirSync(this.templatesDir) : [];
      const candidate = files.find((f) => f.startsWith(templateName) && f.endsWith(".eta"));
      if (candidate) filename = candidate;
    }

    if (meta) {
      const missing = meta.required.filter((req) => !(req in variables));
      if (missing.length > 0) {
        throw new Error(
          `Template ${JSON.stringify(templateName)} missing required vars: ${missing.join(", ")}`
        );
      }
    }

    const ctx: Record<string, unknown> = {
      number: "0001",
      status: "Accepted",
      date: "",
      consequences: [],
      supersedes: null,
      tags: [],
      stack: [],
      commands: {},
      rules: [],
      sections: [],
      examples: [],
      branches: ["main"],
      networks: {},
      volumes: [],
      project_name: "app",
      project_id: null,
      install: null,
      usage: null,
      install_cmd: null,
      lint_cmd: null,
      test_cmd: null,
      ...variables,
    };

    for (const dir of extraDirs) {
      if (!fs.existsSync(dir)) continue;
      const candidate = path.join(dir, filename);
      if (fs.existsSync(candidate)) {
        if (filename.endsWith(".eta")) {
          const wsEta = new Eta({ views: dir, autoEscape: false, autoTrim: false });
          return wsEta.render(`./${filename}`, ctx);
        }
        return fs.readFileSync(candidate, "utf8").replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k: string) =>
          k in ctx ? String(ctx[k] ?? "") : `{{${k}}}`
        );
      }
    }
    if (this.customEta && this.customDir && fs.existsSync(path.join(this.customDir, filename))) {
      return this.customEta.render(`./${filename}`, ctx);
    }
    if (!fs.existsSync(path.join(this.templatesDir, filename))) {
      throw new Error(`Template ${JSON.stringify(templateName)} not found.`);
    }
    return this.defaultEta.render(`./${filename}`, ctx);
  }

  createFile(opts: {
    workspaceRoot: string;
    path: string;
    template: string;
    vars?: Record<string, unknown>;
    extraDirs?: string[];
    overwrite?: boolean;
    dryRun?: boolean;
  }): Record<string, unknown> {
    const target = resolveSafePath(opts.workspaceRoot, opts.path);
    if (fs.existsSync(target) && !opts.overwrite) {
      throw new Error(
        `Target ${JSON.stringify(opts.path)} already exists; set overwrite=true to replace it.`
      );
    }

    const rendered = this.render(opts.template, opts.vars ?? {}, opts.extraDirs ?? []);
    const before = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
    const summary = summarizeDiff(before, rendered);

    if (!opts.dryRun) {
      atomicWriteText(target, rendered);
    }

    const relPath = path.relative(path.resolve(opts.workspaceRoot), target).replace(/\\/g, "/");
    return {
      op: "doc.create",
      status: opts.dryRun ? "dry_run" : "ok",
      template: opts.template,
      path: relPath,
      lines: summary.total_lines,
      bytes: summary.bytes,
    };
  }
}
