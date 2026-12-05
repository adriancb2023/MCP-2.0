#!/usr/bin/env node
/** CLI entrypoint (`mcp2-server`) supporting stdio and stateless streamable-http (MCP 2.0). */

import http from "node:http";
import { parseArgs } from "node:util";
import { localhostHostValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { isDirectCliRun } from "./config.js";
import { createContext, createMcpServer } from "./server.js";

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      transport: { type: "string", default: "stdio" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "8765" },
      db: { type: "string" },
      workspace: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(
      "Usage: mcp2-server [--transport stdio|streamable-http] [--host 127.0.0.1] [--port 8765] [--db <path>] [--workspace <dir>]"
    );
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
    const mcpHandler = createMcpHandler(() => createMcpServer(ctx));
    const nodeHandler = toNodeHandler(mcpHandler);
    const validateHost = localhostHostValidation();

    const httpServer = http.createServer((req, res) => {
      if (host === "127.0.0.1" || host === "localhost") {
        if (!validateHost(req, res)) return;
      }
      if (!req.url?.startsWith("/mcp")) {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }
      void nodeHandler(req, res);
    });

    await new Promise<void>((resolve) => {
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
