/** Eta template engine for token-saving document and configuration creation. */
export declare function isYamlFilePath(filePath: string): boolean;
export declare function isManagedDocFilePath(filePath: string): boolean;
export interface TemplateMeta {
    file: string;
    description: string;
    ext: string;
    harnesses?: string[];
    required: string[];
    optional: string[];
}
export declare const TEMPLATE_METADATA: Record<string, TemplateMeta>;
export declare class TemplateEngine {
    private readonly templatesDir;
    private readonly customDir;
    private readonly defaultEta;
    private readonly customEta;
    constructor(templatesDir: string, customDir?: string | null);
    catalog(extraDirs?: string[]): Array<Record<string, unknown>>;
    private buildTemplateCtx;
    private renderNativeMarkdownTemplate;
    render(templateName: string, variables?: Record<string, unknown>, extraDirs?: string[]): string;
    renderContent(opts: {
        template: string;
        vars?: Record<string, unknown>;
        format?: "md" | "yaml";
        extraDirs?: string[];
    }): string;
    createFile(opts: {
        workspaceRoot: string;
        path: string;
        template?: string;
        content?: string;
        vars?: Record<string, unknown>;
        extraDirs?: string[];
        overwrite?: boolean;
        dryRun?: boolean;
    }): Record<string, unknown>;
}
