/** Code-fence-aware Markdown section patcher. */
export interface MarkdownSection {
    level: number;
    title: string;
    headingLine: number;
    endLine: number;
}
export declare function parseMarkdownSections(lines: string[]): MarkdownSection[];
export declare function patchMarkdownSection(opts: {
    workspaceRoot: string;
    path: string;
    section: string;
    content: string;
    mode?: string;
    level?: number;
    createIfMissing?: boolean;
    dryRun?: boolean;
}): Record<string, unknown>;
