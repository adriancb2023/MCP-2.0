/** End-to-end tests running the compiled Node MCP 2.0 server over stdio across restarts. */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "node:test";
import YAML from "yaml";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

import { deriveProjectId, loadSettings } from "../src/config.js";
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
            path: "docs/adr/0001-auth.yaml",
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

  assert.ok(fs.existsSync(path.join(ws, "docs", "adr", "0001-auth.yaml")));
  const parsedAuthAdr = YAML.parse(
    fs.readFileSync(path.join(ws, "docs", "adr", "0001-auth.yaml"), "utf8")
  ) as { kind: string; title: string };
  assert.equal(parsedAuthAdr.kind, "adr");
  assert.equal(parsedAuthAdr.title, "Tokens stateless JWT");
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
    "# Spec: {{title}}\n\n## Alcance\n- Responsive\n- Fast\n",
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
    // 1. First search triggers onboarding and surfaces workspace templates (.md legacy noted)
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

    // 2. Agent keeps @docs/01-landing.md as clean Markdown and creates structured @docs/02-adr.yaml
    const configRes = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "workspace.configure",
            docs_dir: "aidlc-docs",
            managed_extensions: [".yaml", ".yml", ".md"],
            auto_capture: true,
          },
          {
            op: "doc.create",
            template: "feature-spec.md",
            path: "@docs/01-landing.md",
            vars: { title: "Landing Page" },
          },
          {
            op: "doc.create",
            template: "adr",
            path: "@docs/02-adr.yaml",
            vars: { title: "Landing ADR", context: "Greenfield", decision: "Use Astro" },
          },
        ],
      },
    });
    const configPayload = JSON.parse(String((configRes.content[0] as { text?: string }).text)) as {
      onboarding?: unknown;
      results: Array<{ path?: string; converted_from?: string }>;
    };
    assert.equal(configPayload.onboarding, undefined);
    assert.equal(configPayload.results[1]?.path, "aidlc-docs/01-landing.md");
    assert.equal(configPayload.results[1]?.converted_from, undefined);
    assert.equal(fs.existsSync(path.join(ws, "aidlc-docs", "01-landing.yaml")), false);
    const mdLanding = fs.readFileSync(path.join(ws, "aidlc-docs", "01-landing.md"), "utf8");
    assert.ok(mdLanding.includes("# Spec: Landing Page"));
    assert.ok(mdLanding.includes("## Alcance"));
    assert.ok(mdLanding.includes("- Responsive"));

    assert.equal(configPayload.results[2]?.path, "aidlc-docs/02-adr.yaml");
    const parsedAdr = YAML.parse(
      fs.readFileSync(path.join(ws, "aidlc-docs", "02-adr.yaml"), "utf8")
    ) as { title: string; decision: string };
    assert.equal(parsedAdr.title, "Landing ADR");
    assert.equal(parsedAdr.decision, "Use Astro");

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

