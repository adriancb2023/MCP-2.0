/** Decoupled non-LLM embedding providers and SQLite vector storage helpers. */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { Database, type DbRow, loadJsonList, utcNow } from "./db.js";
import { canonicalDesignSystemText } from "./design_system.js";

const WORD_RE = /[0-9A-Za-z\u00C0-\u024F_]+/g;

export interface Embedder {
  readonly providerName: string;
  readonly modelName: string;
  readonly dims: number;
  embedPassages(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

export function packVector(vec: number[]): Uint8Array {
  const f32 = Float32Array.from(vec);
  return new Uint8Array(f32.buffer.slice(0));
}

export function unpackVector(blob: Uint8Array): number[] {
  const aligned =
    blob.byteOffset % 4 === 0
      ? blob
      : Uint8Array.from(blob);
  const f32 = new Float32Array(
    aligned.buffer,
    aligned.byteOffset,
    Math.floor(aligned.byteLength / 4)
  );
  return Array.from(f32);
}

export function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (const x of vec) sumSq += x * x;
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec;
  return vec.map((x) => x / norm);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function crc32(str: string): number {
  const buf = Buffer.from(str, "utf8");
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function canonicalMemoryText(row: DbRow): string {
  const tags = loadJsonList(row.tags_json as string | null).join(" ");
  return [row.kind, row.title, row.summary, row.details ?? "", tags]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean)
    .join(" | ");
}

export function canonicalKbText(row: DbRow): string {
  const tags = loadJsonList(row.tags_json as string | null).join(" ");
  return [
    row.kind,
    row.language ?? "",
    row.framework ?? "",
    row.title,
    row.symptom ?? "",
    row.root_cause ?? "",
    row.solution,
    tags,
  ]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean)
    .join(" | ");
}

export function textContentHash(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export class TfidfHashEmbedder implements Embedder {
  readonly providerName = "tfidf";
  readonly dims = 512;

  constructor(readonly modelName = "tfidf-hash-512") {}

  vectorizeSync(text: string): number[] {
    const vec = new Array<number>(this.dims).fill(0);
    const words = ((text || "").match(WORD_RE) ?? [])
      .map((w) => w.toLowerCase())
      .filter((w) => w.length >= 2);

    const features: Array<[string, number]> = [];
    for (const word of words) {
      features.push([`w:${word}`, 2.0]);
      if (word.length >= 4) {
        for (let i = 0; i <= word.length - 3; i += 1) {
          features.push([`c3:${word.slice(i, i + 3)}`, 1.0]);
        }
      }
    }

    for (const [feat, weight] of features) {
      const h = crc32(feat);
      const idx = h % this.dims;
      const sign = ((h >>> 16) & 1) === 0 ? 1.0 : -1.0;
      vec[idx] = (vec[idx] ?? 0) + sign * weight;
    }
    return l2Normalize(vec);
  }

  async embedPassages(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.vectorizeSync(t));
  }

  async embedQuery(text: string): Promise<number[]> {
    return this.vectorizeSync(text);
  }
}

export class TransformersJsEmbedder implements Embedder {
  readonly providerName = "transformers";
  readonly dims: number;
  private readonly extractor: (
    inputs: string[],
    opts: { pooling: string; normalize: boolean }
  ) => Promise<{ tolist(): number[][] }>;

  private constructor(
    readonly modelName: string,
    dims: number,
    extractor: (
      inputs: string[],
      opts: { pooling: string; normalize: boolean }
    ) => Promise<{ tolist(): number[][] }>
  ) {
    this.dims = dims;
    this.extractor = extractor;
  }

  static async create(modelName = "Xenova/multilingual-e5-small"): Promise<TransformersJsEmbedder> {
    let mod: { pipeline?: (task: string, model: string) => Promise<unknown> };
    try {
      const pkgName = "@huggingface/transformers";
      mod = (await import(pkgName)) as typeof mod;
    } catch (err) {
      throw new Error(
        "Optional package '@huggingface/transformers' is not installed. " +
          "Run `npm install @huggingface/transformers` or use `--provider tfidf`.",
        { cause: err }
      );
    }

    if (typeof mod.pipeline !== "function") {
      throw new Error("Invalid @huggingface/transformers export: missing pipeline().");
    }

    const extractor = (await mod.pipeline("feature-extraction", modelName)) as (
      inputs: string[],
      opts: { pooling: string; normalize: boolean }
    ) => Promise<{ tolist(): number[][] }>;
    const probe = await extractor(["passage: probe"], { pooling: "mean", normalize: true });
    const dims = probe.tolist()[0]?.length ?? 384;
    return new TransformersJsEmbedder(modelName, dims, extractor);
  }

