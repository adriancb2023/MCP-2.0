#!/usr/bin/env node
/** CLI entrypoint (`mcp2-server`) supporting stdio and stateless streamable-http (MCP 2.0). */
import http from "node:http";
import { parseArgs } from "node:util";
import { localhostHostValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { isDirectCliRun } from "./config.js";
import { createContext, createMcpServer } from "./server.js";
function isLocalOrigin(origin) {
    if (!origin)
        return false;
    try {
        const parsed = new URL(origin);
        return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname.toLowerCase());
    }
    catch {
        return false;
    }
}
function applyCorsHeaders(req, res, isLoopbackHost) {
    const origin = req.headers.origin;
    if (origin && (!isLoopbackHost || isLocalOrigin(origin))) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, mcp-session-id, mcp-protocol-version");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, mcp-protocol-version");
}
export async function main(argv = process.argv.slice(2)) {
    const { values } = parseArgs({
        args: argv,
        options: {
            transport: { type: "string", default: "stdio" },
            host: { type: "string", default: "127.0.0.1" },
            port: { type: "string", default: "8765" },
            db: { type: "string" },
            workspace: { type: "string" },
            token: { type: "string" },
            help: { type: "boolean", short: "h", default: false },
        },
    });
    if (values.help) {
        console.log("Usage: mcp2-server [--transport stdio|streamable-http] [--host 127.0.0.1] [--port 8765] [--db <path>] [--workspace <dir>] [--token <bearer>]");
        return;
    }
    const ctx = await createContext({
        dbPath: values.db,
        workspace: values.workspace,
    });
    const transport = String(values.transport);
    if (transport === "stdio") {
        const handle = serveStdio(() => createMcpServer(ctx));
        const shutdown = () => {
            void handle.close().finally(() => {
                ctx.db.close();
                process.exit(0);
            });
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
        return;
    }
    if (transport === "streamable-http") {
        const port = Number.parseInt(String(values.port), 10) || 8765;
        const host = String(values.host);
        const bearerToken = (values.token ?? process.env.MCP2_HTTP_TOKEN ?? "").trim() || null;
        const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
        const mcpHandler = createMcpHandler(() => createMcpServer(ctx));
        const nodeHandler = toNodeHandler(mcpHandler);
        const validateHost = localhostHostValidation();
        const httpServer = http.createServer((req, res) => {
            if (isLoopback && !validateHost(req, res))
                return;
            applyCorsHeaders(req, res, isLoopback);
            if (req.method === "OPTIONS") {
                res.statusCode = 204;
                res.end();
                return;
            }
            const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
            if (req.method === "GET" && urlPath === "/health") {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({
                    status: "ok",
                    server: "mcp2-core",
                    version: "0.3.0",
                    transport: "streamable-http",
                    auth_required: Boolean(bearerToken),
                }));
                return;
            }
            if (!urlPath.startsWith("/mcp")) {
                res.statusCode = 404;
                res.end("Not Found");
                return;
            }
            if (bearerToken) {
                const auth = String(req.headers.authorization ?? "");
                if (auth !== `Bearer ${bearerToken}`) {
                    res.statusCode = 401;
                    res.setHeader("WWW-Authenticate", "Bearer");
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify({ error: "Unauthorized" }));
                    return;
                }
            }
            void nodeHandler(req, res);
        });
        await new Promise((resolve) => {
            httpServer.listen(port, host, resolve);
        });
        console.error(`mcp2-server listening on http://${host}:${port}/mcp (MCP 2.0 streamable-http)`);
        const shutdown = () => {
            httpServer.close(() => {
                ctx.db.close();
                process.exit(0);
            });
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
        return;
    }
    throw new Error(`Unsupported transport: ${JSON.stringify(transport)}. Use stdio or streamable-http.`);
}
if (isDirectCliRun(import.meta.url)) {
    main().catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