test("e2e universal client compatibility: clean tool schemas, prompts, annotations, and dynamic MCP roots", async () => {
  const dir = makeTempDir("mcp2-roots-");
  const repoA = path.join(dir, "repo-alpha");
  const repoB = path.join(dir, "repo-beta");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.writeFileSync(path.join(repoA, "package.json"), '{"name":"repo-alpha"}', "utf8");
  fs.writeFileSync(path.join(repoB, "package.json"), '{"name":"repo-beta"}', "utf8");

  const dbPath = path.join(dir, "global.db");
  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");

  let activeRoots = [{ uri: pathToFileURL(repoA).href, name: "repo-alpha" }];

  // Spawn without --workspace or MCP2_DEFAULT_WORKSPACE (simulating global client install)
  const client = new Client(
    { name: "universal-ide-client", version: "1.0.0" },
    { capabilities: { roots: { listChanged: true } } }
  );
  client.setRequestHandler("roots/list", async () => ({ roots: activeRoots }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath],
    cwd: os.homedir(),
  });

  await client.connect(transport);
  try {
    // 1. Verify strict schema compatibility (no propertyNames, no nullable union arrays)
    const toolsRes = await client.listTools();
    const toolsJson = JSON.stringify(toolsRes.tools);
    assert.ok(!toolsJson.includes('"propertyNames"'), "execute ops must not emit propertyNames");
    assert.ok(!toolsJson.includes('"null"'), "optional fields must not emit null type unions");

    const searchTool = toolsRes.tools.find((t) => t.name === "search");
    assert.equal(searchTool?.annotations?.readOnlyHint, true);

    // 2. Verify prompts exist
    const promptsRes = await client.listPrompts();
    const promptNames = new Set(promptsRes.prompts.map((p) => p.name));
    for (const expected of ["context", "setup", "save", "doc"]) {
      assert.ok(promptNames.has(expected), `Expected prompt ${expected}`);
    }
    const promptMsg = await client.getPrompt({ name: "context", arguments: { topic: "auth" } });
    assert.ok(String((promptMsg.messages[0]?.content as { text?: string })?.text).includes("auth"));

    // 3. Verify search resolves repoA via MCP roots and tolerates explicit null args
    const firstSearch = await client.callTool({
      name: "search",
      arguments: { target: "all", query: "alpha", project_id: null },
    });
    const firstPayload = JSON.parse(String((firstSearch.content[0] as { text?: string }).text)) as {
      active_project_id: string;
      workspace_source: string;
    };
    assert.equal(firstPayload.active_project_id, deriveProjectId(repoA));
    assert.equal(firstPayload.workspace_source, "mcp_roots");

    // 4. Switch workspace root dynamically via roots/list_changed and verify execute writes into repoB
    activeRoots = [{ uri: pathToFileURL(repoB).href, name: "repo-beta" }];
    await client.notification({ method: "notifications/roots/list_changed" });

    const execRes = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "doc.create",
            template: "adr",
            path: "@docs/0001-beta.yaml",
            vars: { title: "Beta ADR", context: "Test roots switch", decision: "Use roots" },
          },
        ],
      },
    });
    const execPayload = JSON.parse(String((execRes.content[0] as { text?: string }).text)) as {
      project_id: string;
      workspace_source: string;
    };
    assert.equal(execPayload.project_id, deriveProjectId(repoB));
    assert.equal(execPayload.workspace_source, "mcp_roots");
    assert.ok(fs.existsSync(path.join(repoB, "docs", "0001-beta.yaml")));
  } finally {
    await client.close();
  }
});

test("e2e unbound global client (Claude Desktop mode): does not pollute DB with homedir and supports global memory", async () => {
  const dir = makeTempDir("mcp2-unbound-");
  const dbPath = path.join(dir, "global.db");
  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");

  const client = new Client({ name: "claude-desktop-sim", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath],
    cwd: os.homedir(),
  });

  await client.connect(transport);
  try {
    // 1. Search without workspace returns unbound status & zero fake projects
    const searchRes = await client.callTool({
      name: "search",
      arguments: { target: "projects" },
    });
    const projPayload = JSON.parse(String((searchRes.content[0] as { text?: string }).text)) as {
      projects: unknown[];
      active_workspace: string | null;
      workspace_source: string;
    };
    assert.equal(projPayload.projects.length, 0);
    assert.equal(projPayload.active_workspace, null);
    assert.equal(projPayload.workspace_source, "unbound");

    // 2. Global memory + knowledge.record succeed without a workspace
    const saveGlobal = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "knowledge.record",
            kind: "error_fix",
            scope: "global",
            language: "typescript",
            title: "Avoid System32 fake workspace",
            solution: "Treat launcher cwd as unbound unless roots or workspace_root are provided.",
          },
        ],
      },
    });
    assert.notEqual(saveGlobal.isError, true);

    // 3. File creation without workspace_root fails cleanly instead of writing into os.homedir()
    const failDoc = await client.callTool({
      name: "execute",
      arguments: {
        ops: [{ op: "doc.create", template: "adr", path: "0001-bad.yaml", vars: { title: "Bad" } }],
      },
    });
    assert.equal(failDoc.isError, true);
    assert.ok(String((failDoc.content[0] as { text?: string }).text).includes("workspace_root"));
  } finally {
    await client.close();
  }
});

