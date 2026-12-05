/** Self-describing SQLite schema, graph relations, taxonomy, and per-harness presets. */
import { Database } from "./db.js";
export declare function describeKnowledgeSchema(db: Database): Record<string, unknown>;
