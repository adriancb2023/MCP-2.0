/** Tests for comment-preserving YAML patching, JSON patching, and schema validation. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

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
});
