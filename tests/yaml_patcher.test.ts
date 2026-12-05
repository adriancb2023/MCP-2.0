/** Tests for comment-preserving YAML patching, JSON patching, and schema validation. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import YAML from "yaml";
import { patchJsonFile, patchYamlFile } from "../src/docs_engine/yaml_patcher.js";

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

test("yaml patch preserves comments and validates against JSON schema", () => {
  const dir = makeTempDir("mcp2-yaml-");
  const composePath = path.join(dir, "docker-compose.yml");
  fs.writeFileSync(
    composePath,
    [
      "# Compose principal de desarrollo",
      "services:",
      "  api:",
      "    image: python:3.12-slim # imagen base",
      "    ports:",
      '      - "8000:8000"',
      "    privileged: true",
      "",
    ].join("\n"),
    "utf8"
  );

  const schemaPath = path.join(dir, "compose.schema.json");
  fs.writeFileSync(
    schemaPath,
    JSON.stringify({
      type: "object",
      required: ["services"],
      properties: {
        services: {
          type: "object",
          properties: {
            api: {
              type: "object",
              properties: {
                ports: { type: "array", items: { type: "string" } },
              },
            },
          },
        },
      },
    }),
    "utf8"
  );

  const res = patchYamlFile({
    workspaceRoot: dir,
    path: "docker-compose.yml",
    changes: [
      { action: "append", key: "services.api.ports", value: "8080:8080" },
      { action: "set", key: "services.api.environment.LOG_LEVEL", value: "info" },
      { action: "delete", key: "services.api.privileged" },
    ],
    validateSchema: "compose.schema.json",
  });
  assert.equal(res.status, "ok");

  const updated = fs.readFileSync(composePath, "utf8");
  assert.ok(updated.includes("# Compose principal de desarrollo"));
  assert.ok(updated.includes("# imagen base"));
  assert.ok(updated.includes("8080:8080"));
  assert.ok(updated.includes("LOG_LEVEL: info"));
  assert.equal(updated.includes("privileged"), false);

  assert.throws(
    () =>
      patchYamlFile({
        workspaceRoot: dir,
        path: "docker-compose.yml",
        changes: [{ action: "set", key: "services.api.ports", value: 12345 }],
        validateSchema: "compose.schema.json",
      }),
    /Schema validation failed/
  );
  assert.ok(fs.readFileSync(composePath, "utf8").includes("8080:8080"));
});

test("json patch supports merge and dry_run", () => {
  const dir = makeTempDir("mcp2-json-");
  const pkgPath = path.join(dir, "package.json");
  fs.writeFileSync(pkgPath, '{"name":"demo","scripts":{"test":"node --test"}}\n', "utf8");

  const dry = patchJsonFile({
    workspaceRoot: dir,
    path: "package.json",
    changes: [{ action: "set", key: "scripts.lint", value: "tsc --noEmit" }],
    dryRun: true,
  });
  assert.equal(dry.status, "dry_run");
  assert.equal((JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { scripts: Record<string, string> }).scripts.lint, undefined);

  const applied = patchJsonFile({
    workspaceRoot: dir,
    path: "package.json",
    changes: [
      { action: "set", key: "scripts.lint", value: "tsc --noEmit" },
      { action: "merge", key: "devDependencies", value: { typescript: "^5.9.0" } },
    ],
  });
  assert.equal(applied.status, "ok");
  const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.equal(parsed.scripts.lint, "tsc --noEmit");
  assert.equal(parsed.devDependencies.typescript, "^5.9.0");

  assert.throws(
    () =>
      patchJsonFile({
        workspaceRoot: dir,
        path: "package.json",
        changes: [{ action: "set", key: "__proto__.polluted", value: true }],
      }),
    /forbidden/i
  );
});

test("yaml and json patchers resolve dotted section titles, brackets, escaped dots, and JSON pointers safely", () => {
  const dir = makeTempDir("mcp2-dotted-");
  const reqPath = path.join(dir, "reqs.yaml");
  fs.writeFileSync(
    reqPath,
    [
      "# Documento de requisitos",
      "sections:",
      "  2. Requisitos funcionales (FR):",
      "    FR-8 — Formulario:",
      "      summary: Contacto",
      "      items:",
      "        - Validación cliente",
      "  8. Trazabilidad de decisiones:",
      "    - Respuesta: Q1=A",
      "      Decisión: Captar leads",
      "",
    ].join("\n"),
    "utf8"
  );

  const patchRes = patchYamlFile({
    workspaceRoot: dir,
    path: "reqs.yaml",
    changes: [
      {
        action: "append",
        key: "sections.8. Trazabilidad de decisiones",
        value: { Respuesta: "Q18=A", "Decisión": "Honeypot antispam" },
      },
      {
        action: "append",
        key: "sections.2. Requisitos funcionales (FR).FR-8 — Formulario.items",
        value: "Honeypot antispam",
      },
      {
        action: "set",
        key: 'sections["8. Trazabilidad de decisiones"][0].Decisión',
        value: "Captar leads cualificados",
      },
      {
        action: "set",
        key: "sections.v1\\.2.estado",
        value: "aprobado",
      },
      {
        action: "set",
        key: "/sections/2. Requisitos funcionales (FR)/FR-9 — Footer",
        value: "Pie de página editable",
      },
    ],
  });
  assert.equal(patchRes.status, "ok");

  const updatedRaw = fs.readFileSync(reqPath, "utf8");
  assert.ok(updatedRaw.includes("# Documento de requisitos"));
  const parsed = YAML.parse(updatedRaw) as {
    sections: Record<string, unknown> & {
      "2. Requisitos funcionales (FR)": Record<string, unknown>;
      "8. Trazabilidad de decisiones": Array<{ Respuesta: string; "Decisión": string }>;
      "v1.2": { estado: string };
    };
  };

  assert.equal(parsed.sections["8"], undefined);
  assert.equal(parsed.sections["8. Trazabilidad de decisiones"].length, 2);
  assert.equal(parsed.sections["8. Trazabilidad de decisiones"][0]?.["Decisión"], "Captar leads cualificados");
  assert.equal(parsed.sections["8. Trazabilidad de decisiones"][1]?.Respuesta, "Q18=A");
  assert.deepEqual(
    (parsed.sections["2. Requisitos funcionales (FR)"]["FR-8 — Formulario"] as { items: string[] }).items,
    ["Validación cliente", "Honeypot antispam"]
  );
  assert.equal(parsed.sections["2. Requisitos funcionales (FR)"]["FR-9 — Footer"], "Pie de página editable");
  assert.equal(parsed.sections["v1.2"].estado, "aprobado");

  for (const dangerous of ['sections["constructor"].x', "/sections/__proto__", "sections.prototype"]) {
    assert.throws(
      () =>
        patchYamlFile({
          workspaceRoot: dir,
          path: "reqs.yaml",
          changes: [{ action: "set", key: dangerous, value: 1 }],
        }),
      /forbidden/i
    );
  }

  const pkgPath = path.join(dir, "pkg.json");
  fs.writeFileSync(
    pkgPath,
    JSON.stringify({ scripts: { "build.prod": "tsc" } }, null, 2),
    "utf8"
  );
  patchJsonFile({
    workspaceRoot: dir,
    path: "pkg.json",
    changes: [
      { action: "set", key: "scripts.build.prod", value: "tsc --build" },
      { action: "set", key: 'scripts["lint.all"]', value: "eslint ." },
    ],
  });
  const parsedPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.equal(parsedPkg.scripts["build.prod"], "tsc --build");
  assert.equal(parsedPkg.scripts["lint.all"], "eslint .");
});
