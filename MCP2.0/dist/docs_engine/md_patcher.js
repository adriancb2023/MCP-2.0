/** Code-fence-aware Markdown section patcher. */
import fs from "node:fs";
import path from "node:path";
import { atomicWriteText, resolveSafePath, summarizeDiff } from "../security.js";
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
export function parseMarkdownSections(lines) {
    const rawHeadings = [];
    let inFence = false;
    let fenceChar = "";
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        const fenceMatch = FENCE_RE.exec(line);
        if (fenceMatch) {
            const marker = fenceMatch[1];
            if (!inFence) {
                inFence = true;
                fenceChar = marker[0];
            }
            else if (marker[0] === fenceChar) {
                inFence = false;
                fenceChar = "";
            }
            continue;
        }
        if (inFence)
            continue;
        const headingMatch = HEADING_RE.exec(line);
        if (headingMatch) {
            rawHeadings.push({
                line: i,
                level: headingMatch[1].length,
                title: headingMatch[2].trim(),
            });
        }
    }
    const sections = [];
    const totalLines = lines.length;
    for (let i = 0; i < rawHeadings.length; i += 1) {
        const current = rawHeadings[i];
        let endLine = totalLines;
        for (let j = i + 1; j < rawHeadings.length; j += 1) {
            if (rawHeadings[j].level <= current.level) {
                endLine = rawHeadings[j].line;
                break;
            }
        }
        sections.push({
            level: current.level,
            title: current.title,
            headingLine: current.line,
            endLine,
        });
    }
    return sections;
}
export function patchMarkdownSection(opts) {
    const mode = opts.mode ?? "upsert";
    if (!["replace", "append", "prepend", "upsert"].includes(mode)) {
        throw new Error(`Unsupported markdown section mode: ${JSON.stringify(mode)}`);
    }
    const target = resolveSafePath(opts.workspaceRoot, opts.path);
    let before = "";
    if (fs.existsSync(target)) {
        before = fs.readFileSync(target, "utf8");
    }
    else if (!(opts.createIfMissing ?? true)) {
        throw new Error(`Markdown file ${JSON.stringify(opts.path)} does not exist.`);
    }
    const cleanHeading = opts.section.replace(/^#+/, "").trim();
    if (!cleanHeading) {
        throw new Error("Section heading must not be empty.");
    }
    const lines = before ? before.split(/\r?\n/) : [];
    if (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
    }
    const sections = parseMarkdownSections(lines);
    const matched = sections.find((s) => s.title.toLowerCase() === cleanHeading.toLowerCase());
    const bodyLines = opts.content.replace(/\n+$/, "").split(/\r?\n/);
    let newLines;
    if (!matched) {
        if (mode === "replace") {
            throw new Error(`Section ${JSON.stringify(cleanHeading)} not found in ${opts.path}.`);
        }
        const lvl = Math.max(1, Math.min(opts.level ?? 2, 6));
        const prefixGap = lines.length > 0 && lines[lines.length - 1].trim() ? [""] : [];
        newLines = [...lines, ...prefixGap, `${"#".repeat(lvl)} ${cleanHeading}`, ...bodyLines];
    }
    else {
        const headerLine = lines[matched.headingLine];
        const existingBody = lines.slice(matched.headingLine + 1, matched.endLine);
        let updatedBody;
        if (mode === "replace" || mode === "upsert") {
            updatedBody = bodyLines;
        }
        else if (mode === "append") {
            const trimmed = [...existingBody];
            while (trimmed.length > 0 && !trimmed[trimmed.length - 1].trim())
                trimmed.pop();
            updatedBody = trimmed.length > 0 ? [...trimmed, ...bodyLines] : bodyLines;
        }
        else {
            const trimmed = [...existingBody];
            while (trimmed.length > 0 && !trimmed[0].trim())
                trimmed.shift();
            updatedBody = trimmed.length > 0 ? [...bodyLines, ...trimmed] : bodyLines;
        }
        const trailingGap = matched.endLine < lines.length ? [""] : [];
        newLines = [
            ...lines.slice(0, matched.headingLine),
            headerLine,
            ...updatedBody,
            ...trailingGap,
            ...lines.slice(matched.endLine),
        ];
    }
    const after = newLines.length > 0 ? `${newLines.join("\n").replace(/\n+$/, "")}\n` : "";
    const summary = summarizeDiff(before, after);
    if (!opts.dryRun) {
        atomicWriteText(target, after);
    }
    const relPath = path.relative(path.resolve(opts.workspaceRoot), target).replace(/\\/g, "/");
    return {
        op: "md.section",
        status: opts.dryRun ? "dry_run" : "ok",
        path: relPath,
        section: cleanHeading,
        lines: summary.total_lines,
        bytes: summary.bytes,
    };
}
