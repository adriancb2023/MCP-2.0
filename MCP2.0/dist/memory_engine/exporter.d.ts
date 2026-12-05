/** Export SQLite memory and code knowledge into workspace Markdown/YAML files. */
import { TemplateEngine } from "../docs_engine/templates.js";
import { Database } from "./db.js";
export declare class MemoryExporter {
    private readonly db;
    private readonly templates;
    constructor(db: Database, templates: TemplateEngine);
    exportDocs(opts: {
        workspaceRoot: string;
        path: string;
        dataset?: string;
        projectId?: string | null;
        fmt?: string;
        dryRun?: boolean;
    }): Record<string, unknown>;
}
