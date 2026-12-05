/** Comment-preserving YAML AST patcher and structured JSON patcher. */
import fs from "node:fs";
import { Ajv } from "ajv";
import YAML, { Document, isMap, isScalar, isSeq } from "yaml";
import { atomicWriteText, resolveSafePath, summarizeDiff } from "../security.js";
import { markdownToObject } from "./md_to_yaml.js";
const ajv = new Ajv({ allErrors: true, strict: false });
const FORBIDDEN_KEY_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
function assertSafeSegment(seg) {
    if (typeof seg === "string" && FORBIDDEN_KEY_SEGMENTS.has(seg)) {
        throw new Error(`Security error: key segment ${JSON.stringify(seg)} is forbidden.`);
    }
}
function isPlainObject(node) {
    return Boolean(node && typeof node === "object" && !Array.isArray(node) && !isMap(node) && !isSeq(node) && !isScalar(node));
}
function getMappingKeys(node) {
    if (isMap(node)) {
        return node.items
            .map((pair) => (isScalar(pair.key) ? String(pair.key.value) : String(pair.key ?? "")))
            .filter((k) => k.length > 0);
    }
    if (isPlainObject(node)) {
        return Object.keys(node);
    }
    return [];
}
function getMappingChild(node, key) {
    if (isMap(node)) {
        return node.get(key, true);
    }
    if (isPlainObject(node)) {
        return Object.prototype.hasOwnProperty.call(node, key) ? node[key] : undefined;
    }
    return undefined;
}
function isSequenceNode(node) {
    return isSeq(node) || Array.isArray(node);
}
function getSequenceChild(node, index) {
    if (isSeq(node)) {
        return node.get(index, true);
    }
    if (Array.isArray(node)) {
        return node[index];
    }
    return undefined;
}
function tokenizeKeyPath(keyPath) {
    const tokens = [];
    let buf = "";
    let i = 0;
    const flushUnquoted = () => {
        const cleaned = buf.replace(/^\.+|\.+$/g, "");
        if (cleaned.length > 0) {
            tokens.push({ kind: "unquoted", value: cleaned });
        }
        buf = "";
    };
    while (i < keyPath.length) {
        const ch = keyPath[i];
        if (ch === "\\" && i + 1 < keyPath.length) {
            buf += ch + keyPath[i + 1];
            i += 2;
            continue;
        }
        if (ch === "[") {
            flushUnquoted();
            i += 1;
            const first = keyPath[i];
            if (first === '"' || first === "'") {
                const quote = first;
                i += 1;
                let quotedVal = "";
                while (i < keyPath.length && keyPath[i] !== quote) {
                    if (keyPath[i] === "\\" && i + 1 < keyPath.length) {
                        quotedVal += keyPath[i + 1];
                        i += 2;
                    }
                    else {
                        quotedVal += keyPath[i];
                        i += 1;
                    }
                }
                if (keyPath[i] !== quote || keyPath[i + 1] !== "]") {
                    throw new Error(`Invalid bracket key syntax in ${JSON.stringify(keyPath)}.`);
                }
                i += 2;
                tokens.push({ kind: "quoted", value: quotedVal });
            }
            else {
                const closeIdx = keyPath.indexOf("]", i);
                if (closeIdx === -1) {
                    throw new Error(`Unclosed '[' in key path ${JSON.stringify(keyPath)}.`);
                }
                const rawInner = keyPath.slice(i, closeIdx).trim();
                i = closeIdx + 1;
                if (/^\d+$/.test(rawInner)) {
                    tokens.push({ kind: "index", value: Number.parseInt(rawInner, 10) });
                }
                else {
                    tokens.push({ kind: "quoted", value: rawInner });
                }
            }
            if (keyPath[i] === ".")
                i += 1;
            continue;
        }
        buf += ch;
        i += 1;
    }
    flushUnquoted();
    return tokens;
}
function consumeUnquotedSpan(startNode, span) {
    const segments = [];
    let curr = startNode;
    let pos = 0;
    while (pos < span.length) {
        while (pos < span.length && span[pos] === ".")
            pos += 1;
        if (pos >= span.length)
            break;
        const rem = span.slice(pos);
        const mapKeys = getMappingKeys(curr);
        let longestMatch = null;
        for (const candidate of mapKeys) {
            if (rem === candidate || rem.startsWith(`${candidate}.`)) {
                if (!longestMatch || candidate.length > longestMatch.length) {
                    longestMatch = candidate;
                }
            }
        }
        if (longestMatch !== null) {
            assertSafeSegment(longestMatch);
            segments.push(longestMatch);
            curr = getMappingChild(curr, longestMatch);
            pos += longestMatch.length;
            continue;
        }
        if (isSequenceNode(curr)) {
            const idxMatch = /^(\d+)(?:\.|$)/.exec(rem);
            if (idxMatch) {
                const idx = Number.parseInt(idxMatch[1], 10);
                segments.push(idx);
                curr = getSequenceChild(curr, idx);
                pos += idxMatch[1].length;
                continue;
            }
        }
        let seg = "";
        while (pos < span.length) {
            const ch = span[pos];
            if (ch === "\\" && pos + 1 < span.length && (span[pos + 1] === "." || span[pos + 1] === "\\")) {
                seg += span[pos + 1];
                pos += 2;
                continue;
            }
            if (ch === ".")
                break;
            seg += ch;
            pos += 1;
        }
        if (seg.length > 0) {
            assertSafeSegment(seg);
            segments.push(seg);
            curr = getMappingChild(curr, seg);
        }
    }
    return { segments, node: curr };
}
function resolveKeyPath(rootNode, rawKey) {
    if (Array.isArray(rawKey)) {
        if (rawKey.length === 0)
            throw new Error("Key path must not be empty.");
        return rawKey.map((seg) => {
            const s = String(seg);
            if (!s)
                throw new Error("Key path segment must not be empty.");
            assertSafeSegment(s);
            return s;
        });
    }
    const keyPath = String(rawKey ?? "").trim();
    if (!keyPath) {
        throw new Error("Key path must not be empty.");
    }
    // RFC 6901 JSON Pointer support (unless root literally defines that key)
    if (keyPath.startsWith("/") && getMappingChild(rootNode, keyPath) === undefined) {
        const rawParts = keyPath
            .slice(1)
            .split("/")
            .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
        if (rawParts.length === 0 || rawParts.some((p) => p.length === 0)) {
            throw new Error("Key path must not contain empty segments.");
        }
        const resolved = [];
        let curr = rootNode;
        for (const part of rawParts) {
            assertSafeSegment(part);
            if (isSequenceNode(curr) && /^\d+$/.test(part)) {
                const idx = Number.parseInt(part, 10);
                resolved.push(idx);
                curr = getSequenceChild(curr, idx);
            }
            else {
                resolved.push(part);
                curr = getMappingChild(curr, part);
            }
        }
        return resolved;
    }
    const tokens = tokenizeKeyPath(keyPath);
    const parts = [];
    let curr = rootNode;
    for (const tok of tokens) {
        if (tok.kind === "quoted") {
            assertSafeSegment(tok.value);
            parts.push(tok.value);
            curr = getMappingChild(curr, tok.value);
        }
        else if (tok.kind === "index") {
            parts.push(tok.value);
            curr = getSequenceChild(curr, tok.value);
        }
        else {
            const sub = consumeUnquotedSpan(curr, tok.value);
            parts.push(...sub.segments);
            curr = sub.node;
        }
    }
    if (parts.length === 0) {
        throw new Error("Key path must not be empty.");
    }
    return parts;
}
function validateAgainstSchema(data, workspaceRoot, schemaPath) {
    if (!schemaPath)
        return;
    const resolved = resolveSafePath(workspaceRoot, schemaPath);
    const schema = JSON.parse(fs.readFileSync(resolved, "utf8"));
    const validate = ajv.compile(schema);
    const valid = validate(data);
    if (!valid) {
        const msg = ajv.errorsText(validate.errors);
        throw new Error(`Schema validation failed (${schemaPath}): ${msg}`);
    }
}
function parseArrayIndex(seg) {
    if (typeof seg === "number" && Number.isInteger(seg) && seg >= 0)
        return seg;
    if (typeof seg === "string" && /^\d+$/.test(seg))
        return Number.parseInt(seg, 10);
    return null;
}
function formatKeyLabel(key) {
    return Array.isArray(key) ? key.join(".") : String(key ?? "");
}
function applyYamlChanges(doc, changes) {
    const changedKeys = [];
    for (const change of changes) {
        const parts = resolveKeyPath(doc.contents, change.key);
        const action = change.action;
        if (action === "set") {
            doc.setIn(parts, change.value);
        }
        else if (action === "delete") {
            doc.deleteIn(parts);
        }
        else if (action === "append") {
            const existing = doc.getIn(parts, true);
            const unique = change.unique ?? true;
            if (existing === undefined || existing === null) {
                doc.setIn(parts, [change.value]);
            }
            else if (isSeq(existing)) {
                const plainList = existing.toJSON();
                const already = unique && plainList.some((x) => JSON.stringify(x) === JSON.stringify(change.value));
                if (!already) {
                    existing.add(doc.createNode(change.value));
                }
            }
            else {
                throw new Error(`Key ${JSON.stringify(change.key)} is not a list.`);
            }
        }
        else if (action === "merge") {
            if (!change.value || typeof change.value !== "object" || Array.isArray(change.value)) {
                throw new Error("Merge action requires an object value.");
            }
            const existing = doc.getIn(parts, true);
            const entries = Object.entries(change.value);
            if (existing === undefined || existing === null) {
                doc.setIn(parts, change.value);
            }
            else if (isMap(existing)) {
                for (const [k, v] of entries) {
                    existing.set(k, doc.createNode(v));
                }
            }
            else {
                throw new Error(`Key ${JSON.stringify(change.key)} is not a mapping.`);
            }
        }
        else {
            throw new Error(`Unsupported patch action: ${JSON.stringify(action)}`);
        }
        changedKeys.push(formatKeyLabel(change.key));
    }
    return changedKeys;
}
function applyJsonChanges(root, changes) {
    const changedKeys = [];
    for (const change of changes) {
        const parts = resolveKeyPath(root, change.key);
        let parent = root;
        for (const seg of parts.slice(0, -1)) {
            const arrIdx = parseArrayIndex(seg);
            if (Array.isArray(parent) && arrIdx !== null) {
                parent = parent[arrIdx];
            }
            else if (parent && typeof parent === "object" && !Array.isArray(parent) && typeof seg === "string") {
                const obj = parent;
                if (obj[seg] === undefined || obj[seg] === null) {
                    if (change.action === "delete") {
                        parent = null;
                        break;
                    }
                    obj[seg] = {};
                }
                parent = obj[seg];
            }
            else {
                throw new Error(`Cannot traverse segment ${JSON.stringify(seg)} in ${formatKeyLabel(change.key)}`);
            }
        }
        if (parent === null || parent === undefined)
            continue;
        const leaf = parts[parts.length - 1];
        const leafIdx = parseArrayIndex(leaf);
        if (change.action === "set") {
            if (Array.isArray(parent) && leafIdx !== null) {
                parent[leafIdx] = change.value;
            }
            else if (typeof parent === "object") {
                parent[String(leaf)] = change.value;
            }
        }
        else if (change.action === "delete") {
            if (Array.isArray(parent) && leafIdx !== null) {
                parent.splice(leafIdx, 1);
            }
            else if (typeof parent === "object") {
                delete parent[String(leaf)];
            }
        }
        else if (change.action === "append") {
            if (typeof parent !== "object" || Array.isArray(parent)) {
                throw new Error(`Cannot append to key ${JSON.stringify(leaf)}`);
            }
            const obj = parent;
            const leafKey = String(leaf);
            const current = obj[leafKey];
            const unique = change.unique ?? true;
            if (current === undefined || current === null) {
                obj[leafKey] = [change.value];
            }
            else if (Array.isArray(current)) {
                const exists = unique && current.some((x) => JSON.stringify(x) === JSON.stringify(change.value));
                if (!exists)
                    current.push(change.value);
            }
            else {
                throw new Error(`Key ${JSON.stringify(leaf)} is not a list.`);
            }
        }
        else if (change.action === "merge") {
            if (typeof parent !== "object" ||
                Array.isArray(parent) ||
                !change.value ||
                typeof change.value !== "object" ||
                Array.isArray(change.value)) {
                throw new Error("Merge action requires object target and object value.");
            }
            const obj = parent;
            const leafKey = String(leaf);
            const current = obj[leafKey];
            if (current === undefined || current === null) {
                obj[leafKey] = { ...change.value };
            }
            else if (typeof current === "object" && !Array.isArray(current)) {
                Object.assign(current, change.value);
            }
            else {
                throw new Error(`Key ${JSON.stringify(leaf)} is not a mapping.`);
            }
        }
        else {
            throw new Error(`Unsupported patch action: ${JSON.stringify(change.action)}`);
        }
        changedKeys.push(formatKeyLabel(change.key));
    }
    return changedKeys;
}
export function patchYamlFile(opts) {
    const target = resolveSafePath(opts.workspaceRoot, opts.path);
    let before = "";
    let doc;
    if (fs.existsSync(target)) {
        before = fs.readFileSync(target, "utf8");
        doc = before.trim() ? YAML.parseDocument(before) : new Document({});
        if (doc.errors.length > 0) {
            throw new Error(`Invalid YAML in ${opts.path}: ${doc.errors[0]?.message}`);
        }
        if (doc.contents === null) {
            doc = new Document({});
        }
    }
    else if (opts.legacySourcePath) {
        const legacyTarget = resolveSafePath(opts.workspaceRoot, opts.legacySourcePath);
        if (fs.existsSync(legacyTarget)) {
            const legacyRaw = fs.readFileSync(legacyTarget, "utf8");
            if (opts.legacySourcePath.toLowerCase().endsWith(".json")) {
                const parsedJson = legacyRaw.trim() ? JSON.parse(legacyRaw) : {};
                doc = new Document(parsedJson);
            }
            else {
                doc = new Document(markdownToObject(legacyRaw));
            }
        }
        else if (opts.createIfMissing ?? true) {
            doc = new Document({});
        }
        else {
            throw new Error(`YAML file ${JSON.stringify(opts.path)} does not exist.`);
        }
    }
    else if (opts.createIfMissing ?? true) {
        doc = new Document({});
    }
    else {
        throw new Error(`YAML file ${JSON.stringify(opts.path)} does not exist.`);
    }
    const changedKeys = applyYamlChanges(doc, opts.changes);
    validateAgainstSchema(doc.toJSON(), opts.workspaceRoot, opts.validateSchema);
    const after = doc.toString();
    const summary = summarizeDiff(before, after);
    if (!opts.dryRun) {
        atomicWriteText(target, after);
    }
    const relPath = pathRelative(opts.workspaceRoot, target);
    return {
        op: "yaml.patch",
        status: opts.dryRun ? "dry_run" : "ok",
        path: relPath,
        ...(opts.legacySourcePath
            ? {
                converted_from: opts.legacySourcePath,
                conversion: opts.legacySourcePath.toLowerCase().endsWith(".json") ? "json->yaml" : "md->yaml",
            }
            : {}),
        changed_keys: changedKeys,
        ...summary,
    };
}
export function patchJsonFile(opts) {
    const target = resolveSafePath(opts.workspaceRoot, opts.path);
    let before = "";
    let data;
    if (fs.existsSync(target)) {
        before = fs.readFileSync(target, "utf8");
        data = before.trim() ? JSON.parse(before) : {};
    }
    else if (opts.createIfMissing ?? true) {
        data = {};
    }
    else {
        throw new Error(`JSON file ${JSON.stringify(opts.path)} does not exist.`);
    }
    const changedKeys = applyJsonChanges(data, opts.changes);
    validateAgainstSchema(data, opts.workspaceRoot, opts.validateSchema);
    const after = `${JSON.stringify(data, null, 2)}\n`;
    const summary = summarizeDiff(before, after);
    if (!opts.dryRun) {
        atomicWriteText(target, after);
    }
    const relPath = pathRelative(opts.workspaceRoot, target);
    return {
        op: "json.patch",
        status: opts.dryRun ? "dry_run" : "ok",
        path: relPath,
        changed_keys: changedKeys,
        ...summary,
    };
}
import nodePath from "node:path";
function pathRelative(root, target) {
    return nodePath.relative(nodePath.resolve(root), target).replace(/\\/g, "/");
}
