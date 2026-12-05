/** Decoupled non-LLM embedding providers and SQLite vector storage helpers. */
import type { DatabaseSync } from "node:sqlite";
import { Database, type DbRow } from "./db.js";
export interface Embedder {
    readonly providerName: string;
    readonly modelName: string;
    readonly dims: number;
    embedPassages(texts: string[]): Promise<number[][]>;
    embedQuery(text: string): Promise<number[]>;
}
export declare function packVector(vec: number[]): Uint8Array;
export declare function unpackVector(blob: Uint8Array): number[];
export declare function l2Normalize(vec: number[]): number[];
export declare function cosineSimilarity(a: number[], b: number[]): number;
export declare function canonicalMemoryText(row: DbRow): string;
export declare function canonicalKbText(row: DbRow): string;
export declare function textContentHash(text: string): string;
export declare class TfidfHashEmbedder implements Embedder {
    readonly modelName: string;
    readonly providerName = "tfidf";
    readonly dims = 512;
    constructor(modelName?: string);
    vectorizeSync(text: string): number[];
    embedPassages(texts: string[]): Promise<number[][]>;
    embedQuery(text: string): Promise<number[]>;
}
export declare class TransformersJsEmbedder implements Embedder {
    readonly modelName: string;
    readonly providerName = "transformers";
    readonly dims: number;
    private readonly extractor;
    private constructor();
    static create(modelName?: string): Promise<TransformersJsEmbedder>;
    private isE5;
    embedPassages(texts: string[]): Promise<number[][]>;
    embedQuery(text: string): Promise<number[]>;
}
export declare function createEmbedder(provider: string, modelName?: string): Promise<Embedder>;
export declare function countPendingEmbeddings(db: Database, modelName: string): number;
export declare function syncEmbeddingsInDb(db: Database, opts: {
    embedder: Embedder;
    batchSize?: number;
    force?: boolean;
}): Promise<Record<string, unknown>>;
export declare function scoreStoredEmbeddings(conn: DatabaseSync, opts: {
    queryVec: number[];
    target: string;
    modelName: string;
    limit: number;
}): Array<[string, number]>;
export declare function queryVectorsLazily(conn: DatabaseSync, opts: {
    dbPath: string;
    target: string;
    query: string;
    limit: number;
    provider: string;
    modelName: string;
}): Array<[string, number]>;
