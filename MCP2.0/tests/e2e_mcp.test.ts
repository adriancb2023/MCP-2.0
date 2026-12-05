/** End-to-end tests running the compiled Node MCP 2.0 server over stdio across restarts. */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";

import { loadSettings } from "../src/config.js";
import { createContext, createMcpServer } from "../src/server.js";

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

test("e2e stdio server supports MCP 2.0 tools, resources, skills, and persistence across restarts", async () => {
  const dir = makeTempDir("mcp2-e2e-");
  const ws = path.join(dir, "workspace");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify({ name: "e2e-proj", dependencies: { zod: "^4.2.0" } }),
    "utf8"
  );
  fs.writeFileSync(path.join(ws, "config.yml"), "# Config base\napp:\n  port: 8000\n", "utf8");

  const dbPath = path.join(dir, "global_knowledge.db");
  const settings = loadSettings({ dbPath, workspace: ws });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");

  const makeTransport = () =>
    new StdioClientTransport({
      command: process.execPath,
      args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
    });

  // Phase 1: connect, inspect tools/resources/skills, and execute batch
  const client1 = new Client({ name: "e2e-test-client", version: "0.1.0" });
  const transport1 = makeTransport();
  await client1.connect(transport1);

  try {
    const toolsRes = await client1.listTools();
    const toolNames = toolsRes.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ["execute", "search"]);

    const resourcesRes = await client1.listResources();
    const uris = new Set(resourcesRes.resources.map((r) => String(r.uri)));
    assert.ok(uris.has("memory://index"));
    assert.ok(uris.has("templates://catalog"));
    assert.ok(uris.has("skill://mcp2-core/SKILL.md"));

    const skillRead = await client1.readResource({ uri: "skill://mcp2-core/SKILL.md" });
    const skillContent = skillRead.contents[0] as { text?: string };
    assert.ok(String(skillContent.text).includes("mcp2-core"));

    const execRes = await client1.callTool({
      name: "execute",
      arguments: {
        ops: [
          { op: "workspace.bootstrap", harness: "cursor" },
          {
            op: "doc.create",
            template: "adr",
            path: "docs/adr/0001-auth.md",
            vars: {
              title: "Tokens stateless JWT",
              context: "Escalado horizontal sin sesiones.",
              decision: "Usar JWT cortos con rotación.",
              tags: ["auth", "jwt"],
            },
          },
          {
            op: "yaml.patch",
            path: "config.yml",
            changes: [{ action: "set", key: "app.port", value: 9090 }],
          },
          {
            op: "knowledge.record",
            kind: "antipattern",
            language: "typescript",
            title: "Usar JSON.parse sin validar con Zod",
            solution: "Validar payloads externos con schema Zod antes de operar.",
            tags: ["typescript", "antipattern"],
          },
          {
            op: "knowledge.reindex_embeddings",
            provider: "tfidf",
            wait: true,
          },
        ],
      },
    });

    const textBlock = execRes.content[0] as { text?: string };
    const execPayload = JSON.parse(String(textBlock.text)) as {
      results: Array<Record<string, unknown>>;
    };
    assert.equal(execPayload.results.length, 5);
    assert.ok(Number(execPayload.results[4]?.indexed ?? 0) >= 2);
  } finally {
    await client1.close();
  }

  assert.ok(fs.existsSync(path.join(ws, "docs", "adr", "0001-auth.md")));
  const yamlText = fs.readFileSync(path.join(ws, "config.yml"), "utf8");
  assert.ok(yamlText.includes("# Config base"));
  assert.ok(yamlText.includes("9090"));
  assert.ok(fs.existsSync(path.join(ws, ".cursor", "rules", "mcp2-memory.mdc")));

  // Phase 2: fresh server process reads persisted SQLite memory and code knowledge
  const client2 = new Client({ name: "e2e-test-client-2", version: "0.1.0" });
  const transport2 = makeTransport();
  await client2.connect(transport2);

  try {
    const searchMem = await client2.callTool({
      name: "search",
      arguments: { target: "all", query: "stateless JWT", limit: 5 },
    });
    const memPayload = JSON.parse(String((searchMem.content[0] as { text?: string }).text)) as {
      total: number;
      hits: Array<{ title: string }>;
    };
    assert.ok(memPayload.total >= 1);
    assert.ok(memPayload.hits.some((h) => h.title.includes("JWT")));

    const searchKb = await client2.callTool({
      name: "search",
      arguments: {
        target: "code_knowledge",
        query: "JSON.parse Zod",
        language: "typescript",
      },
    });
    const kbPayload = JSON.parse(String((searchKb.content[0] as { text?: string }).text)) as {
      total: number;
      hits: Array<{ kind: string }>;
    };
    assert.equal(kbPayload.total, 1);
    assert.equal(kbPayload.hits[0]?.kind, "antipattern");
  } finally {
    await client2.close();
  }
});