test("e2e YAML + Markdown mode keeps .yaml/.yml/.md, converts .mdc/.json -> .yaml, and blocks disallowed/protected targets", async () => {
  const dir = makeTempDir("mcp2-policy-");
  const ws = path.join(dir, "cursor-proj");
  fs.mkdirSync(path.join(ws, ".cursor", "rules"), { recursive: true });
  fs.writeFileSync(path.join(ws, "package.json"), '{"name":"cursor-proj"}', "utf8");

  const dbPath = path.join(dir, "global.db");
  const settings = loadSettings({ dbPath, workspace: ws });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");

  const client = new Client({ name: "cursor-client", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath, "--workspace", ws],
  });

  await client.connect(transport);
  try {
    // 1. Inspect detected Cursor policy & templates
    const policyRes = await client.callTool({
      name: "search",
      arguments: { target: "policy" },
    });
    const policyPayload = JSON.parse(String((policyRes.content[0] as { text?: string }).text)) as {
      file_policy: { harness_profile: string; managed_extensions: string[]; blocked_extensions: string[] };
      recommended_templates: string[];
    };
    assert.equal(policyPayload.file_policy.harness_profile, "cursor");
    assert.deepEqual(policyPayload.file_policy.managed_extensions, [".yaml", ".yml", ".md"]);
    assert.deepEqual(policyPayload.file_policy.blocked_extensions, []);
    assert.ok(policyPayload.recommended_templates.includes("cursor-rule"));

    // 2. Configure policy: allow .yaml and .md under docs/ or .cursor/rules/, block .yml
    //    AND auto-convert .mdc/.json agent inputs into .yaml
    const cfgRes = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "workspace.configure",
            harness_profile: "cursor",
            docs_dir: "docs",
            managed_extensions: [".yaml", ".md"],
            blocked_extensions: [".yml"],
            allowed_paths: ["docs/**", ".cursor/rules/**"],
            sync_rules: true,
            sync_harness: "cursor",
          },
          {
            op: "doc.create",
            template: "cursor-rule",
            path: ".cursor/rules/typescript.mdc",
            vars: {
              description: "Reglas TS estrictas",
              globs: "*.ts, *.tsx",
              always_apply: false,
              rules: ["Validar entradas con Zod", "Evitar any implícito"],
            },
          },
          {
            op: "doc.create",
            path: "docs/0001-raw.md",
            content: "# Auth Spec\n\n## Reglas\n- Usar JWT\n- Validar Zod\n",
          },
          {
            op: "md.section",
            path: "docs/GUIDE.md",
            section: "Auth",
            content: "- Tokens cortos",
          },
          {
            op: "md.section",
            path: "docs/SPEC.yaml",
            section: "Auth",
            content: "- Tokens cortos",
          },
          {
            op: "json.patch",
            path: "docs/config.json",
            changes: [{ action: "set", key: "port", value: 8080 }],
          },
        ],
      },
    });
    assert.notEqual(cfgRes.isError, true);
    const cfgPayload = JSON.parse(String((cfgRes.content[0] as { text?: string }).text)) as {
      results: Array<{ path?: string; converted_from?: string }>;
    };

    // Rule .mdc -> .yaml
    assert.equal(cfgPayload.results[1]?.path, ".cursor/rules/typescript.yaml");
    assert.equal(cfgPayload.results[1]?.converted_from, ".cursor/rules/typescript.mdc");
    assert.equal(fs.existsSync(path.join(ws, ".cursor", "rules", "typescript.mdc")), false);
    const parsedRule = YAML.parse(
      fs.readFileSync(path.join(ws, ".cursor", "rules", "typescript.yaml"), "utf8")
    ) as { kind: string; globs: string };
    assert.equal(parsedRule.kind, "cursor_rule");
    assert.equal(parsedRule.globs, "*.ts, *.tsx");

    // Raw Markdown doc.create stays .md directly
    assert.equal(cfgPayload.results[2]?.path, "docs/0001-raw.md");
    assert.equal(cfgPayload.results[2]?.converted_from, undefined);
    assert.equal(fs.existsSync(path.join(ws, "docs", "0001-raw.yaml")), false);
    const rawMdText = fs.readFileSync(path.join(ws, "docs", "0001-raw.md"), "utf8");
    assert.ok(rawMdText.includes("# Auth Spec"));
    assert.ok(rawMdText.includes("- Usar JWT"));

    // md.section on .md stays Markdown (.md)
    assert.equal(cfgPayload.results[3]?.path, "docs/GUIDE.md");
    assert.equal(fs.existsSync(path.join(ws, "docs", "GUIDE.yaml")), false);
    const guideMdText = fs.readFileSync(path.join(ws, "docs", "GUIDE.md"), "utf8");
    assert.ok(guideMdText.includes("## Auth"));
    assert.ok(guideMdText.includes("- Tokens cortos"));

    // md.section targeting .yaml writes structured YAML cleanly
    assert.equal(cfgPayload.results[4]?.path, "docs/SPEC.yaml");
    const parsedSpec = YAML.parse(
      fs.readFileSync(path.join(ws, "docs", "SPEC.yaml"), "utf8")
    ) as { sections: { Auth: string[] } };
    assert.deepEqual(parsedSpec.sections.Auth, ["Tokens cortos"]);

    // json.patch -> docs/config.yaml
    assert.equal(cfgPayload.results[5]?.path, "docs/config.yaml");
    assert.equal(fs.existsSync(path.join(ws, "docs", "config.json")), false);
    const parsedCfg = YAML.parse(
      fs.readFileSync(path.join(ws, "docs", "config.yaml"), "utf8")
    ) as { port: number };
    assert.equal(parsedCfg.port, 8080);

    // 3. Protected file (package.json) and non-YAML/MD source file (.ts) remain blocked
    const blockedProtected = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "json.patch",
            path: "package.json",
            changes: [{ action: "set", key: "hack", value: true }],
          },
          {
            op: "doc.create",
            path: "docs/code.ts",
            content: "console.log(1)",
          },
        ],
      },
    });
    assert.equal(blockedProtected.isError, true);
    const blockedPayload = JSON.parse(String((blockedProtected.content[0] as { text?: string }).text)) as {
      policy_blocked_count: number;
      results: Array<{ status: string; rule: string }>;
    };
    assert.equal(blockedPayload.policy_blocked_count, 2);
    assert.equal(blockedPayload.results[0]?.rule, "blocked_paths");
    assert.equal(blockedPayload.results[1]?.rule, "yaml_or_md_only");
    assert.equal(fs.existsSync(path.join(ws, "package.yaml")), false);

    // 4. .yml disabled by project policy is blocked by blocked_extensions
    const blockedYml = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "yaml.patch",
            path: "docs/app.yml",
            changes: [{ action: "set", key: "port", value: 3000 }],
          },
        ],
      },
    });
    assert.equal(blockedYml.isError, true);
    const blockedYmlPayload = JSON.parse(String((blockedYml.content[0] as { text?: string }).text)) as {
      results: Array<{ status: string; rule: string }>;
    };
    assert.equal(blockedYmlPayload.results[0]?.rule, "blocked_extensions");

    // 5. Path outside allowed_paths ("src/GUIDE.md") is blocked
    const blockedPath = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "doc.create",
            template: "adr",
            path: "src/GUIDE.md",
            vars: { title: "Out", context: "c", decision: "d" },
          },
        ],
      },
    });
    assert.equal(blockedPath.isError, true);
    assert.equal(fs.existsSync(path.join(ws, "src", "GUIDE.md")), false);
    assert.equal(fs.existsSync(path.join(ws, "src", "GUIDE.yaml")), false);
  } finally {
    await client.close();
  }
});

