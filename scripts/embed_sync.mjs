#!/usr/bin/env node
/** Standalone batch embedding sync script (pure Node.js, no LLM required). */

import { syncMain } from "../dist/memory_engine/embed_cli.js";

syncMain(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
);
