#!/usr/bin/env node
/** Standalone lazy single-query semantic search script (pure Node.js, no LLM required). */

import { queryMain } from "../dist/memory_engine/embed_cli.js";

queryMain(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
);
