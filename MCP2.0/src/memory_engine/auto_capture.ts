/** Passive document-to-memory auto-capture and inverse harness doc sync. */

import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

import { parseMarkdownSections } from "../docs_engine/md_patcher.js";
import { atomicWriteText, resolveSafePath } from "../security.js";
import { CodeKnowledgeBase } from "./code_kb.js";
import { MemoryStore } from "./memory_store.js";

export const HARNESS_BLOCK_START = "<!-- mcp2:memory:start -->";
export const HARNESS_BLOCK_END = "<!-- mcp2:memory:end -->";

const KNOWN_JS_STACK = [
  "react",
  "next",
  "vue",
  "nuxt",
  "svelte",
  "typescript",
  "vitest",
  "jest",
  "eslint",
  "prettier",
  "tailwindcss",
  "express",
  "fastify",
  "hono",
  "prisma",
  "zod",
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class AutoCapture {
  constructor(
    private readonly memory: MemoryStore,
    private readonly kb: CodeKnowledgeBase
  ) {}

  captureDocCreate(opts: {
    workspaceRoot: string;
    projectId: string;
    relPath: string;
    template: string;
    variables: Record<string, unknown>;
  }): string[] {
    const capturedIds: string[] = [];
    if (opts.template === "adr") {
      const title = String(opts.variables.title ?? "").trim();
      const decision = String(opts.variables.decision ?? "").trim();
      const context = String(opts.variables.context ?? "").trim();
      const supersedes = opts.variables.supersedes;
      const rawTags = Array.isArray(opts.variables.tags)
        ? opts.variables.tags.map((t) => String(t))
        : [];

      if (title && decision) {
        const res = this.memory.upsert({
          projectId: opts.projectId,
          kind: "structural_decision",
          title,
          summary: decision,
          details: context || null,
          supersedesId:
            typeof supersedes === "string" && supersedes.startsWith("mem_") ? supersedes : null,
          tags: [...rawTags, "adr", "architecture"],
          sourceFiles: [opts.relPath],
          projectRoot: path.resolve(opts.workspaceRoot),
        });
        capturedIds.push(res.id);
      }
      return capturedIds;
    }

    if (opts.relPath.toLowerCase().endsWith(".md")) {
      return this.captureMarkdownMap(opts.workspaceRoot, opts.projectId, opts.relPath);
    }

    if (
      opts.template === "compose" ||
      path.basename(opts.relPath).toLowerCase().startsWith("docker-compose")
    ) {
      return this.captureManifest(opts.workspaceRoot, opts.projectId, opts.relPath);
    }

    return capturedIds;
  }

  captureFileUpdate(opts: {
    workspaceRoot: string;
    projectId: string;
    relPath: string;
  }): string[] {
    if (path.basename(opts.relPath).toLowerCase().endsWith(".md")) {
      return this.captureMarkdownMap(opts.workspaceRoot, opts.projectId, opts.relPath);
    }
    return this.captureManifest(opts.workspaceRoot, opts.projectId, opts.relPath);
  }

  private captureMarkdownMap(
    workspaceRoot: string,
    projectId: string,
    relPath: string
  ): string[] {
    const target = resolveSafePath(workspaceRoot, relPath);
    if (!fs.existsSync(target)) return [];

    let text: string;
    try {
      text = fs.readFileSync(target, "utf8");
    } catch {
      return [];
    }

    const headings = parseMarkdownSections(text.split(/\r?\n/))
      .slice(0, 12)
      .map((s) => s.title);
    if (headings.length === 0) return [];

    const stem = path.basename(relPath, path.extname(relPath)).toLowerCase();
    const res = this.memory.upsert({
      projectId,
      kind: "context",
      title: `Doc map: ${relPath}`,
      summary: `Secciones en ${relPath}: ${headings.join(" | ")}`,
      tags: ["docs", "markdown", stem],
      sourceFiles: [relPath],
      projectRoot: path.resolve(workspaceRoot),
    });
    return [res.id];
  }

  private captureManifest(
    workspaceRoot: string,
    projectId: string,
    relPath: string
  ): string[] {
    const target = resolveSafePath(workspaceRoot, relPath);
    if (!fs.existsSync(target)) return [];
    const name = path.basename(target).toLowerCase();

    try {
      if (
        ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"].includes(name)
      ) {
        return this.extractCompose(target, workspaceRoot, projectId, relPath);
      }
      if (name === "package.json") {
        return this.extractPackageJson(target, workspaceRoot, projectId, relPath);
      }
      if (name === "tsconfig.json" || name.startsWith(".eslintrc") || name.startsWith("eslint.config")) {
        const res = this.kb.record({
          originProjectId: projectId,
          scope: "project",
          kind: "lint_rule",
          title: `Configuración de calidad/compilación en ${relPath}`,
          solution: `Revisar reglas activas declaradas en ${relPath}.`,
          tags: ["lint", "config", name],
        });
        return [res.id];
      }
    } catch {
      return [];
    }
    return [];
  }

  private extractCompose(
    target: string,
    workspaceRoot: string,
    projectId: string,
    relPath: string
  ): string[] {
    const parsed = YAML.parse(fs.readFileSync(target, "utf8")) as Record<string, unknown> | null;
    const services = parsed?.services as Record<string, Record<string, unknown>> | undefined;
    if (!services || typeof services !== "object") return [];

    const svcSummaries: string[] = [];
    for (const [svcName, cfg] of Object.entries(services).slice(0, 10)) {
      const ports = Array.isArray(cfg?.ports) ? cfg.ports.map((p) => String(p)) : [];
      const portStr = ports.length > 0 ? ` (${ports.join(", ")})` : "";
      svcSummaries.push(`${svcName}${portStr}`);
    }
    if (svcSummaries.length === 0) return [];

    const res = this.memory.upsert({
      projectId,
      kind: "context",
      title: `Servicios en ${relPath}`,
      summary: `Servicios: ${svcSummaries.join(", ")}`,
      tags: ["docker", "compose", "infra"],
      sourceFiles: [relPath],
      projectRoot: path.resolve(workspaceRoot),
      projectStack: ["docker", "compose"],
    });
    return [res.id];
  }

  private extractPackageJson(
    target: string,
    workspaceRoot: string,
    projectId: string,
    relPath: string
  ): string[] {
    const data = JSON.parse(fs.readFileSync(target, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      scripts?: Record<string, unknown>;
    };
    const deps = { ...(data.dependencies ?? {}), ...(data.devDependencies ?? {}) };
    const detected = ["node", ...KNOWN_JS_STACK.filter((pkg) => pkg in deps)];
    const scriptPairs = Object.entries(data.scripts ?? {})
      .slice(0, 6)
      .map(([k, v]) => `${k}=${String(v)}`);

    let summary = `Stack Node/TS: ${detected.join(", ")}.`;
    if (scriptPairs.length > 0) {
      summary += ` Scripts: ${scriptPairs.join(", ")}.`;
    }

    const res = this.memory.upsert({
      projectId,
      kind: "context",
      title: "Configuración Node/TS (package.json)",
      summary,
      tags: [...detected, "scripts"],
      sourceFiles: [relPath],
      projectRoot: path.resolve(workspaceRoot),
      projectStack: detected,
    });
    return [res.id];
  }

  syncHarnessMemoryBlock(opts: {
    workspaceRoot: string;
    projectId: string;
    targetRelPath: string;
    maxItems?: number;
  }): { path: string; synced_entries: number } | null {
    const target = resolveSafePath(opts.workspaceRoot, opts.targetRelPath);
    if (!fs.existsSync(target)) return null;

    const summaryData = this.memory.getProjectSummary(opts.projectId);
    const entries = summaryData.entries
      .filter((e) =>
        ["business_decision", "structural_decision", "convention"].includes(String(e.kind))
      )
      .slice(0, opts.maxItems ?? 8);

    const lines = [HARNESS_BLOCK_START, "## Memoria Activa del Proyecto (auto-sincronizada)"];
    if (entries.length === 0) {
      lines.push("- Sin decisiones activas registradas todavía.");
    } else {
      for (const item of entries) {
        lines.push(`- **[${String(item.kind)}] ${String(item.title)}:** ${String(item.summary)}`);
      }
    }
    lines.push(HARNESS_BLOCK_END);
    const block = lines.join("\n");

    const existing = fs.readFileSync(target, "utf8");
    const pattern = new RegExp(
      `${escapeRegex(HARNESS_BLOCK_START)}[\\s\\S]*?${escapeRegex(HARNESS_BLOCK_END)}`
    );
    const updated = pattern.test(existing)
      ? existing.replace(pattern, block)
      : `${existing.trimEnd()}${existing.trim() ? "\n\n" : ""}${block}\n`;

    atomicWriteText(target, updated);
    return { path: opts.targetRelPath, synced_entries: entries.length };
  }
}
