/** Comment-preserving YAML AST patcher and structured JSON patcher. */
export interface PatchChange {
    action: "set" | "delete" | "append" | "merge";
    key: string | string[];
    value?: unknown;
    unique?: boolean;
}
export declare function patchYamlFile(opts: {
    workspaceRoot: string;
    path: string;
    changes: PatchChange[];
    createIfMissing?: boolean;
    validateSchema?: string | null;
    legacySourcePath?: string | null;
    dryRun?: boolean;
}): Record<string, unknown>;
export declare function patchJsonFile(opts: {
    workspaceRoot: string;
    path: string;
    changes: PatchChange[];
    createIfMissing?: boolean;
    validateSchema?: string | null;
    dryRun?: boolean;
}): Record<string, unknown>;
