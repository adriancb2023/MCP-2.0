#!/usr/bin/env node
/** Simple CLI (`mcp2-design`) to inspect, export, and import the shared team Design System RAG. */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isDirectCliRun, loadSettings } from "./config.js";
import { Database } from "./memory_engine/db.js";
import { DesignSystemStore } from "./memory_engine/design_system.js";
import { atomicWriteText } from "./security.js";
function printHelp() {
    console.log([
        "Usage: mcp2-design <status|export|import> [file-or-url] [options]",
        "",
        "Commands:",
        "  status                 Show loaded design systems and RAG categories",
        "  export [path]          Export design system pack (.yaml or .md, default: design-system.yaml)",
        "  import <file|url>      Import design-system.yaml, Figma/W3C tokens .json, or .md guide (local path or HTTPS URL)",
        "",
        "Options:",
        "  --db <path>            SQLite DB path (defaults to ~/.mcp2-memory/knowledge.db)",
        "  --system <slug>        Target design system slug (default: active/default)",
        "  --name <name>          Override system name on import",
        "  --version <ver>        Override system version on import",
        "  --team <team>          Override owner team name on import",
        "  --fmt <yaml|md>        Export format override",
        "  -h, --help             Show this help message",
    ].join("\n"));
}
export async function designCliMain(argv = process.argv.slice(2)) {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            db: { type: "string" },
            system: { type: "string" },
            name: { type: "string" },
            version: { type: "string" },
            team: { type: "string" },
            fmt: { type: "string" },
            help: { type: "boolean", short: "h", default: false },
        },
    });
    const cmd = (positionals[0] ?? "status").trim().toLowerCase();
    if (values.help || cmd === "help") {
        printHelp();
        return 0;
    }
    const settings = loadSettings({ dbPath: values.db });
    const db = new Database(settings.dbPath);
    try {
        const store = new DesignSystemStore(db);
        if (cmd === "status") {
            console.log(JSON.stringify(store.getCatalogSummary(values.system ?? null), null, 2));
            return 0;
        }
        if (cmd === "export") {
            const outPath = path.resolve(positionals[1] ?? (values.fmt === "md" ? "design-system.md" : "design-system.yaml"));
            const fmt = values.fmt === "md" || outPath.toLowerCase().endsWith(".md") ? "md" : "yaml";
            const bundle = store.exportBundle({
                systemSlug: values.system ?? null,
                fmt,
            });
            atomicWriteText(outPath, bundle.content);
            console.log(JSON.stringify({
                status: "ok",
                op: "export",
                path: outPath,
                fmt: bundle.fmt,
                system_slug: bundle.system_slug,
                version: bundle.version,
                entries_count: bundle.entries_count,
            }, null, 2));
            return 0;
        }
        if (cmd === "import") {
            const source = positionals[1];
            if (!source) {
                throw new Error("Missing <file|url>. Usage: mcp2-design import design-system.yaml");
            }
            let rawText;
            let sourceName;
            if (/^https?:\/\//i.test(source)) {
                const parsed = new URL(source);
                const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname.toLowerCase());
                if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
                    throw new Error("Remote import URL must use HTTPS (or loopback HTTP for local testing).");
                }
                const resp = await fetch(parsed.href, { signal: AbortSignal.timeout(15_000) });
                if (!resp.ok) {
                    throw new Error(`Failed to fetch ${parsed.href}: HTTP ${resp.status}`);
                }
                rawText = await resp.text();
                sourceName = parsed.href;
            }
            else {
                const abs = path.resolve(source);
                if (!fs.existsSync(abs)) {
                    throw new Error(`Design system file not found: ${abs}`);
                }
                rawText = fs.readFileSync(abs, "utf8");
                sourceName = path.basename(abs);
            }
            const res = store.importContent(rawText, {
                sourceName,
                systemSlug: values.system ?? null,
                name: values.name ?? null,
                version: values.version ?? null,
                ownerTeam: values.team ?? null,
            });
            console.log(JSON.stringify({ status: "ok", op: "import", ...res }, null, 2));
            return 0;
        }
        throw new Error(`Unknown command ${JSON.stringify(cmd)}. Use status, export, or import.`);
    }
    finally {
        db.close();
    }
}
if (isDirectCliRun(import.meta.url)) {
    designCliMain()
        .then((code) => {
        process.exitCode = code;
    })
        .catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
    });
}
