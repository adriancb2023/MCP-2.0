/** Tests for templates, Markdown patching, path sandboxing, export, and auto-capture. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import YAML from "yaml";

import { loadSettings } from "../src/config.js";
import { patchMarkdownSection } from "../src/docs_engine/md_patcher.js";
import { markdownToYaml, patchYamlFromMarkdownSection } from "../src/docs_engine/md_to_yaml.js";
import { TemplateEngine } from "../src/docs_engine/templates.js";
import { AutoCapture } from "../src/memory_engine/auto_capture.js";
import { CodeKnowledgeBase } from "../src/memory_engine/code_kb.js";
import { Database } from "../src/memory_engine/db.js";
import { MemoryExporter } from "../src/memory_engine/exporter.js";
import { HybridSearchEngine } from "../src/memory_engine/hybrid_search.js";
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
      path: "docs/adr/0001-sqlite.yaml",
      template: "adr",
      vars: varsAdr,
    });
    assert.equal(res.status, "ok");

    const parsedAdr = YAML.parse(
      fs.readFileSync(path.join(dir, "docs/adr/0001-sqlite.yaml"), "utf8")
    ) as { kind: string; title: string; decision: string };
    assert.equal(parsedAdr.kind, "adr");
    assert.equal(parsedAdr.title, "Usar node:sqlite nativo para memoria local");

    // .md target keeps Markdown output cleanly (rendering ADR template as clean .md)
    const mdRes = templates.createFile({
      workspaceRoot: dir,
      path: "docs/adr/0002-md-doc.md",
      template: "adr",
      vars: varsAdr,
    });
    assert.equal(mdRes.path, "docs/adr/0002-md-doc.md");
    assert.equal(mdRes.converted_from, undefined);
    const mdAdrText = fs.readFileSync(path.join(dir, "docs/adr/0002-md-doc.md"), "utf8");
    assert.ok(mdAdrText.includes("# ADR 0001: Usar node:sqlite nativo para memoria local"));
    assert.ok(mdAdrText.includes("## Decision"));

    // .json target still converts cleanly to .yaml so only .yaml/.yml/.md exist on disk
    const jsonConvRes = templates.createFile({
      workspaceRoot: dir,
      path: "docs/cfg/service.json",
      content: '{"port":8080}',
    });
    assert.equal(jsonConvRes.path, "docs/cfg/service.yaml");
    assert.equal(jsonConvRes.converted_from, "docs/cfg/service.json");
    assert.equal(fs.existsSync(path.join(dir, "docs/cfg/service.json")), false);
    assert.equal(
      (YAML.parse(fs.readFileSync(path.join(dir, "docs/cfg/service.yaml"), "utf8")) as { port: number }).port,
      8080
    );

    // Direct markdownToYaml converts frontmatter, nested headings, tables, code fences, and lists cleanly
    const rawMdYaml = markdownToYaml(
      "---\ntags: [api, security]\n---\n# Auth Spec\n\n## Rules\n### JWT\n- Use JWT\n\n## Matrix\n| Role | Access |\n|---|---|\n| admin | full |\n\n## Code\n```bash\n# ignore heading in fence\nnpm test\n```\n"
    );
    const parsedMdYaml = YAML.parse(rawMdYaml) as {
      title: string;
      tags: string[];
      sections: {
        Rules: { JWT: string[] };
        Matrix: Array<{ Role: string; Access: string }>;
        Code: string;
      };
    };
    assert.equal(parsedMdYaml.title, "Auth Spec");
    assert.deepEqual(parsedMdYaml.tags, ["api", "security"]);
    assert.deepEqual(parsedMdYaml.sections.Rules.JWT, ["Use JWT"]);
    assert.deepEqual(parsedMdYaml.sections.Matrix, [{ Role: "admin", Access: "full" }]);
    assert.ok(parsedMdYaml.sections.Code.includes("# ignore heading in fence"));

    // Arbitrary source-code extensions (.ts) are still rejected
    assert.throws(
      () =>
        templates.createFile({
          workspaceRoot: dir,
          path: "src/index.ts",
          template: "adr",
          vars: varsAdr,
        }),
      /YAML\+Markdown/
    );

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

    // Exporting to .md writes clean Markdown directly; exporting to .yaml writes structured YAML
    const exportedMd = exporter.exportDocs({
      workspaceRoot: dir,
      path: "docs/DECISIONS.md",
      dataset: "decisions",
      projectId: "demo-proj",
      fmt: "md",
    });
    assert.equal(exportedMd.count, 1);
    assert.equal(exportedMd.path, "docs/DECISIONS.md");
    assert.equal(exportedMd.converted_from, undefined);
    const mdExportText = fs.readFileSync(path.join(dir, "docs/DECISIONS.md"), "utf8");
    assert.ok(mdExportText.includes("node:sqlite"));

    const exportedYaml = exporter.exportDocs({
      workspaceRoot: dir,
      path: "docs/DECISIONS.yaml",
      dataset: "decisions",
      projectId: "demo-proj",
      fmt: "yaml",
    });
    assert.equal(exportedYaml.count, 1);
    assert.equal(exportedYaml.path, "docs/DECISIONS.yaml");
    const parsedExport = YAML.parse(
      fs.readFileSync(path.join(dir, "docs/DECISIONS.yaml"), "utf8")
    ) as { kind: string; total: number; entries: Array<{ title: string }> };
    assert.equal(parsedExport.kind, "decisions_export");
    assert.equal(parsedExport.total, 1);
    assert.ok(String(parsedExport.entries[0]?.title).includes("node:sqlite"));

    assert.throws(
      () =>
        exporter.exportDocs({
          workspaceRoot: dir,
          path: "docs/DECISIONS.yaml",
          dataset: "decisions",
          fmt: "xml",
        }),
      /YAML\+Markdown/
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

test("patchYamlFromMarkdownSection appends lists/tables safely and targets nested subsections", () => {
  const dir = makeTempDir("mcp2-md-sec-");
  const yamlPath = path.join(dir, "requirements.yaml");
  fs.writeFileSync(
    yamlPath,
    markdownToYaml(
      [
        "# Requirements Demo",
        "",
        "## 2. Requisitos funcionales (FR)",
        "### FR-1 — Hero / cabecera",
        "Texto inicial del hero.",
        "### FR-8 — Formulario de contacto",
        "Formulario de contacto.",
        "- Validación cliente.",
        "",
        "## 7. Fuera de alcance",
        "- Backend propio.",
        "",
        "## 8. Trazabilidad de decisiones",
        "| Respuesta | Decisión |",
        "|---|---|",
        "| Q1=A | Captar leads |",
        "",
      ].join("\n")
    ),
    "utf8"
  );

  // 1. Append bullet item to an existing YAML list
  patchYamlFromMarkdownSection({
    workspaceRoot: dir,
    yamlPath: "requirements.yaml",
    section: "7. Fuera de alcance",
    mode: "append",
    content: "- Venta B2B al por mayor.",
  });

  // 2. Append both full Markdown table and headerless row to existing table array
  patchYamlFromMarkdownSection({
    workspaceRoot: dir,
    yamlPath: "requirements.yaml",
    section: "8. Trazabilidad de decisiones",
    mode: "append",
    content: "| Respuesta | Decisión |\n|---|---|\n| Q18=A | Honeypot antispam |",
  });
  patchYamlFromMarkdownSection({
    workspaceRoot: dir,
    yamlPath: "requirements.yaml",
    section: "8. Trazabilidad de decisiones",
    mode: "append",
    content: "| Q19=B | Sin venta B2B |",
  });

  // 3. Append bullet to nested subsection ### FR-8 (must update inside FR map, not duplicate at root)
  patchYamlFromMarkdownSection({
    workspaceRoot: dir,
    yamlPath: "requirements.yaml",
    section: "FR-8 — Formulario de contacto",
    mode: "append",
    content: "- Protección honeypot antispam.",
  });

  // 4. Append bullets to scalar subsection ### FR-1 (promotes to { summary, items })
  patchYamlFromMarkdownSection({
    workspaceRoot: dir,
    yamlPath: "requirements.yaml",
    section: "FR-1 — Hero / cabecera",
    mode: "append",
    content: "- CTA principal visible.",
  });

  // 5. Create new nested subsection with subheading or "Parent > Child" and delete via "Parent > Child"
  patchYamlFromMarkdownSection({
    workspaceRoot: dir,
    yamlPath: "requirements.yaml",
    section: "2. Requisitos funcionales (FR) > FR-10 — Temporal",
    mode: "upsert",
    content: "Sección temporal.",
  });

  let parsed = YAML.parse(fs.readFileSync(yamlPath, "utf8")) as {
    sections: Record<string, unknown> & {
      "2. Requisitos funcionales (FR)": Record<string, unknown>;
      "7. Fuera de alcance": string[];
      "8. Trazabilidad de decisiones": Array<{ Respuesta: string; "Decisión": string }>;
    };
  };

  assert.deepEqual(parsed.sections["7. Fuera de alcance"], [
    "Backend propio.",
    "Venta B2B al por mayor.",
  ]);
  assert.deepEqual(parsed.sections["8. Trazabilidad de decisiones"], [
    { Respuesta: "Q1=A", "Decisión": "Captar leads" },
    { Respuesta: "Q18=A", "Decisión": "Honeypot antispam" },
    { Respuesta: "Q19=B", "Decisión": "Sin venta B2B" },
  ]);
  assert.equal(parsed.sections["FR-8 — Formulario de contacto"], undefined);
  assert.deepEqual(
    parsed.sections["2. Requisitos funcionales (FR)"]["FR-8 — Formulario de contacto"],
    {
      summary: "Formulario de contacto.",
      items: ["Validación cliente.", "Protección honeypot antispam."],
    }
  );
  assert.deepEqual(
    parsed.sections["2. Requisitos funcionales (FR)"]["FR-1 — Hero / cabecera"],
    {
      summary: "Texto inicial del hero.",
      items: ["CTA principal visible."],
    }
  );
  assert.equal(
    parsed.sections["2. Requisitos funcionales (FR)"]["FR-10 — Temporal"],
    "Sección temporal."
  );

  patchYamlFromMarkdownSection({
    workspaceRoot: dir,
    yamlPath: "requirements.yaml",
    section: "2. Requisitos funcionales (FR) > FR-10 — Temporal",
    mode: "delete",
    content: "",
  });
  parsed = YAML.parse(fs.readFileSync(yamlPath, "utf8")) as typeof parsed;
  assert.equal(parsed.sections["2. Requisitos funcionales (FR)"]["FR-10 — Temporal"], undefined);
});

test("auto_capture indexes deep headings and body excerpts into SQLite FTS details without bloating compact search", () => {
  const dir = makeTempDir("mcp2-cap-deep-");
  const settings = loadSettings({ dbPath: path.join(dir, "knowledge.db"), workspace: dir });
  const db = new Database(settings.dbPath);

  try {
    const mem = new MemoryStore(db);
    const kb = new CodeKnowledgeBase(db);
    const capture = new AutoCapture(mem, kb);
    const search = new HybridSearchEngine(db);

    const mdLines = [
      "# Requirements Bike Shop",
      "",
      "## 2. Requisitos funcionales",
      ...Array.from({ length: 12 }, (_, idx) => `### FR-${idx + 1}\nDetalle funcional ${idx + 1}.`),
      "- Envío mediante Formspree.",
      "",
      "## 8. Trazabilidad de decisiones",
      "| Respuesta | Decisión |",
      "|---|---|",
      "| Q14=B | Objetivo Lighthouse >= 90 |",
      "",
    ];
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "docs/reqs.md"), mdLines.join("\n"), "utf8");

    const ids = capture.captureFileUpdate({
      workspaceRoot: dir,
      projectId: "bike-proj",
      relPath: "docs/reqs.md",
    });
    assert.equal(ids.length, 1);

    const compactRes = search.search({
      target: "memory",
      projectId: "bike-proj",
      query: "Trazabilidad",
      detailLevel: "compact",
    });
    assert.equal(compactRes.total, 1);
    assert.ok(String(compactRes.hits[0]?.summary).length <= 260);
    assert.equal(compactRes.hits[0]?.details, undefined);

    const keywordRes = search.search({
      target: "memory",
      projectId: "bike-proj",
      query: "Formspree",
      detailLevel: "full",
    });
    assert.equal(keywordRes.total, 1);
    assert.ok(String(keywordRes.hits[0]?.details).includes("8. Trazabilidad de decisiones"));
    assert.ok(String(keywordRes.hits[0]?.details).includes("Formspree"));
  } finally {
    db.close();
  }
});