test("e2e global_rules, memory://schema, memory://rules, and knowledge_links work across unbound and multi-repo sessions", async () => {
  const dir = makeTempDir("mcp2-rules-e2e-");
  const dbPath = path.join(dir, "shared.db");
  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");

  const client = new Client({ name: "global-rules-client", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath],
    cwd: os.homedir(),
  });

  await client.connect(transport);
  try {
    // 1. Inspect schema via search(target="schema") and resource memory://schema
    const schemaRes = await client.callTool({
      name: "search",
      arguments: { target: "schema" },
    });
    const schemaPayload = JSON.parse(String((schemaRes.content[0] as { text?: string }).text)) as {
      tables: Array<{ name: string }>;
      graph_relations: { enum: string[] };
      taxonomy: { global_rule_categories: string[] };
    };
    assert.ok(schemaPayload.tables.some((t) => t.name === "global_rules"));
    assert.ok(schemaPayload.graph_relations.enum.includes("enforced_by"));
    assert.ok(schemaPayload.taxonomy.global_rule_categories.includes("security"));

    const schemaResource = await client.readResource({ uri: "memory://schema" });
    assert.ok(String((schemaResource.contents[0] as { text?: string }).text).includes("knowledge_links"));

    // 2. Save a global rule + global knowledge item and link them in unbound mode (no project)
    const upsertRes = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "rule.upsert",
            rule_key: "no-raw-sql-concat",
            category: "security",
            title: "Consultas SQL parametrizadas siempre",
            instruction: "Usar placeholders ? en node:sqlite; nunca concatenar strings.",
            enforcement: "required",
            priority: 1,
            tags: ["sql", "security"],
          },
          {
            op: "knowledge.record",
            kind: "antipattern",
            scope: "global",
            language: "typescript",
            title: "Interpolación SQL directa en prepare()",
            solution: "Pasar parámetros como argumentos en .all(...params).",
          },
        ],
      },
    });
    const upsertPayload = JSON.parse(String((upsertRes.content[0] as { text?: string }).text)) as {
      results: Array<{ id: string }>;
    };
    const ruleId = upsertPayload.results[0]!.id;
    const kbId = upsertPayload.results[1]!.id;

    const linkRes = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "memory.link",
            from_id: kbId,
            to_id: ruleId,
            relation: "enforced_by",
          },
        ],
      },
    });
    assert.notEqual(linkRes.isError, true);

    // 3. Query global rules via tool search(target="rules") and resource memory://rules
    const rulesSearch = await client.callTool({
      name: "search",
      arguments: { target: "rules", query: "parametrizadas", include_links: true },
    });
    const rulesPayload = JSON.parse(String((rulesSearch.content[0] as { text?: string }).text)) as {
      global_rules: Array<{ rule_key: string; links?: Array<{ relation: string; direction: string }> }>;
    };
    assert.equal(rulesPayload.global_rules.length, 1);
    assert.equal(rulesPayload.global_rules[0]?.rule_key, "no-raw-sql-concat");
    assert.equal(rulesPayload.global_rules[0]?.links?.[0]?.relation, "enforced_by");
    assert.equal(rulesPayload.global_rules[0]?.links?.[0]?.direction, "incoming");

    const rulesResource = await client.readResource({ uri: "memory://rules" });
    assert.ok(String((rulesResource.contents[0] as { text?: string }).text).includes("no-raw-sql-concat"));

    // 4. Search code_knowledge with include_links=true returns outgoing edge to global_rule
    const kbSearch = await client.callTool({
      name: "search",
      arguments: { target: "code_knowledge", query: "prepare", include_links: true },
    });
    const kbPayload = JSON.parse(String((kbSearch.content[0] as { text?: string }).text)) as {
      hits: Array<{ links?: Array<{ target_id: string; target_table: string }> }>;
    };
    assert.equal(kbPayload.hits[0]?.links?.[0]?.target_id, ruleId);
    assert.equal(kbPayload.hits[0]?.links?.[0]?.target_table, "global_rules");

    // 5. Toggle and delete global rule cleanly
    const toggleRes = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          { op: "rule.toggle", rule_key: "no-raw-sql-concat", enabled: false },
          { op: "rule.delete", rule_key: "no-raw-sql-concat" },
        ],
      },
    });
    assert.notEqual(toggleRes.isError, true);
  } finally {
    await client.close();
  }
});

