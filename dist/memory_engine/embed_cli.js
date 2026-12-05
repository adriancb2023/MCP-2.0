#!/usr/bin/env node
/** CLI entrypoint for decoupled batch embedding sync and lazy single-query search. */
import { parseArgs } from "node:util";
import { isDirectCliRun, loadSettings } from "../config.js";
import { Database } from "./db.js";
import { createEmbedder, scoreStoredEmbeddings, syncEmbeddingsInDb, } from "./embedders.js";
function resolveModel(provider, override, defaultModel) {
    if (override)
        return override;
    return provider === "tfidf" ? "tfidf-hash-512" : defaultModel;
}
export async function syncMain(argv = process.argv.slice(2)) {
    const settings = loadSettings();
    const defaultProvider = ["tfidf", "transformers"].includes(settings.embedProvider)
        ? settings.embedProvider
        : "tfidf";
    const { values } = parseArgs({
        args: argv,
        options: {
            db: { type: "string", default: settings.dbPath },
            provider: { type: "string", default: defaultProvider },
            model: { type: "string" },
            "batch-size": { type: "string", default: "32" },
            force: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
        },
    });
    if (values.help) {
        console.log("Usage: mcp2-embed sync [--db <path>] [--provider tfidf|transformers] [--model <name>] [--batch-size 32] [--force]");
        return 0;
    }
    const provider = String(values.provider);
    const modelName = resolveModel(provider, values.model, settings.embedModel);
    const db = new Database(String(values.db));
    try {
        const embedder = await createEmbedder(provider, modelName);
        const stats = await syncEmbeddingsInDb(db, {
            embedder,
            batchSize: Number.parseInt(String(values["batch-size"]), 10) || 32,
            force: Boolean(values.force),
        });
        console.log(JSON.stringify(stats));
        return 0;
    }
    finally {
        db.close();
    }
}
export async function queryMain(argv = process.argv.slice(2)) {
    const settings = loadSettings();
    const defaultProvider = ["tfidf", "transformers"].includes(settings.embedProvider)
        ? settings.embedProvider
        : "tfidf";
    const { values } = parseArgs({
        args: argv,
        options: {
            db: { type: "string", default: settings.dbPath },
            provider: { type: "string", default: defaultProvider },
            model: { type: "string" },
            target: { type: "string", default: "all" },
            query: { type: "string" },
            limit: { type: "string", default: "10" },
            help: { type: "boolean", short: "h", default: false },
        },
    });
    if (values.help) {
        console.log("Usage: mcp2-embed query --query <text> [--db <path>] [--provider tfidf|transformers] [--model <name>] [--target memory|code_knowledge|all] [--limit 10]");
        return 0;
    }
    if (!values.query) {
        throw new Error("--query is required.");
    }
    const provider = String(values.provider);
    const modelName = resolveModel(provider, values.model, settings.embedModel);
    const db = new Database(String(values.db));
    try {
        const embedder = await createEmbedder(provider, modelName);
        const qVec = await embedder.embedQuery(values.query);
        const ranked = scoreStoredEmbeddings(db.conn, {
            queryVec: qVec,
            target: String(values.target),
            modelName,
            limit: Number.parseInt(String(values.limit), 10) || 10,
        });
        console.log(JSON.stringify({
            results: ranked.map(([id, score]) => ({ id, score: Number(score.toFixed(6)) })),
        }));
        return 0;
    }
    finally {
        db.close();
    }
}
export async function main(argv = process.argv.slice(2)) {
    if (argv.length === 0)
        return syncMain([]);
    const [cmd, ...rest] = argv;
    if (cmd === "sync")
        return syncMain(rest);
    if (cmd === "query")
        return queryMain(rest);
    return syncMain(argv);
}
if (isDirectCliRun(import.meta.url)) {
    main().then((code) => process.exit(code), (err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
