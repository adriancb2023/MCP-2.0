/** Comment-preserving YAML AST patcher and structured JSON patcher. */

import fs from "node:fs";
import { Ajv } from "ajv";
import YAML, { Document, isMap, isSeq } from "yaml";

import { atomicWriteText, resolveSafePath, summarizeDiff } from "../security.js";

export interface PatchChange {
  action: "set" | "delete" | "append" | "merge";
  key: string;
  value?: unknown;
  unique?: boolean;
}

const ajv = new Ajv({ allErrors: true, strict: false });

function splitKeyPath(keyPath: string): string[] {
  const parts = keyPath.split(".").filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new Error("Key path must not be empty.");
  }
  return parts;
}

function validateAgainstSchema(
  data: unknown,
  workspaceRoot: string,
  schemaPath?: string | null
): void {
  if (!schemaPath) return;
  const resolved = resolveSafePath(workspaceRoot, schemaPath);
  const schema = JSON.parse(fs.readFileSync(resolved, "utf8")) as Record<string, unknown>;
  const validate = ajv.compile(schema);
  const valid = validate(data);
  if (!valid) {
    const msg = ajv.errorsText(validate.errors);
    throw new Error(`Schema validation failed (${schemaPath}): ${msg}`);
  }
}

function applyYamlChanges(doc: Document, changes: PatchChange[]): string[] {
  const changedKeys: string[] = [];
  for (const change of changes) {
    const parts = splitKeyPath(String(change.key ?? ""));
    const action = change.action;

    if (action === "set") {
      doc.setIn(parts, change.value);
    } else if (action === "delete") {
      doc.deleteIn(parts);
    } else if (action === "append") {
      const existing = doc.getIn(parts, true);
      const unique = change.unique ?? true;
      if (existing === undefined || existing === null) {
        doc.setIn(parts, [change.value]);
      } else if (isSeq(existing)) {
        const plainList = existing.toJSON() as unknown[];
        const already = unique && plainList.some((x) => JSON.stringify(x) === JSON.stringify(change.value));
        if (!already) {
          existing.add(doc.createNode(change.value));
        }
      } else {
        throw new Error(`Key ${JSON.stringify(change.key)} is not a list.`);
      }
    } else if (action === "merge") {
      if (!change.value || typeof change.value !== "object" || Array.isArray(change.value)) {
        throw new Error("Merge action requires an object value.");
      }
      const existing = doc.getIn(parts, true);
      const entries = Object.entries(change.value as Record<string, unknown>);
      if (existing === undefined || existing === null) {
        doc.setIn(parts, change.value);
      } else if (isMap(existing)) {
        for (const [k, v] of entries) {
          existing.set(k, doc.createNode(v));
        }
      } else {
        throw new Error(`Key ${JSON.stringify(change.key)} is not a mapping.`);
      }
    } else {
      throw new Error(`Unsupported patch action: ${JSON.stringify(action)}`);
    }

    changedKeys.push(change.key);
  }
  return changedKeys;
}