test("e2e stdio server supports Design System RAG across unbound Design mode and Dev workspace handoff", async () => {
  const dir = makeTempDir("mcp2-e2e-ds-");
  const designDbPath = path.join(dir, "design_knowledge.db");
  const devDbPath = path.join(dir, "dev_knowledge.db");
  const devWs = path.join(dir, "dev-frontend");
  fs.mkdirSync(devWs, { recursive: true });
  fs.writeFileSync(
    path.join(devWs, "package.json"),
    JSON.stringify({ name: "dev-frontend", dependencies: { react: "^19.0.0" } }),
    "utf8"
  );

  const settings = loadSettings({ dbPath: designDbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");

  // Phase 1: Design Team in unbound mode (no --workspace, non-project cwd)
  const designClient = new Client({ name: "design-team-client", version: "0.1.0" });
  const designTransport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", designDbPath],
    cwd: os.homedir(),
  });
  await designClient.connect(designTransport);

  let exportedYaml = "";
  try {
    const setupRes = await designClient.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "design_system.configure",
            system_slug: "kora-ds",
            name: "Kora Design System",
            version: "1.2.0",
            owner_team: "Product Design",
            description: "Sistema de diseño compartido",
            principles: ["Contraste WCAG AA mínimo", "Tokens semánticos primero"],
          },
          {
            op: "design_system.upsert",
            system_slug: "kora-ds",
            entries: [
              {
                category: "color",
                title: "Colores Marca Kora",
                summary: "Indigo primario #4F46E5 y superficie neutra #F8FAFC.",
                tokens: {
                  "color.brand.primary": "#4F46E5",
                  "color.surface.canvas": "#F8FAFC",
                },
                dos: ["Usar color.brand.primary en el CTA principal"],
                donts: ["No inventar hexadecimales fuera de tokens"],
                tags: ["color", "brand", "tokens"],
              },
              {
                category: "component",
                title: "Botón Primario Kora",
                summary: "Botón sólido altura 40px, padding 16px y border-radius 8px.",
                content: "Debe incluir focus-visible 2px y estado disabled accesible.",
                tokens: {
                  "button.primary.height": "40px",
                  "button.primary.radius": "8px",
                },
                tags: ["button", "component", "a11y"],
              },
            ],
          },
        ],
      },
    });
    assert.notEqual(setupRes.isError, true);
    const setupPayload = JSON.parse(String((setupRes.content[0] as { text?: string }).text)) as {
      results: Array<{ op: string; count?: number; entries?: Array<{ id: string }> }>;
    };
    assert.equal(setupPayload.results[1]?.op, "design_system.upsert");
    assert.equal(setupPayload.results[1]?.count, 2);

    // Check memory://design-system resource and design-system prompt
    const dsResource = await designClient.readResource({ uri: "memory://design-system" });
    const dsResourceText = String((dsResource.contents[0] as { text?: string }).text);
    const dsCatalog = JSON.parse(dsResourceText) as {
      configured: boolean;
      active_system?: { slug: string; name: string };
      total_entries: number;
    };
    assert.equal(dsCatalog.configured, true);
    assert.equal(dsCatalog.active_system?.slug, "kora-ds");
    assert.equal(dsCatalog.total_entries, 2);

    const dsPrompt = await designClient.getPrompt({
      name: "design-system",
      arguments: { topic: "colores" },
    });
    const dsPromptText = String((dsPrompt.messages[0]?.content as { text?: string }).text);
    assert.ok(dsPromptText.includes("memory://design-system"));
    assert.ok(dsPromptText.includes("design_system.upsert"));

    // Unbound RAG search should NOT return workspace_hint or workspace_status for target="design_system"
    const unboundSearch = await designClient.callTool({
      name: "search",
      arguments: {
        target: "design_system",
        query: "Botón Primario radius 8px",
        detail_level: "full",
        limit: 5,
      },
    });
    const unboundPayload = JSON.parse(
      String((unboundSearch.content[0] as { text?: string }).text)
    ) as {
      workspace_hint?: unknown;
      workspace_status?: unknown;
      hits: Array<{ title: string; tokens?: Record<string, unknown> }>;
    };
    assert.equal(unboundPayload.workspace_hint, undefined);
    assert.equal(unboundPayload.workspace_status, undefined);
    assert.ok(unboundPayload.hits.some((h) => h.title === "Botón Primario Kora"));

    // Unbound export returns portable YAML & readable Markdown inline
    const exportRes = await designClient.callTool({
      name: "execute",
      arguments: {
        ops: [
          { op: "design_system.export", system_slug: "kora-ds", fmt: "yaml", path: "design-system.yaml" },
          { op: "design_system.export", system_slug: "kora-ds", fmt: "md", path: "design-system.md" },
        ],
      },
    });
    assert.notEqual(exportRes.isError, true);
    const exportPayload = JSON.parse(String((exportRes.content[0] as { text?: string }).text)) as {
      results: Array<{ fmt: string; content?: string; entries_count: number }>;
    };
    exportedYaml = String(exportPayload.results[0]?.content ?? "");
    const exportedMd = String(exportPayload.results[1]?.content ?? "");
    assert.ok(
      exportedYaml.includes("kind: design_system_pack"),
      `Unexpected exportPayload: ${JSON.stringify(exportPayload)}`
    );
    assert.ok(
      exportedMd.includes("# Kora Design System (v1.2.0)"),
      `Unexpected md exportPayload: ${JSON.stringify(exportPayload)}`
    );
  } finally {
    await designClient.close();
  }

  // Phase 2: Dev Team imports bundle into second fresh DB + project workspace mode
  const devClient = new Client({ name: "dev-team-client", version: "0.1.0" });
  const devTransport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", devDbPath, "--workspace", devWs],
  });
  await devClient.connect(devTransport);

  try {
    const devOpsRes = await devClient.callTool({
      name: "execute",
      arguments: {
        workspace_root: devWs,
        ops: [
          {
            op: "design_system.import",
            content: exportedYaml,
            source_name: "design-system.yaml",
          },
          {
            op: "design_system.export",
            system_slug: "kora-ds",
            fmt: "yaml",
            path: "@docs/design-system.yaml",
          },
          {
            op: "design_system.export",
            system_slug: "kora-ds",
            fmt: "md",
            path: "@docs/design-system.md",
          },
        ],
      },
    });
    assert.notEqual(devOpsRes.isError, true);
    const devOpsPayload = JSON.parse(String((devOpsRes.content[0] as { text?: string }).text)) as {
      results: Array<{ format_detected?: string; created?: number; status: string }>;
    };
    assert.equal(devOpsPayload.results[0]?.format_detected, "design_system_pack");
    assert.equal(devOpsPayload.results[0]?.created, 2);
    assert.ok(fs.existsSync(path.join(devWs, "docs", "design-system.yaml")));
    assert.ok(fs.existsSync(path.join(devWs, "docs", "design-system.md")));

    const devSearch = await devClient.callTool({
      name: "search",
      arguments: {
        target: "design_system",
        workspace_root: devWs,
        query: "#4F46E5 brand primary",
        detail_level: "full",
        limit: 5,
      },
    });
    const devSearchPayload = JSON.parse(
      String((devSearch.content[0] as { text?: string }).text)
    ) as {
      hits: Array<{ title: string; tokens?: Record<string, unknown>; dos_donts?: { do?: string[] } }>;
    };
    assert.ok(devSearchPayload.hits.length >= 1);
    assert.equal(devSearchPayload.hits[0]?.title, "Colores Marca Kora");
    assert.equal(devSearchPayload.hits[0]?.tokens?.["color.brand.primary"], "#4F46E5");
    assert.ok(Array.isArray(devSearchPayload.hits[0]?.dos_donts?.do));
  } finally {
    await devClient.close();
  }
});

