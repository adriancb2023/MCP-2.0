/** Tests for SQLite WAL, memory store, cross-project code KB, and FTS5 search. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { CodeKnowledgeBase } from "../src/memory_engine/code_kb.js";
import { Database } from "../src/memory_engine/db.js";
import { GlobalRulesStore } from "../src/memory_engine/global_rules.js";
import { HybridSearchEngine } from "../src/memory_engine/hybrid_search.js";
import { MemoryStore } from "../src/memory_engine/memory_store.js";
import { describeKnowledgeSchema } from "../src/memory_engine/schema_info.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("memory upsert deduplicates, merges tags, and supersedes cleanly", () => {
  const dir = makeTempDir("mcp2-mem-");
  const db = new Database(path.join(dir, "knowledge.db"));
  try {
    const mem = new MemoryStore(db);
    const search = new HybridSearchEngine(db);

    const first = mem.upsert({
      projectId: "shop-api",
      kind: "business_decision",
      title: "IVA congelado en emisión de factura",
      summary: "El tipo impositivo se congela al emitir la factura.",
      details: "Regla fiscal validada con contabilidad para cobros diferidos.",
      tags: ["billing", "iva"],
    });
    assert.equal(first.action, "created");

    const dup = mem.upsert({
      projectId: "shop-api",
      kind: "business_decision",
      title: "IVA congelado en emisión de factura",
      summary: "El tipo impositivo se congela al emitir la factura final.",
      tags: ["tax", "iva"],
    });
    assert.equal(dup.id, first.id);
    assert.equal(dup.action, "updated");

    const full = mem.get(first.id, "full");
    assert.ok(full);
    assert.deepEqual(new Set(full.tags as string[]), new Set(["billing", "iva", "tax"]));
    assert.ok(String(full.details).includes("contabilidad"));

    const replacement = mem.supersede({
      oldId: first.id,
      title: "IVA calculado según país de destino",
      summary: "Se aplica IVA OSS según dirección de entrega al confirmar pago.",
      tags: ["billing", "oss"],
    });
    assert.equal(replacement.superseded_id, first.id);
    assert.equal(mem.get(first.id)?.status, "superseded");

    const activeHits = search.search({
      target: "memory",
      projectId: "shop-api",
      query: "IVA",
      status: "active",
    });
    assert.equal(activeHits.hits.length, 1);
    assert.equal(activeHits.hits[0]?.id, replacement.new_id);
    assert.equal("details" in (activeHits.hits[0] ?? {}), false);

    const link = db.conn
      .prepare("SELECT relation FROM knowledge_links WHERE from_id = ? AND to_id = ?")
      .get(replacement.new_id, first.id) as { relation: string } | undefined;
    assert.equal(link?.relation, "supersedes");
  } finally {
    db.close();
  }
});

test("code knowledge base works cross-project and handles stacktraces safely", () => {
  const dir = makeTempDir("mcp2-kb-");
  const db = new Database(path.join(dir, "knowledge.db"));
  try {
    const kb = new CodeKnowledgeBase(db);
    const search = new HybridSearchEngine(db);

    const rec = kb.record({
      originProjectId: "project-alpha",
      scope: "global",
      kind: "error_fix",
      language: "typescript",
      framework: "vitest",
      severity: "high",
      title: "Error de ESM mock con vi.mock hoisting",
      symptom: "ReferenceError: Cannot access 'mockFn' before initialization at src/auth.test.ts:12",
      rootCause: "vi.mock se eleva antes de declarar variables locales.",
      solution: "Usar vi.hoisted(() => ({ mockFn: vi.fn() })) antes de vi.mock.",
      badExample: "const mockFn = vi.fn(); vi.mock('./mod', () => ({ fn: mockFn }));",
      goodExample: "const { mockFn } = vi.hoisted(() => ({ mockFn: vi.fn() }));",
      verifiedWith: "npx vitest run src/auth.test.ts",
      tags: ["vitest", "esm", "hoisting"],
    });
    assert.equal(rec.action, "created");

    const bumped = kb.bump(rec.id);
    assert.equal(bumped.times_reused, 1);

    const res = search.search({
      target: "code_knowledge",
      projectId: "project-beta",
      query: "ReferenceError: Cannot access 'mockFn' vi.mock src/auth.test.ts:12",
      language: "typescript",
      tags: ["vitest"],
    });
    assert.equal(res.total, 1);
    const hit = res.hits[0]!;
    assert.equal(hit.id, rec.id);
    assert.equal(hit.times_reused, 1);
    assert.equal("bad_example" in hit, false);

    const full = kb.get(rec.id, "full");
    assert.ok(String(full?.good_example).includes("vi.hoisted"));

    // Kind aliases (e.g. Engram compatibility) map cleanly
    const mem = new MemoryStore(db);
    const aliasMem = mem.upsert({
      projectId: "project-beta",
      kind: "decision",
      title: "Usar caché Redis",
      summary: "TTL 60s para sesiones.",
    });
    assert.equal(aliasMem.kind, "business_decision");

    const aliasKb = kb.record({
      originProjectId: "project-beta",
      kind: "bugfix",
      title: "Fix ECONNREFUSED",
      solution: "Usar 127.0.0.1 en Node 24.",
    });
    assert.equal(aliasKb.kind, "error_fix");
  } finally {
    db.close();
  }
});

test("global_rules are project-independent, linkable in knowledge_links, and resolved in search/get", () => {
  const dir = makeTempDir("mcp2-rules-links-");
  const db = new Database(path.join(dir, "knowledge.db"));
  try {
    const mem = new MemoryStore(db);
    const kb = new CodeKnowledgeBase(db);
    const rules = new GlobalRulesStore(db);
    const search = new HybridSearchEngine(db);

    const r1 = rules.upsert({
      ruleKey: "reply-spanish",
      category: "general",
      title: "Responder en español",
      instruction: "Responder al usuario en español manteniendo identificadores de código en inglés.",
      enforcement: "required",
      priority: 10,
      appliesToHarnesses: ["*"],
      tags: ["language", "ux"],
    });
    assert.equal(r1.action, "created");

    const r2 = rules.upsert({
      ruleKey: "cursor-mdc-only",
      category: "harness",
      title: "Reglas de Cursor en .mdc",
      instruction: "Usar formato .mdc en .cursor/rules/ para reglas de Cursor.",
      enforcement: "guideline",
      priority: 20,
      appliesToHarnesses: ["cursor"],
      appliesToExtensions: [".mdc"],
    });

    // Update by rule_key without duplicating
    const r1Upd = rules.upsert({
      ruleKey: "reply-spanish",
      category: "general",
      title: "Responder siempre en español",
      instruction: "Responder siempre en español claro y conciso.",
      enforcement: "required",
      priority: 5,
      tags: ["spanish"],
    });
    assert.equal(r1Upd.id, r1.id);
    assert.equal(r1Upd.action, "updated");

    // Harness filtering returns wildcard + matching harness only
    const claudeRules = rules.list({ harness: "claude" });
    assert.equal(claudeRules.length, 1);
    assert.equal(claudeRules[0]?.rule_key, "reply-spanish");

    const cursorRules = rules.list({ harness: "cursor" });
    assert.equal(cursorRules.length, 2);

    // Create memory + code_knowledge entries and link across all three tables
    const dec = mem.upsert({
      projectId: "proj-x",
      kind: "structural_decision",
      title: "Validar payloads MCP con Zod",
      summary: "Todas las entradas externas se validan antes de ejecutar.",
    });
    const fix = kb.record({
      originProjectId: "proj-x",
      kind: "error_fix",
      language: "typescript",
      title: "Evitar propertyNames en tool schemas",
      solution: "Usar z.looseObject({ op: z.string() }) en vez de z.record.",
    });

    const link1 = mem.link(dec.id, r1.id, "enforced_by");
    assert.equal(link1.relation, "enforced_by");
    const link2 = mem.link(dec.id, fix.id, "solved_by");
    assert.equal(link2.relation, "solved_by");

    // Reject unknown endpoint IDs cleanly
    assert.throws(() => mem.link(dec.id, "mem_does_not_exist", "relates_to"), /not found/);

    // Compact search reports link_count, while includeLinks or full exposes resolved edges
    const compactHits = search.search({
      target: "memory",
      projectId: "proj-x",
      query: "Zod",
    });
    assert.equal(compactHits.hits[0]?.link_count, 2);
    assert.equal("links" in (compactHits.hits[0] ?? {}), false);

    const linkedHits = search.search({
      target: "memory",
      projectId: "proj-x",
      query: "Zod",
      includeLinks: true,
    });
    const edges = linkedHits.hits[0]?.links as Array<{ relation: string; target_id: string }>;
    assert.equal(edges.length, 2);
    assert.ok(edges.some((e) => e.relation === "enforced_by" && e.target_id === r1.id));

    // Toggle & delete work independently of projects
    rules.toggle("cursor-mdc-only", false);
    assert.equal(rules.list({ harness: "cursor", enabledOnly: true }).length, 1);

    rules.remove(r2.id);
    assert.equal(rules.get(r2.id), null);

    // Schema description exposes all tables, links, and counts
    const schema = describeKnowledgeSchema(db) as {
      tables: Array<{ name: string }>;
      row_counts: Record<string, number>;
    };
    assert.ok(schema.tables.some((t) => t.name === "global_rules"));
    assert.equal(schema.row_counts.global_rules, 1);
    assert.equal(schema.row_counts.knowledge_links, 2);
  } finally {
    db.close();
  }
});
