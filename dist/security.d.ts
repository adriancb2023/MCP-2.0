/** Workspace path sandboxing, atomic writes, and compact diff summaries. */
export declare function resolveSafePath(workspaceRoot: string, targetPath: string): string;
export declare function atomicWriteText(filePath: string, content: string): void;
export declare function summarizeDiff(before: string, after: string): {
    lines_added: number;
    lines_removed: number;
    total_lines: number;
    bytes: number;
};
/** Validate remote URL allowing HTTPS anywhere or HTTP only on loopback interfaces. */
export declare function assertHttpsOrLoopbackUrl(rawUrl: string, label?: string): URL;