test("e2e stdio server syncs Design System directly from an external Figma MCP endpoint via design_system.sync_mcp", async () => {
  const dir = makeTempDir("mcp2-e2e-figma-sync-");
  const dbPath = path.join(dir, "knowledge.db");

  const makeMockFigmaServer = () => {
    const srv = new McpServer({ name: "figma-mcp-e2e-mock", version: "1.0.0" });
    srv.registerTool(
      "get_variable_defs",
      {
        description: "Return design tokens for selected Figma node",
        inputSchema: z.object({ nodeId: z.string().optional() }),
      },
      async (args) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              nodeId: args.nodeId ?? "1:1",
              collections: [
                {
                  name: "Solstice DS",
                  modes: {
                    Light: {
                      "color/accent/solid": "#EA580C",
                      "typography/heading/font": "Manrope",
                    },
                  },
                },
              ],
            }),
          },
        ],
      })
    );
    srv.registerTool(
      "get_design_context",
      {
        description: "Return Figma component layout context",
        inputSchema: z.object({ nodeId: z.string().optional() }),
      },
      async (args) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              nodeId: args.nodeId ?? "1:1",
              name: "BadgeStatus",
              type: "COMPONENT",
              styles: { borderRadius: "9999px", paddingInline: "10px" },
              codeSnippet: '<span className="rounded-full px-2.5">Active</span>',
            }),
          },
        ],
      })
    );
    return srv;
  };

  const nodeHandler = toNodeHandler(createMcpHandler(() => makeMockFigmaServer()));
  const figmaHttp = http.createServer((req, res) => {
    void nodeHandler(req, res);
  });
  await new Promise<void>((resolve) => figmaHttp.listen(0, "127.0.0.1", resolve));

  const addr = figmaHttp.address();
  assert.ok(addr && typeof addr === "object");
  const mockFigmaUrl = `http://127.0.0.1:${addr.port}/mcp`;

  const settings = loadSettings({ dbPath });
  const cliJs = path.join(settings.packageRoot, "dist", "cli.js");
  const client = new Client({ name: "e2e-figma-client", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliJs, "--transport", "stdio", "--db", dbPath],
    cwd: os.homedir(),
  });

  await client.connect(transport);
  try {
    // 1. Prompt /design-system mode="sync-figma" explains both Figma Desktop sync & Agente Puente
    const promptRes = await client.getPrompt({
      name: "design-system",
      arguments: {
        mode: "sync-figma",
        topic: "https://www.figma.com/design/SOL123/Solstice-UI?node-id=45-67",
      },
    });
    const promptText = String((promptRes.messages[0]?.content as { text?: string }).text);
    assert.ok(promptText.includes("design_system.sync_mcp"));
    assert.ok(promptText.includes("get_variable_defs"));

    // 2. Dry-run followed by live design_system.sync_mcp
    const syncRes = await client.callTool({
      name: "execute",
      arguments: {
        ops: [
          {
            op: "design_system.sync_mcp",
            mcp_url: mockFigmaUrl,
            figma_url: "https://www.figma.com/design/SOL123/Solstice-UI?node-id=45-67",
            system_slug: "solstice-ui",
          },
        ],
      },
    });
    assert.notEqual(syncRes.isError, true);
    const syncPayload = JSON.parse(String((syncRes.content[0] as { text?: string }).text)) as {
      results: Array<{
        op: string;
        status: string;
        node_id: string;
        system_slug: string;
        created: number;
      }>;
    };
    assert.equal(syncPayload.results[0]?.op, "design_system.sync_mcp");
    assert.equal(syncPayload.results[0]?.status, "ok");
    assert.equal(syncPayload.results[0]?.node_id, "45:67");
    assert.equal(syncPayload.results[0]?.system_slug, "solstice-ui");
    assert.ok((syncPayload.results[0]?.created ?? 0) >= 3);

    // 3. Query synced Figma knowledge offline from local RAG
    const ragRes = await client.callTool({
      name: "search",
      arguments: {
        target: "design_system",
        query: "BadgeStatus Manrope #EA580C",
        detail_level: "full",
        limit: 5,
      },
    });
    const ragPayload = JSON.parse(String((ragRes.content[0] as { text?: string }).text)) as {
      hits: Array<{ title: string; source_ref?: string; tokens?: Record<string, unknown> }>;
    };
    assert.ok(ragPayload.hits.some((h) => h.title === "BadgeStatus"));
    assert.ok(
      ragPayload.hits.some(
        (h) => h.source_ref?.startsWith("https://www.figma.com/design/SOL123/Solstice-UI")
      )
    );
  } finally {
    await client.close();
    await new Promise<void>((resolve) => figmaHttp.close(() => resolve()));
  }
});
