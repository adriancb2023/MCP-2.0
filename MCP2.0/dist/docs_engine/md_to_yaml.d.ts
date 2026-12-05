/**
 * Markdown/YAML routing and deterministic converters so `mcp2-core` outputs
 * clean `.yaml`/`.yml` and `.md` on disk while converting legacy `.json`/`.mdc` inputs.
 */
export declare const YAML_FILE_EXTENSIONS: Set<string>;
export declare const MARKDOWN_FILE_EXTENSIONS: Set<string>;
export declare const CONVERTIBLE_TO_YAML_EXTENSIONS: Set<string>;
export declare const YAML_PATCH_CONVERTIBLE_EXTENSIONS: Set<string>;
export interface DocTargetResolution {
    outputPath: string;
    outputFormat: "yaml" | "md" | null;
    convertedFrom: string | null;
    conversion: string | null;
}
/** Resolve target disk path so `mcp2-core` outputs `.yaml`/`.yml` and `.md` (converting `.json`/`.mdc` -> `.yaml` and `.markdown` -> `.md`). */
export declare function resolveDocTargetPath(relPath: string): DocTargetResolution;
export declare function toYamlTargetPath(relPath: string): {
    yamlPath: string;
    convertedFrom: string | null;
    conversion: string | null;
};
/** Parse a Markdown section body into structured YAML-friendly values (object, array, table, or text). */
export declare function structureMarkdownBody(body: string): unknown;
/** Convert Markdown (optionally with YAML frontmatter) into a structured object. */
export declare function markdownToObject(markdownText: string): Record<string, unknown>;
export declare function markdownToYaml(markdownText: string): string;
/** Apply a section upsert/replace/append/delete operation to a `.yaml` document (converting `.md` inputs). */
export declare function patchYamlFromMarkdownSection(opts: {
    workspaceRoot: string;
    yamlPath: string;
    legacySourcePath?: string | null;
    section: string;
    content: string;
    mode?: string;
    createIfMissing?: boolean;
    dryRun?: boolean;
}): Record<string, unknown>;
/** Convert structured YAML/JS data into clean readable Markdown (for `.md` template/export output). */
export declare function structuredDataToMarkdown(data: unknown): string;