function applyJsonChanges(root: Record<string, unknown>, changes: PatchChange[]): string[] {
  const changedKeys: string[] = [];
  for (const change of changes) {
    const parts = splitKeyPath(String(change.key ?? ""));
    let parent: unknown = root;

    for (const seg of parts.slice(0, -1)) {
      if (parent && typeof parent === "object" && !Array.isArray(parent)) {
        const obj = parent as Record<string, unknown>;
        if (obj[seg] === undefined || obj[seg] === null) {
          if (change.action === "delete") {
            parent = null;
            break;
          }
          obj[seg] = {};
        }
        parent = obj[seg];
      } else if (Array.isArray(parent) && /^\d+$/.test(seg)) {
        parent = parent[Number.parseInt(seg, 10)];
      } else {
        throw new Error(`Cannot traverse segment ${JSON.stringify(seg)} in ${change.key}`);
      }
    }
    if (parent === null || parent === undefined) continue;

    const leaf = parts[parts.length - 1]!;
    if (change.action === "set") {
      if (Array.isArray(parent) && /^\d+$/.test(leaf)) {
        parent[Number.parseInt(leaf, 10)] = change.value;
      } else if (typeof parent === "object") {
        (parent as Record<string, unknown>)[leaf] = change.value;
      }
    } else if (change.action === "delete") {
      if (Array.isArray(parent) && /^\d+$/.test(leaf)) {
        parent.splice(Number.parseInt(leaf, 10), 1);
      } else if (typeof parent === "object") {
        delete (parent as Record<string, unknown>)[leaf];
      }
    } else if (change.action === "append") {
      if (typeof parent !== "object" || Array.isArray(parent)) {
        throw new Error(`Cannot append to key ${JSON.stringify(leaf)}`);
      }
      const obj = parent as Record<string, unknown>;
      const current = obj[leaf];
      const unique = change.unique ?? true;
      if (current === undefined || current === null) {
        obj[leaf] = [change.value];
      } else if (Array.isArray(current)) {
        const exists = unique && current.some((x) => JSON.stringify(x) === JSON.stringify(change.value));
        if (!exists) current.push(change.value);
      } else {
        throw new Error(`Key ${JSON.stringify(leaf)} is not a list.`);
      }
    } else if (change.action === "merge") {
      if (
        typeof parent !== "object" ||
        Array.isArray(parent) ||
        !change.value ||
        typeof change.value !== "object" ||
        Array.isArray(change.value)
      ) {
        throw new Error("Merge action requires object target and object value.");
      }
      const obj = parent as Record<string, unknown>;
      const current = obj[leaf];
      if (current === undefined || current === null) {
        obj[leaf] = { ...(change.value as Record<string, unknown>) };
      } else if (typeof current === "object" && !Array.isArray(current)) {
        Object.assign(current, change.value);
      } else {
        throw new Error(`Key ${JSON.stringify(leaf)} is not a mapping.`);
      }
    } else {
      throw new Error(`Unsupported patch action: ${JSON.stringify(change.action)}`);
    }

    changedKeys.push(change.key);
  }
  return changedKeys;
}

export function patchYamlFile(opts: {
  workspaceRoot: string;
  path: string;
  changes: PatchChange[];
  createIfMissing?: boolean;
  validateSchema?: string | null;
  dryRun?: boolean;
}): Record<string, unknown> {
  const target = resolveSafePath(opts.workspaceRoot, opts.path);
  let before = "";
  let doc: Document;

  if (fs.existsSync(target)) {
    before = fs.readFileSync(target, "utf8");
    doc = before.trim() ? YAML.parseDocument(before) : new Document({});
    if (doc.errors.length > 0) {
      throw new Error(`Invalid YAML in ${opts.path}: ${doc.errors[0]?.message}`);
    }
    if (doc.contents === null) {
      doc = new Document({});
    }
  } else if (opts.createIfMissing ?? true) {
    doc = new Document({});
  } else {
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
    changed_keys: changedKeys,
    ...summary,
  };
}

export function patchJsonFile(opts: {
  workspaceRoot: string;
  path: string;
  changes: PatchChange[];
  createIfMissing?: boolean;
  validateSchema?: string | null;
  dryRun?: boolean;
}): Record<string, unknown> {
  const target = resolveSafePath(opts.workspaceRoot, opts.path);
  let before = "";
  let data: Record<string, unknown>;

  if (fs.existsSync(target)) {
    before = fs.readFileSync(target, "utf8");
    data = before.trim() ? (JSON.parse(before) as Record<string, unknown>) : {};
  } else if (opts.createIfMissing ?? true) {
    data = {};
  } else {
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

function pathRelative(root: string, target: string): string {
  return nodePath.relative(nodePath.resolve(root), target).replace(/\\/g, "/");
}
