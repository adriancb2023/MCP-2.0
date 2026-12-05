/** Workspace path sandboxing, atomic writes, and compact diff summaries. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function resolveSafePath(workspaceRoot: string, targetPath: string): string {
  const root = path.resolve(workspaceRoot);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(root, targetPath);

  const rel = path.relative(
    process.platform === "win32" ? root.toLowerCase() : root,
    process.platform === "win32" ? candidate.toLowerCase() : candidate
  );
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `Security error: path ${JSON.stringify(targetPath)} escapes workspace ${JSON.stringify(root)}.`
    );
  }
  return candidate;
}

export function atomicWriteText(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.mcp2_${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8" });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
    throw err;
  }
}

export function summarizeDiff(before: string, after: string): {
  lines_added: number;
  lines_removed: number;
  total_lines: number;
  bytes: number;
} {
  const beforeLines = before ? before.split(/\r?\n/) : [];
  const afterLines = after ? after.split(/\r?\n/) : [];
  const beforeSet = new Set(beforeLines);
  const afterSet = new Set(afterLines);

  let added = 0;
  let removed = 0;
  for (const line of afterLines) {
    if (!beforeSet.has(line)) added += 1;
  }
  for (const line of beforeLines) {
    if (!afterSet.has(line)) removed += 1;
  }

  return {
    lines_added: added,
    lines_removed: removed,
    total_lines: after ? after.replace(/\n$/, "").split(/\r?\n/).length : 0,
    bytes: Buffer.byteLength(after, "utf8"),
  };
}

/** Validate remote URL allowing HTTPS anywhere or HTTP only on loopback interfaces. */
export function assertHttpsOrLoopbackUrl(rawUrl: string, label = "Remote URL"): URL {
  const parsed = new URL(rawUrl.trim());
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(
    parsed.hostname.toLowerCase()
  );
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`${label} must use HTTPS (or loopback HTTP for local endpoints).`);
  }
  return parsed;
}
