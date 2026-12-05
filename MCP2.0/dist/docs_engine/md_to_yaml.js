/**
 * Markdown/YAML routing and deterministic converters so `mcp2-core` outputs
 * clean `.yaml`/`.yml` and `.md` on disk while converting legacy `.json`/`.mdc` inputs.
 */
import fs from "node:fs";
import path from "node:path";
import YAML, { Document, isMap, isScalar, isSeq } from "yaml";
import { atomicWriteText, resolveSafePath, summarizeDiff } from "../security.js";
import { parseMarkdownSections } from "./md_patcher.js";
export const YAML_FILE_EXTENSIONS = new Set([".yaml", ".yml"]);
export const MARKDOWN_FILE_EXTENSIONS = new Set([".md", ".markdown"]);
export const CONVERTIBLE_TO_YAML_EXTENSIONS = new Set([".json", ".mdc"]);
export const YAML_PATCH_CONVERTIBLE_EXTENSIONS = new Set([".md", ".markdown", ".mdc", ".json"]);
/** Resolve target disk path so `mcp2-core` outputs `.yaml`/`.yml` and `.md` (converting `.json`/`.mdc` -> `.yaml` and `.markdown` -> `.md`). */
export function resolveDocTargetPath(relPath) {
    const norm = relPath.replace(/\\/g, "/");
    const ext = path.posix.extname(norm).toLowerCase();
    if (YAML_FILE_EXTENSIONS.has(ext)) {
        return { outputPath: norm, outputFormat: "yaml", convertedFrom: null, conversion: null };
    }
    if (ext === ".md") {
        return { outputPath: norm, outputFormat: "md", convertedFrom: null, conversion: null };
    }
    const stem = norm.slice(0, norm.length - ext.length);
    if (ext === ".markdown") {
        return {
            outputPath: `${stem}.md`,
            outputFormat: "md",
            convertedFrom: norm,
            conversion: "markdown->md",
        };
    }
    if (CONVERTIBLE_TO_YAML_EXTENSIONS.has(ext)) {
        return {
            outputPath: `${stem}.yaml`,
            outputFormat: "yaml",
            convertedFrom: norm,
            conversion: `${ext.slice(1)}->yaml`,
        };
    }
    return { outputPath: norm, outputFormat: null, convertedFrom: null, conversion: null };
}
export function toYamlTargetPath(relPath) {
    const norm = relPath.replace(/\\/g, "/");
    const ext = path.posix.extname(norm).toLowerCase();
    if (YAML_FILE_EXTENSIONS.has(ext)) {
        return { yamlPath: norm, convertedFrom: null, conversion: null };
    }
    if (YAML_PATCH_CONVERTIBLE_EXTENSIONS.has(ext)) {
        const stem = norm.slice(0, norm.length - ext.length);
        return {
            yamlPath: `${stem}.yaml`,
            convertedFrom: norm,
            conversion: `${ext.slice(1)}->yaml`,
        };
    }
    return { yamlPath: norm, convertedFrom: null, conversion: null };
}
function parseBulletKeyValue(line) {
    const boldMatch = /^[-*]\s+\*\*([^:*]+?):?\*\*\s*:?\s*(.+)$/.exec(line);
    if (boldMatch) {
        return [boldMatch[1].trim(), coerceScalar(boldMatch[2].trim())];
    }
    const plainMatch = /^[-*]\s+([A-Za-z0-9_.-]{1,40}):\s+(.+)$/.exec(line);
    if (plainMatch) {
        return [plainMatch[1].trim(), coerceScalar(plainMatch[2].trim())];
    }
    return null;
}
function coerceScalar(raw) {
    const unquoted = raw.replace(/^`(.+)`$/, "$1").trim();
    if (unquoted === "true")
        return true;
    if (unquoted === "false")
        return false;
    if (/^-?\d+(\.\d+)?$/.test(unquoted))
        return Number(unquoted);
    return unquoted;
}
function splitTableRow(line) {
    const clean = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    return clean.split("|").map((c) => c.trim());
}
function parseMarkdownTable(nonEmptyLines) {
    if (nonEmptyLines.length < 2)
        return null;
    if (!nonEmptyLines.every((l) => l.includes("|")))
        return null;
    const sepCells = splitTableRow(nonEmptyLines[1]);
    if (sepCells.length === 0 || !sepCells.every((c) => /^:?-{2,}:?$/.test(c))) {
        return null;
    }
    const headers = splitTableRow(nonEmptyLines[0]);
    if (headers.length === 0 || headers.some((h) => !h))
        return null;
    const rows = [];
    for (const dataLine of nonEmptyLines.slice(2)) {
        const cells = splitTableRow(dataLine);
        const obj = {};
        for (let i = 0; i < headers.length; i += 1) {
            obj[headers[i]] = coerceScalar(cells[i] ?? "");
        }
        rows.push(obj);
    }
    return rows;
}
/** Parse a Markdown section body into structured YAML-friendly values (object, array, table, or text). */
export function structureMarkdownBody(body) {
    const trimmed = body.trim();
    if (!trimmed)
        return "";
    const lines = trimmed.split(/\r?\n/);
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
    if (nonEmpty.length === 0)
        return "";
    const tableRows = parseMarkdownTable(nonEmpty);
    if (tableRows) {
        return tableRows;
    }
    const bulletRe = /^([-*]|\d+\.)\s+(.+)$/;
    const isPureList = nonEmpty.every((l) => bulletRe.test(l));
    if (isPureList) {
        const kvPairs = nonEmpty.map((l) => parseBulletKeyValue(l));
        if (kvPairs.every((pair) => pair !== null)) {
            const obj = {};
            for (const pair of kvPairs) {
                obj[pair[0]] = pair[1];
            }
            return obj;
        }
        return nonEmpty.map((l) => bulletRe.exec(l)[2].trim());
    }
    // Separate prose vs trailing list when mixed without code fences
    const prose = [];
    const rawBullets = [];
    let inFence = false;
    for (const line of lines) {
        const t = line.trim();
        if (/^(`{3,}|~{3,})/.test(t)) {
            inFence = !inFence;
            prose.push(line);
            continue;
        }
        if (!inFence && bulletRe.test(t) && (prose.length > 0 || rawBullets.length > 0)) {
            rawBullets.push(t);
        }
        else {
            prose.push(line);
        }
    }
    if (rawBullets.length > 0 && prose.join("\n").trim()) {
        const kvPairs = rawBullets.map((l) => parseBulletKeyValue(l));
        if (kvPairs.every((pair) => pair !== null)) {
            const details = {};
            for (const pair of kvPairs) {
                details[pair[0]] = pair[1];
            }
            return {
                summary: prose.join("\n").trim(),
                details,
            };
        }
        return {
            summary: prose.join("\n").trim(),
            items: rawBullets.map((l) => bulletRe.exec(l)[2].trim()),
        };
    }
    return trimmed;
}
function splitFrontmatter(markdownText) {
    const normalized = markdownText.replace(/\r\n/g, "\n");
    const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
    if (!match) {
        return { frontmatter: null, body: normalized };
    }
    try {
        const parsed = YAML.parse(match[1] ?? "");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return {
                frontmatter: parsed,
                body: match[2] ?? "",
            };
        }
    }
    catch {
        // Ignore invalid YAML frontmatter and parse full body as Markdown.
    }
    return { frontmatter: null, body: normalized };
}
/** Convert Markdown (optionally with YAML frontmatter) into a structured object. */
export function markdownToObject(markdownText) {
    const { frontmatter, body } = splitFrontmatter(markdownText);
    const lines = body.split("\n");
    const sections = parseMarkdownSections(lines);
    const out = { ...(frontmatter ?? {}) };
    if (sections.length === 0) {
        const clean = body.trim();
        if (clean)
            out.content = structureMarkdownBody(clean);
        return out;
    }
    const firstHeadingLine = sections[0].headingLine;
    const preamble = lines.slice(0, firstHeadingLine).join("\n").trim();
    if (preamble) {
        out.summary = structureMarkdownBody(preamble);
    }
    const structuredSections = {};
    const stack = [{ level: 1, childMap: structuredSections }];
    for (let i = 0; i < sections.length; i += 1) {
        const sec = sections[i];
        const bodyStart = sec.headingLine + 1;
        const nextHeadingLine = i + 1 < sections.length ? sections[i + 1].headingLine : lines.length;
        const rawBody = lines.slice(bodyStart, nextHeadingLine).join("\n").trim();
        if (sec.level === 1 && !out.title) {
            out.title = sec.title;
            if (rawBody) {
                const structured = structureMarkdownBody(rawBody);
                if (structured && typeof structured === "object" && !Array.isArray(structured)) {
                    out.metadata = structured;
                }
                else {
                    out.summary = out.summary ?? structured;
                }
            }
            continue;
        }
        while (stack.length > 1 && stack[stack.length - 1].level >= sec.level) {
            stack.pop();
        }
        const parent = stack[stack.length - 1];
        if (!parent.childMap) {
            const prevVal = parent.parentMap[parent.key];
            const nextMap = prevVal !== undefined && prevVal !== "" ? { _overview: prevVal } : {};
            parent.parentMap[parent.key] = nextMap;
            parent.childMap = nextMap;
        }
        const structuredBody = rawBody ? structureMarkdownBody(rawBody) : "";
        parent.childMap[sec.title] = structuredBody;
        stack.push({
            level: sec.level,
            parentMap: parent.childMap,
            key: sec.title,
            childMap: null,
        });
    }
    if (Object.keys(structuredSections).length > 0) {
        out.sections = structuredSections;
    }
    return out;
}
export function markdownToYaml(markdownText) {
    return YAML.stringify(markdownToObject(markdownText), { indent: 2 });
}
const FORBIDDEN_SECTION_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
function assertSafeSectionSegments(segments) {
    for (const seg of segments) {
        if (FORBIDDEN_SECTION_SEGMENTS.has(seg)) {
            throw new Error(`Security error: key segment ${JSON.stringify(seg)} is forbidden.`);
        }
    }
}
function isPlainRecord(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function parseHeaderlessTableRows(rawContent, headers) {
    if (headers.length === 0)
        return null;
    const nonEmpty = rawContent
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    if (nonEmpty.length === 0)
        return null;
    if (!nonEmpty.every((l) => l.includes("|")))
        return null;
    const rows = [];
    for (const line of nonEmpty) {
        const cells = splitTableRow(line);
        if (cells.length !== headers.length)
            return null;
        const row = {};
        for (let i = 0; i < headers.length; i += 1) {
            row[headers[i]] = coerceScalar(cells[i] ?? "");
        }
        rows.push(row);
    }
    return rows;
}
function parseSectionContent(rawContent) {
    const normalized = rawContent.replace(/\r\n/g, "\n");
    const headings = parseMarkdownSections(normalized.split("\n"));
    if (headings.some((h) => h.level >= 2)) {
        const parsedObj = markdownToObject(rawContent);
        if (!parsedObj.title && isPlainRecord(parsedObj.sections)) {
            return parsedObj.summary !== undefined
                ? { _overview: parsedObj.summary, ...parsedObj.sections }
                : parsedObj.sections;
        }
    }
    return structureMarkdownBody(rawContent);
}
function findNestedSectionPath(sectionsNode, targetName) {
    if (sectionsNode.has(targetName)) {
        return ["sections", targetName];
    }
    const queue = [];
    for (const pair of sectionsNode.items) {
        if (isMap(pair.value)) {
            const keyStr = isScalar(pair.key) ? String(pair.key.value) : String(pair.key ?? "");
            if (keyStr) {
                queue.push({ map: pair.value, path: ["sections", keyStr] });
            }
        }
    }
    while (queue.length > 0) {
        const current = queue.shift();
        if (current.map.has(targetName)) {
            return [...current.path, targetName];
        }
        for (const pair of current.map.items) {
            if (isMap(pair.value)) {
                const keyStr = isScalar(pair.key) ? String(pair.key.value) : String(pair.key ?? "");
                if (keyStr) {
                    queue.push({ map: pair.value, path: [...current.path, keyStr] });
                }
            }
        }
    }
    return null;
}
function resolveSectionTargetPath(sectionsNode, cleanSection) {
    if (sectionsNode.has(cleanSection)) {
        assertSafeSectionSegments([cleanSection]);
        return ["sections", cleanSection];
    }
    if (cleanSection.includes(" > ")) {
        const explicitParts = cleanSection
            .split(/\s+>\s+/)
            .map((s) => s.trim())
            .filter(Boolean);
        if (explicitParts.length > 1) {
            assertSafeSectionSegments(explicitParts);
            return ["sections", ...explicitParts];
        }
    }
    const nested = findNestedSectionPath(sectionsNode, cleanSection);
    if (nested) {
        assertSafeSectionSegments(nested);
        return nested;
    }
    assertSafeSectionSegments([cleanSection]);
    return ["sections", cleanSection];
}
function ensureMapParentsForPath(doc, targetPath) {
    for (let i = 1; i < targetPath.length - 1; i += 1) {
        const prefix = targetPath.slice(0, i + 1);
        const node = doc.getIn(prefix, true);
        if (node === undefined || node === null) {
            doc.setIn(prefix, doc.createNode({}));
        }
        else if (!isMap(node)) {
            const prevVal = isScalar(node)
                ? String(node.value ?? "")
                : isSeq(node)
                    ? node.toJSON()
                    : node;
            const promoted = prevVal !== "" && prevVal !== null && prevVal !== undefined ? { _overview: prevVal } : {};
            doc.setIn(prefix, doc.createNode(promoted));
        }
    }
}
function appendToSectionNode(doc, targetPath, rawContent, structuredValue) {
    ensureMapParentsForPath(doc, targetPath);
    const existing = doc.getIn(targetPath, true);
    if (existing === undefined ||
        existing === null ||
        (isScalar(existing) && String(existing.value ?? "") === "")) {
        doc.setIn(targetPath, doc.createNode(structuredValue));
        return;
    }
    if (isSeq(existing)) {
        const existingJson = existing.toJSON();
        let itemsToAdd;
        if (Array.isArray(structuredValue)) {
            itemsToAdd = structuredValue;
        }
        else if (typeof structuredValue === "string" &&
            existingJson.length > 0 &&
            isPlainRecord(existingJson[0])) {
            const headerlessRows = parseHeaderlessTableRows(rawContent, Object.keys(existingJson[0]));
            itemsToAdd = headerlessRows ?? [structuredValue];
        }
        else {
            itemsToAdd = [structuredValue];
        }
        for (const entry of itemsToAdd) {
            existing.add(doc.createNode(entry));
        }
        return;
    }
    if (isMap(existing)) {
        const hasSubheadings = parseMarkdownSections(rawContent.replace(/\r\n/g, "\n").split("\n")).some((h) => h.level >= 2);
        if (isPlainRecord(structuredValue)) {
            const detailsNode = existing.get("details", true);
            if (!hasSubheadings && existing.items.length <= 2 && isMap(detailsNode)) {
                for (const [k, v] of Object.entries(structuredValue)) {
                    detailsNode.set(k, doc.createNode(v));
                }
            }
            else {
                for (const [k, v] of Object.entries(structuredValue)) {
                    existing.set(k, doc.createNode(v));
                }
            }
            return;
        }
        if (Array.isArray(structuredValue)) {
            const itemsNode = existing.get("items", true);
            if (isSeq(itemsNode)) {
                for (const entry of structuredValue) {
                    itemsNode.add(doc.createNode(entry));
                }
            }
            else if (!existing.has("items")) {
                existing.set("items", doc.createNode(structuredValue));
            }
            else {
                throw new Error(`Cannot append list items to non-list "items" field in ${targetPath.join(".")}.`);
            }
            return;
        }
        const summaryNode = existing.get("summary", true);
        if (isScalar(summaryNode)) {
            summaryNode.value = `${String(summaryNode.value ?? "").trimEnd()}\n${rawContent.trim()}`;
            return;
        }
        const overviewNode = existing.get("_overview", true);
        if (isScalar(overviewNode)) {
            overviewNode.value = `${String(overviewNode.value ?? "").trimEnd()}\n${rawContent.trim()}`;
            return;
        }
        const itemsNode = existing.get("items", true);
        if (isSeq(itemsNode)) {
            itemsNode.add(doc.createNode(rawContent.trim()));
            return;
        }
        const notesNode = existing.get("notes", true);
        if (isSeq(notesNode)) {
            notesNode.add(doc.createNode(rawContent.trim()));
        }
        else if (isScalar(notesNode)) {
            notesNode.value = `${String(notesNode.value ?? "").trimEnd()}\n${rawContent.trim()}`;
        }
        else {
            existing.set("notes", doc.createNode(rawContent.trim()));
        }
        return;
    }
    const prevText = isScalar(existing) ? String(existing.value ?? "") : String(existing);
    if (Array.isArray(structuredValue)) {
        doc.setIn(targetPath, doc.createNode({ summary: prevText.trim(), items: structuredValue }));
    }
    else if (isPlainRecord(structuredValue)) {
        doc.setIn(targetPath, doc.createNode({ _overview: prevText.trim(), ...structuredValue }));
    }
    else {
        doc.setIn(targetPath, doc.createNode(`${prevText.trimEnd()}\n${rawContent.trim()}`));
    }
}
/** Apply a section upsert/replace/append/delete operation to a `.yaml` document (converting `.md` inputs). */
export function patchYamlFromMarkdownSection(opts) {
    const mode = (opts.mode ?? "upsert").toLowerCase();
    if (!["replace", "append", "upsert", "delete"].includes(mode)) {
        throw new Error(`Unsupported section mode: ${JSON.stringify(opts.mode)}`);
    }
    const cleanSection = opts.section.trim();
    if (!cleanSection) {
        throw new Error("Section title must not be empty.");
    }
    const target = resolveSafePath(opts.workspaceRoot, opts.yamlPath);
    let before = "";
    let doc;
    if (fs.existsSync(target)) {
        before = fs.readFileSync(target, "utf8");
        doc = before.trim() ? YAML.parseDocument(before) : new Document({});
        if (doc.errors.length > 0 || doc.contents === null) {
            doc = new Document({});
        }
    }
    else if (opts.legacySourcePath) {
        const legacyTarget = resolveSafePath(opts.workspaceRoot, opts.legacySourcePath);
        if (fs.existsSync(legacyTarget)) {
            const legacyMd = fs.readFileSync(legacyTarget, "utf8");
            doc = new Document(markdownToObject(legacyMd));
        }
        else if (opts.createIfMissing ?? true) {
            doc = new Document({});
        }
        else {
            throw new Error(`Target file ${JSON.stringify(opts.yamlPath)} does not exist.`);
        }
    }
    else if (opts.createIfMissing ?? true) {
        doc = new Document({});
    }
    else {
        throw new Error(`Target file ${JSON.stringify(opts.yamlPath)} does not exist.`);
    }
    let sectionsNode = doc.getIn(["sections"], true);
    if (!sectionsNode || !isMap(sectionsNode)) {
        if (mode === "delete") {
            doc.deleteIn(["sections", cleanSection]);
        }
        else {
            doc.setIn(["sections"], doc.createNode({}));
            sectionsNode = doc.getIn(["sections"], true);
        }
    }
    const targetPath = sectionsNode && isMap(sectionsNode)
        ? resolveSectionTargetPath(sectionsNode, cleanSection)
        : ["sections", cleanSection];
    const structuredValue = parseSectionContent(opts.content);
    if (mode === "delete") {
        doc.deleteIn(targetPath);
    }
    else if (mode === "append") {
        appendToSectionNode(doc, targetPath, opts.content, structuredValue);
    }
    else {
        ensureMapParentsForPath(doc, targetPath);
        doc.setIn(targetPath, doc.createNode(structuredValue));
    }
    const after = doc.toString();
    const summary = summarizeDiff(before, after);
    if (!opts.dryRun) {
        atomicWriteText(target, after);
    }
    const relPath = path.relative(path.resolve(opts.workspaceRoot), target).replace(/\\/g, "/");
    return {
        op: "yaml.patch",
        status: opts.dryRun ? "dry_run" : "ok",
        path: relPath,
        section: cleanSection,
        mode,
        ...(opts.legacySourcePath
            ? { converted_from: opts.legacySourcePath, conversion: "md->yaml" }
            : {}),
        ...summary,
    };
}
function formatTableCell(val) {
    if (val === null || val === undefined)
        return "";
    if (Array.isArray(val))
        return val.map((x) => String(x)).join(", ");
    if (typeof val === "object")
        return JSON.stringify(val);
    return String(val).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}
function renderMarkdownValue(val, level) {
    if (val === null || val === undefined)
        return [];
    if (typeof val !== "object") {
        return [String(val)];
    }
    if (Array.isArray(val)) {
        if (val.length === 0)
            return [];
        if (val.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
            const headers = Array.from(new Set(val.flatMap((row) => Object.keys(row))));
            if (headers.length > 0 && headers.length <= 8) {
                const lines = [
                    `| ${headers.join(" | ")} |`,
                    `| ${headers.map(() => "---").join(" | ")} |`,
                ];
                for (const row of val) {
                    lines.push(`| ${headers.map((h) => formatTableCell(row[h])).join(" | ")} |`);
                }
                return lines;
            }
        }
        return val.map((item) => item && typeof item === "object" ? `- ${JSON.stringify(item)}` : `- ${String(item)}`);
    }
    const obj = val;
    const lines = [];
    const headingPrefix = "#".repeat(Math.min(Math.max(level, 2), 6));
    const scalars = [];
    const nested = [];
    for (const [k, v] of Object.entries(obj)) {
        if (v === null || v === undefined || v === "")
            continue;
        if (typeof v === "object")
            nested.push([k, v]);
        else
            scalars.push([k, v]);
    }
    for (const [k, v] of scalars) {
        lines.push(`- **${k}:** ${String(v)}`);
    }
    for (const [k, v] of nested) {
        if (lines.length > 0)
            lines.push("");
        lines.push(`${headingPrefix} ${k}`);
        lines.push("");
        lines.push(...renderMarkdownValue(v, level + 1));
    }
    return lines;
}
/** Convert structured YAML/JS data into clean readable Markdown (for `.md` template/export output). */
export function structuredDataToMarkdown(data) {
    if (data === null || data === undefined)
        return "\n";
    if (typeof data !== "object" || Array.isArray(data)) {
        return `${renderMarkdownValue(data, 2).join("\n")}\n`;
    }
    const rec = data;
    if (String(rec.kind ?? "") === "adr") {
        const out = [`# ADR ${String(rec.number ?? "0001")}: ${String(rec.title ?? "Decision")}`, ""];
        if (rec.status)
            out.push(`- **Status:** ${String(rec.status)}`);
        if (rec.date)
            out.push(`- **Date:** ${String(rec.date)}`);
        if (rec.supersedes)
            out.push(`- **Supersedes:** ${String(rec.supersedes)}`);
        if (Array.isArray(rec.tags) && rec.tags.length > 0) {
            out.push(`- **Tags:** ${rec.tags.map((t) => String(t)).join(", ")}`);
        }
        if (rec.context) {
            out.push("", "## Context", "", String(rec.context));
        }
        if (rec.decision) {
            out.push("", "## Decision", "", String(rec.decision));
        }
        if (Array.isArray(rec.consequences) && rec.consequences.length > 0) {
            out.push("", "## Consequences", "", ...rec.consequences.map((c) => `- ${String(c)}`));
        }
        return `${out.join("\n").replace(/\n+$/, "")}\n`;
    }
    const out = [];
    const headingTitle = rec.title ?? rec.name;
    if (typeof headingTitle === "string" && headingTitle.trim()) {
        out.push(`# ${headingTitle.trim()}`, "");
    }
    else if (typeof rec.kind === "string" && rec.kind.trim()) {
        const label = rec.kind
            .trim()
            .replace(/[_-]+/g, " ")
            .replace(/\b\w/g, (c) => c.toUpperCase());
        out.push(`# ${label}`, "");
    }
    const bodyRecord = {};
    for (const [k, v] of Object.entries(rec)) {
        if ((k === "title" || k === "name") && v === headingTitle)
            continue;
        bodyRecord[k] = v;
    }
    if (bodyRecord.sections && isPlainRecord(bodyRecord.sections)) {
        const sectionsMap = bodyRecord.sections;
        delete bodyRecord.sections;
        const headLines = renderMarkdownValue(bodyRecord, 2);
        if (headLines.length > 0)
            out.push(...headLines, "");
        for (const [secTitle, secVal] of Object.entries(sectionsMap)) {
            out.push(`## ${secTitle}`, "", ...renderMarkdownValue(secVal, 3), "");
        }
    }
    else {
        out.push(...renderMarkdownValue(bodyRecord, 2));
    }
    return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
