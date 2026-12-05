/** Tests for decoupled pure-Node non-LLM embedding scripts and lazy/hybrid search. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { loadSettings } from "../src/config.js";
import { CodeKnowledgeBase } from "../src/memory_engine/code_kb.js";
import { Database } from "../src/memory_engine/db.js";
import { queryVectorsLazily } from "../src/memory_engine/embedders.js";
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
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("embedding sync script is incremental and powers lazy/hybrid RRF search", () => {
  const dir = makeTempDir("mcp2-emb-");
  const dbPath = path.join(dir, "knowledge.db");
  const settings = loadSettings({ dbPath, workspace: dir });
  const syncScript = path.join(settings.packageRoot, "scripts", "embed_sync.mjs");
  const queryScript = path.join(settings.packageRoot, "scripts", "embed_query.mjs");

  const db = new Database(dbPath);
  try {
    const mem = new MemoryStore(db);
    const kb = new CodeKnowledgeBase(db);

    const m1 = mem.upsert({
      projectId: "demo",
      kind: "business_decision",
      title: "Política de devoluciones y portes",
      summary: "Los reembolsos parciales no devuelven gastos de envío.",
      tags: ["devoluciones", "portes"],
    });
    kb.record({
      originProjectId: "demo",
      kind: "error_fix",
      language: "typescript",
      title: "Fallo de timeout en conexión Redis",
      symptom: "SocketTimeoutError connect ETIMEDOUT",
      solution: "Configurar connectTimeout=5000 y pool maxRetriesPerRequest.",
      tags: ["redis", "timeout"],
    });

    const runSync = (): Record<string, unknown> => {
      const proc = spawnSync(
        process.execPath,
        [syncScript, "--db", dbPath, "--provider", "tfidf"],
        { encoding: "utf8" }
      );
      assert.equal(proc.status, 0, proc.stderr);
      return JSON.parse(proc.stdout) as Record<string, unknown>;
    };

    const statsFirst = runSync();
    assert.equal(statsFirst.indexed, 2);
    assert.equal(statsFirst.pruned, 0);

    const statsSecond = runSync();
    assert.equal(statsSecond.indexed, 0);

    mem.upsert({
      projectId: "demo",
      kind: "business_decision",
      title: "Política de devoluciones y portes",
      summary: "Los reembolsos parciales devuelven portes solo si hubo error logístico.",
      tags: ["devoluciones", "portes", "logistica"],
    });
    const statsThird = runSync();
    assert.equal(statsThird.indexed, 1);

    const qProc = spawnSync(
      process.execPath,
      [
        queryScript,
        "--db",
        dbPath,
        "--provider",
        "tfidf",
        "--target",
        "memory",
        "--query",
        "reembolsos logístico",
        "--limit",
        "3",
      ],
      { encoding: "utf8" }
    );
    assert.equal(qProc.status, 0, qProc.stderr);
    const qPayload = JSON.parse(qProc.stdout) as { results: Array<{ id: string }> };
    assert.equal(qPayload.results[0]?.id, m1.id);

    const search = new HybridSearchEngine(db, {
      vectorSearchFn: (conn, target, query, limit) =>
        queryVectorsLazily(conn, {
          dbPath,
          target,
          query,
          limit,
          provider: "tfidf",
          modelName: "tfidf-hash-512",
        }),
    });

    // Subword/typo query misses FTS5 exact prefix -> lazy vector fallback finds it via 3-grams
    const lazyRes = search.search({
      target: "memory",
      projectId: "demo",
      query: "devolviento reembolsacion",
      mode: "auto",
    });
    assert.equal(lazyRes.search_mode_used, "semantic_lazy");
    assert.ok(lazyRes.total >= 1);
    assert.equal(lazyRes.hits[0]?.id, m1.id);

    const hybridRes = search.search({
      target: "memory",
      projectId: "demo",
      query: "reembolsos portes",
      mode: "hybrid",
    });
    assert.equal(hybridRes.search_mode_used, "hybrid_rrf");
    assert.equal(hybridRes.hits[0]?.id, m1.id);
  } finally {
    db.close();
  }
});