  private isE5(): boolean {
    return this.modelName.toLowerCase().includes("e5");
  }

  async embedPassages(texts: string[]): Promise<number[][]> {
    const prepared = this.isE5() ? texts.map((t) => `passage: ${t}`) : texts;
    const out = await this.extractor(prepared, { pooling: "mean", normalize: true });
    return out.tolist().map((v) => l2Normalize(v));
  }

  async embedQuery(text: string): Promise<number[]> {
    const prepared = this.isE5() ? `query: ${text}` : text;
    const out = await this.extractor([prepared], { pooling: "mean", normalize: true });
    return l2Normalize(out.tolist()[0] ?? []);
  }
}

export async function createEmbedder(provider: string, modelName?: string): Promise<Embedder> {
  const norm = provider.trim().toLowerCase();
  if (norm === "tfidf") {
    return new TfidfHashEmbedder(modelName || "tfidf-hash-512");
  }
  if (norm === "transformers") {
    return TransformersJsEmbedder.create(modelName || "Xenova/multilingual-e5-small");
  }
  throw new Error(
    `Unsupported embedding provider: ${JSON.stringify(provider)}. Use 'tfidf' or 'transformers'.`
  );
}

export function countPendingEmbeddings(db: Database, modelName: string): number {
  let pending = 0;
  const sources: Array<[string, (row: DbRow) => string]> = [
    ["memory_entries", canonicalMemoryText],
    ["code_knowledge", canonicalKbText],
    ["design_system_entries", canonicalDesignSystemText],
  ];

  for (const [table, textFn] of sources) {
    const rows = db.conn.prepare(`SELECT * FROM ${table}`).all() as DbRow[];
    const existing = new Map<string, string>();
    for (const r of db.conn
      .prepare("SELECT entry_id, content_hash FROM embeddings WHERE source_table = ? AND model_name = ?")
      .all(table, modelName) as Array<{ entry_id: string; content_hash: string }>) {
      existing.set(r.entry_id, r.content_hash);
    }
    for (const row of rows) {
      const chash = textContentHash(textFn(row));
      if (existing.get(String(row.id)) !== chash) {
        pending += 1;
      }
    }
  }
  return pending;
}

export async function syncEmbeddingsInDb(
  db: Database,
  opts: { embedder: Embedder; batchSize?: number; force?: boolean }
): Promise<Record<string, unknown>> {
  const now = utcNow();
  const batchSize = Math.max(1, opts.batchSize ?? 32);
  let indexed = 0;
  let pruned = 0;

  const sources: Array<[string, (row: DbRow) => string]> = [
    ["memory_entries", canonicalMemoryText],
    ["code_knowledge", canonicalKbText],
    ["design_system_entries", canonicalDesignSystemText],
  ];

  for (const [table, textFn] of sources) {
    const rows = db.conn.prepare(`SELECT * FROM ${table}`).all() as DbRow[];
    const validIds = new Set(rows.map((r) => String(r.id)));
    const existingHashes = new Map<string, string>();

    for (const r of db.conn
      .prepare("SELECT entry_id, content_hash FROM embeddings WHERE source_table = ? AND model_name = ?")
      .all(table, opts.embedder.modelName) as Array<{ entry_id: string; content_hash: string }>) {
      existingHashes.set(r.entry_id, r.content_hash);
    }

    const orphanIds = [...existingHashes.keys()].filter((eid) => !validIds.has(eid));
    if (orphanIds.length > 0) {
      const delStmt = db.conn.prepare(
        "DELETE FROM embeddings WHERE entry_id = ? AND model_name = ?"
      );
      db.transaction(() => {
        for (const oid of orphanIds) {
          delStmt.run(oid, opts.embedder.modelName);
          pruned += 1;
        }
      });
    }

    const pending: Array<{ id: string; text: string; hash: string }> = [];
    for (const row of rows) {
      const eid = String(row.id);
      const text = textFn(row);
      const chash = textContentHash(text);
      if (opts.force || existingHashes.get(eid) !== chash) {
        pending.push({ id: eid, text, hash: chash });
      }
    }

    const upsertStmt = db.conn.prepare(
      `INSERT INTO embeddings (
         entry_id, source_table, model_name, dims, vector_blob, content_hash, embedded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entry_id, model_name) DO UPDATE SET
         dims = excluded.dims,
         vector_blob = excluded.vector_blob,
         content_hash = excluded.content_hash,
         embedded_at = excluded.embedded_at`
    );

    for (let start = 0; start < pending.length; start += batchSize) {
      const chunk = pending.slice(start, start + batchSize);
      const vectors = await opts.embedder.embedPassages(chunk.map((c) => c.text));
      db.transaction(() => {
        chunk.forEach((item, idx) => {
          const vec = vectors[idx]!;
          upsertStmt.run(
            item.id,
            table,
            opts.embedder.modelName,
            vec.length,
            packVector(vec),
            item.hash,
            now
          );
          indexed += 1;
        });
      });
    }
  }

  return {
    provider: opts.embedder.providerName,
    model_name: opts.embedder.modelName,
    dims: opts.embedder.dims,
    indexed,
    pruned,
  };
}

export function scoreStoredEmbeddings(
  conn: DatabaseSync,
  opts: { queryVec: number[]; target: string; modelName: string; limit: number }
): Array<[string, number]> {
  const tables: string[] = [];
  if (opts.target === "memory" || opts.target === "all") tables.push("memory_entries");
  if (opts.target === "code_knowledge" || opts.target === "all") tables.push("code_knowledge");
  if (opts.target === "design_system" || opts.target === "all") {
    tables.push("design_system_entries");
  }
  if (tables.length === 0) return [];

  const placeholders = tables.map(() => "?").join(",");
  const rows = conn
    .prepare(
      `SELECT entry_id, vector_blob
       FROM embeddings
       WHERE model_name = ? AND source_table IN (${placeholders})`
    )
    .all(opts.modelName, ...tables) as Array<{ entry_id: string; vector_blob: Uint8Array }>;

  const scored: Array<[string, number]> = [];
  for (const row of rows) {
    const vec = unpackVector(row.vector_blob);
    const sim = cosineSimilarity(opts.queryVec, vec);
    if (sim > 0) {
      scored.push([row.entry_id, sim]);
    }
  }
  scored.sort((a, b) => b[1] - a[1]);
  return scored.slice(0, opts.limit);
}

function resolveActiveEmbeddingModel(
  conn: DatabaseSync,
  preferredProvider: string,
  preferredModel: string
): [string, string] | null {
  const preferredName = preferredProvider === "tfidf" ? "tfidf-hash-512" : preferredModel;
  const hasPref = conn
    .prepare("SELECT 1 FROM embeddings WHERE model_name = ? LIMIT 1")
    .get(preferredName);
  if (hasPref) return [preferredProvider, preferredName];

  const hasTfidf = conn
    .prepare("SELECT 1 FROM embeddings WHERE model_name = 'tfidf-hash-512' LIMIT 1")
    .get();
  if (hasTfidf) return ["tfidf", "tfidf-hash-512"];

  const anyRow = conn.prepare("SELECT model_name FROM embeddings LIMIT 1").get() as
    | { model_name: string }
    | undefined;
  if (anyRow) return ["transformers", anyRow.model_name];
  return null;
}

export function queryVectorsLazily(
  conn: DatabaseSync,
  opts: {
    dbPath: string;
    target: string;
    query: string;
    limit: number;
    provider: string;
    modelName: string;
  }
): Array<[string, number]> {
  const resolved = resolveActiveEmbeddingModel(conn, opts.provider, opts.modelName);
  if (!resolved) return [];
  const [activeProvider, activeModel] = resolved;

  if (activeProvider === "tfidf") {
    const embedder = new TfidfHashEmbedder(activeModel);
    const qVec = embedder.vectorizeSync(opts.query);
    return scoreStoredEmbeddings(conn, {
      queryVec: qVec,
      target: opts.target,
      modelName: activeModel,
      limit: opts.limit,
    });
  }

  const cliJsPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "embed_cli.js");
  const proc = spawnSync(
    process.execPath,
    [
      cliJsPath,
      "query",
      "--db",
      opts.dbPath,
      "--provider",
      activeProvider,
      "--model",
      activeModel,
      "--target",
      opts.target,
      "--query",
      opts.query,
      "--limit",
      String(opts.limit),
    ],
    { encoding: "utf8", timeout: 60_000, windowsHide: true }
  );
  if (proc.status !== 0 || !proc.stdout.trim()) return [];
  const payload = JSON.parse(proc.stdout) as {
    results?: Array<{ id: string; score: number }>;
  };
  return (payload.results ?? []).map((item) => [item.id, item.score]);
}