test("e2e stateless streamable-http negotiates MCP 2.0 (2026-07-28) with skills extension", async () => {
  const dir = makeTempDir("mcp2-http-");
  const ws = path.join(dir, "workspace");
  fs.mkdirSync(ws, { recursive: true });
  const dbPath = path.join(dir, "knowledge.db");

  const ctx = await createContext({ dbPath, workspace: ws });
  const mcpHandler = createMcpHandler(() => createMcpServer(ctx));
  const nodeHandler = toNodeHandler(mcpHandler);

  const server = http.createServer((req, res) => {
    void nodeHandler(req, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = new URL(`http://127.0.0.1:${addr.port}/mcp`);

  const client = new Client(
    { name: "http-e2e-client", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } }
  );
  const transport = new StreamableHTTPClientTransport(url);

  try {
    await client.connect(transport);
    assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
    const caps = client.getServerCapabilities() as Record<string, unknown> | undefined;
    assert.ok(caps && "extensions" in caps);

    const tplRes = await client.callTool({
      name: "search",
      arguments: { target: "templates", query: "adr" },
    });
    const payload = JSON.parse(String((tplRes.content[0] as { text?: string }).text)) as {
      templates: Array<{ template: string }>;
    };
    assert.ok(payload.templates.some((t) => t.template === "adr"));
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    ctx.db.close();
  }
});

test("e2e onboarding detects read-only harness, surfaces workspace templates, and resolves @docs/", async () => {
  const dir = makeTempDir("mcp2-onboard-");
  const ws = path.join(dir, "aidlc-proj");
  fs.mkdirSync(path.join(ws, ".aidlc-orchestrator", "templates"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".aidlc-env"), "AIDLC_DEFAULT_MODEL=default\n", "utf8");
  fs.writeFileSync(
    path.join(ws, ".aidlc-orchestrator", "templates", "feature-spec.md"),
    "# Spec: {{title}}\n",
    "utf8"
  );

  const dbPath = path.join(dir, "knowledge.db");
  const settings = loadSettings({ dbPath, workspace: ws });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");

  const client = new Client({ name: "onboard-client", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });

  await client.connect(transport);
  try {
    // 1. First search triggers onboarding and surfaces workspace templates
    const firstSearch = await client.callTool({
      name: "search",
      arguments: { target: "templates" },
    });
    const firstPayload = JSON.parse(String((firstSearch.content[0] as { text?: string }).text)) as {
      templates: Array<{ template: string }>;
      onboarding?: { needs_setup: boolean; detected_harness: string };
    };
    assert.equal(firstPayload.onboarding?.needs_setup, true);
    assert.equal(firstPayload.onboarding?.detected_harness, "aidlc");
    assert.ok(firstPayload.templates.some((t) => t.template === "feature-spec.md"));

    // 2. Configure workspace preferences and create a file under @docs/
    const configRes = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "workspace.configure",
            docs_dir: "aidlc-docs",
            managed_extensions: [".md", ".yaml"],
            auto_capture: true,
          },
          {
            op: "doc.create",
            template: "feature-spec.md",
            path: "@docs/01-landing.md",
            vars: { title: "Landing Page" },
          },
        ],
      },
    });
    const configPayload = JSON.parse(String((configRes.content[0] as { text?: string }).text)) as {
      onboarding?: unknown;
      results: Array<{ path?: string }>;
    };
    assert.equal(configPayload.onboarding, undefined);
    assert.equal(configPayload.results[1]?.path, "aidlc-docs/01-landing.md");
    assert.ok(fs.existsSync(path.join(ws, "aidlc-docs", "01-landing.md")));
    assert.ok(
      fs.readFileSync(path.join(ws, "aidlc-docs", "01-landing.md"), "utf8").includes("# Spec: Landing Page")
    );

    // 3. Subsequent searches no longer emit onboarding
    const secondSearch = await client.callTool({
      name: "search",
      arguments: { target: "memory", query: "Landing" },
    });
    const secondPayload = JSON.parse(String((secondSearch.content[0] as { text?: string }).text)) as {
      onboarding?: unknown;
    };
    assert.equal(secondPayload.onboarding, undefined);
  } finally {
    await client.close();
  }
});
