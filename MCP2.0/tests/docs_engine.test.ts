/** Tests for templates, Markdown patching, path sandboxing, export, and auto-capture. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { loadSettings } from "../src/config.js";
import { patchMarkdownSection } from "../src/docs_engine/md_patcher.js";
import { TemplateEngine } from "../src/docs_engine/templates.js";
import { AutoCapture } from "../src/memory_engine/auto_capture.js";
import { CodeKnowledgeBase } from "../src/memory_engine/code_kb.js";
import { Database } from "../src/memory_engine/db.js";
import { MemoryExporter } from "../src/memory_engine/exporter.js";
import { MemoryStore } from "../src/memory_engine/memory_store.js";
import { resolveSafePath } from "../src/security.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("path sandboxing rejects escapes outside workspace", () => {
  const dir = makeTempDir("mcp2-sec-");
  assert.throws(() => resolveSafePath(dir, "../outside.md"), /escapes workspace/);
});

test("markdown section patcher ignores headings inside code fences", () => {
  const dir = makeTempDir("mcp2-md-");
  const readmePath = path.join(dir, "README.md");
  fs.writeFileSync(
    readmePath,
    [
      "# Proyecto Demo",
      "",
      "## Instalación",
      "",
      "```bash",
      "# Notas internas no son heading",
      "npm install",
      "```",
      "",
      "## Uso",
      "",
      "Texto antiguo.",
      "",
    ].join("\n"),
    "utf8"
  );

  patchMarkdownSection({
    workspaceRoot: dir,
    path: "README.md",
    section: "Notas internas no son heading",
    content: "Sección nueva al final.",
    mode: "upsert",
  });

  const textAfterUpsert = fs.readFileSync(readmePath, "utf8");
  assert.ok(textAfterUpsert.includes("## Notas internas no son heading"));
  assert.ok(textAfterUpsert.includes("# Notas internas no son heading"));

  patchMarkdownSection({
    workspaceRoot: dir,
    path: "README.md",
    section: "Uso",
    content: "Ejecutar `npx mcp2-server`.",
    mode: "replace",
  });

  const updated = fs.readFileSync(readmePath, "utf8");
  assert.equal(updated.includes("Texto antiguo."), false);
  assert.ok(updated.includes("Ejecutar `npx mcp2-server`."));
});

test("template create triggers auto-capture, export, and idempotent harness sync", () => {
  const dir = makeTempDir("mcp2-doc-");
  const settings = loadSettings({ dbPath: path.join(dir, "knowledge.db"), workspace: dir });
  const db = new Database(settings.dbPath);

  try {
    const mem = new MemoryStore(db);
    const kb = new CodeKnowledgeBase(db);
    const templates = new TemplateEngine(settings.templatesDir);
    const exporter = new MemoryExporter(db, templates);
    const capture = new AutoCapture(mem, kb);

    const varsAdr = {
      number: "0001",
      title: "Usar node:sqlite nativo para memoria local",
      context: "Evitar dependencias C++ nativas al empaquetar en npm.",
      decision: "Usar node:sqlite WAL + FTS5 incluido en Node >=22.5.",
      consequences: ["Instalación npm sin node-gyp"],
      tags: ["sqlite", "node"],
    };

    const res = templates.createFile({
      workspaceRoot: dir,
      path: "docs/adr/0001-sqlite.md",
      template: "adr",
      vars: varsAdr,
    });
    assert.equal(res.status, "ok");

    const captured = capture.captureDocCreate({
      workspaceRoot: dir,
      projectId: "demo-proj",
      relPath: String(res.path),
      template: "adr",
      variables: varsAdr,
    });
    assert.equal(captured.length, 1);
    const saved = mem.get(captured[0]!);
    assert.equal(saved?.kind, "structural_decision");
    assert.equal(saved?.title, "Usar node:sqlite nativo para memoria local");

    const exported = exporter.exportDocs({
      workspaceRoot: dir,
      path: "docs/DECISIONS.md",
      dataset: "decisions",
      projectId: "demo-proj",
    });
    assert.equal(exported.count, 1);
    assert.ok(
      fs.readFileSync(path.join(dir, "docs/DECISIONS.md"), "utf8").includes("node:sqlite")
    );

    const agentsPath = path.join(dir, "AGENTS.md");
    fs.writeFileSync(agentsPath, "# AGENTS.md\n\nRegla manual del usuario.\n", "utf8");
    capture.syncHarnessMemoryBlock({
      workspaceRoot: dir,
      projectId: "demo-proj",
      targetRelPath: "AGENTS.md",
    });
    capture.syncHarnessMemoryBlock({
      workspaceRoot: dir,
      projectId: "demo-proj",
      targetRelPath: "AGENTS.md",
    });

    const agentsText = fs.readFileSync(agentsPath, "utf8");
    assert.equal(agentsText.match(/<!-- mcp2:memory:start -->/g)?.length ?? 0, 1);
    assert.ok(agentsText.includes("Regla manual del usuario."));
  } finally {
    db.close();
  }
});
