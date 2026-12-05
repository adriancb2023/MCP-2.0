/** Tests for SQLite WAL, memory store, cross-project code KB, and FTS5 search. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { CodeKnowledgeBase } from "../src/memory_engine/code_kb.js";
import { Database } from "../src/memory_engine/db.js";
import { HybridSearchEngine } from "../src/memory_engine/hybrid_search.js";
import { MemoryStore } from "../src/memory_engine/memory_store.js";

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
