/**
 * Direct MCP-to-MCP client connector to harvest Figma Design System variables & component context
 * (e.g. Figma Desktop MCP at http://127.0.0.1:3845/mcp or compatible remote HTTPS endpoints)
 * into the local SQLite DesignSystemStore RAG.
 */

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { assertHttpsOrLoopbackUrl } from "../security.js";
import {
  type DesignSystemCategory,
  DesignSystemStore,
  type UpsertDesignEntryInput,
  flattenTokenLeaves,
  guessDesignCategory,
} from "./design_system.js";

export const DEFAULT_FIGMA_DESKTOP_MCP_URL = "http://127.0.0.1:3845/mcp";
export const DEFAULT_FIGMA_SYNC_TOOLS = ["get_variable_defs", "get_design_context"] as const;

export interface ParsedFigmaTarget {
  canonicalFigmaUrl: string | null;
  fileKey: string | null;
  fileTitle: string | null;
  nodeId: string | null;
}

export interface FigmaToolOutput {
  toolName: string;
  payloads: unknown[];
  rawTexts: string[];
}

export interface FigmaMcpSyncOptions {
  mcpUrl?: string | null;
  figmaUrl?: string | null;
  nodeId?: string | null;
  tools?: string[] | null;
  toolArgs?: Record<string, unknown> | null;
  authToken?: string | null;
  systemSlug?: string | null;
  name?: string | null;
  version?: string | null;
  ownerTeam?: string | null;
}

export interface FigmaMcpSyncResult {
  mcp_url: string;
  figma_url: string | null;
  node_id: string | null;
  file_key: string | null;
  tools_called: string[];
  system_slug: string;
  system_name: string;
  version: string;
  created: number;
  updated: number;
  entry_ids: string[];
  warnings?: string[];
}

interface RemoteToolSummary {
  name: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
  };
}

function normalizeNodeId(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  return /^\d+-\d+$/.test(trimmed) ? trimmed.replace("-", ":") : trimmed;
}

/** Extract Figma fileKey, human-readable title, and normalized `XX:YY` nodeId from URL/nodeId inputs. */
export function parseFigmaTarget(
  figmaUrl?: string | null,
  explicitNodeId?: string | null
): ParsedFigmaTarget {
  let nodeId = normalizeNodeId(explicitNodeId);
  if (!figmaUrl || !figmaUrl.trim()) {
    return {
      canonicalFigmaUrl: null,
      fileKey: null,
      fileTitle: null,
      nodeId,
    };
  }

  const parsed = new URL(figmaUrl.trim());
  if (!["https:", "http:"].includes(parsed.protocol)) {
    throw new Error("`figma_url` must be an http/https Figma URL.");
  }

  const pathMatch = parsed.pathname.match(
    /^\/(?:design|file|board|slides)\/([A-Za-z0-9]+)(?:\/([^/?#]+))?/
  );
  const fileKey = pathMatch?.[1] ?? null;
  const rawSlug = pathMatch?.[2] ? decodeURIComponent(pathMatch[2]) : null;
  const fileTitle = rawSlug
    ? rawSlug.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim()
    : null;

  if (!nodeId) {
    nodeId = normalizeNodeId(parsed.searchParams.get("node-id"));
  }

  return {
    canonicalFigmaUrl: parsed.href,
    fileKey,
    fileTitle,
    nodeId,
  };
}

function tryParseJson(text: string): unknown | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Extract JSON objects from `structuredContent`, plain JSON text blocks, or fenced JSON code blocks. */
export function extractToolPayloads(callResult: unknown): {
  payloads: unknown[];
  rawTexts: string[];
} {
  const payloads: unknown[] = [];
  const rawTexts: string[] = [];
  if (!callResult || typeof callResult !== "object") {
    return { payloads, rawTexts };
  }

  const resObj = callResult as Record<string, unknown>;
  if (resObj.structuredContent && typeof resObj.structuredContent === "object") {
    payloads.push(resObj.structuredContent);
  }

  const contentList = Array.isArray(resObj.content) ? resObj.content : [];
  for (const block of contentList) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type !== "text" || typeof item.text !== "string") continue;

    const text = item.text.trim();
    if (!text) continue;

    const direct = text.startsWith("{") || text.startsWith("[") ? tryParseJson(text) : null;
    if (direct) {
      payloads.push(direct);
      continue;
    }

    const fenceRegex = /```(?:json|jsonc)?\s*([\s\S]*?)```/gi;
    let foundFence = false;
    for (const match of text.matchAll(fenceRegex)) {
      const candidate = match[1]?.trim();
      if (!candidate) continue;
      const parsed = tryParseJson(candidate);
      if (parsed) {
        payloads.push(parsed);
        foundFence = true;
      }
    }
    if (!foundFence) {
      rawTexts.push(text);
    }
  }

  return { payloads, rawTexts };
}

function mapVariableCategory(varName: string, varType?: string, field?: string): DesignSystemCategory {
  const upperType = (varType ?? "").toUpperCase();
  if (upperType === "COLOR") return "color";
  const hint = `${varName} ${field ?? ""}`;
  const guessed = guessDesignCategory(hint);
  if (guessed !== "foundation") return guessed;
  if (upperType === "FLOAT" && /gap|pad|margin|space|spacing/i.test(hint)) return "spacing";
  return "foundation";
}

function appendTokenEntriesByCategory(
  rawTokens: Record<string, unknown>,
  labelPrefix: string,
  sourceRef: string,
  out: UpsertDesignEntryInput[]
): void {
  const grouped = new Map<DesignSystemCategory, Record<string, unknown>>();
  for (const [k, v] of Object.entries(rawTokens)) {
    const cat = guessDesignCategory(k);
    const bucket = grouped.get(cat) ?? {};
    bucket[k] = v;
    grouped.set(cat, bucket);
  }

  for (const [category, tokens] of grouped.entries()) {
    const entries = Object.entries(tokens);
    if (entries.length === 0) continue;
    const preview = entries
      .slice(0, 5)
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join(", ");
    out.push({
      category,
      title: `${labelPrefix} (${category})`,
      summary: `${entries.length} tokens de ${category} desde Figma (${preview})`,
      content: entries.map(([k, v]) => `- ${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join("\n"),
      tokens,
      tags: ["figma-mcp", "tokens", category],
      sourceRef,
    });
  }
}

function parseVariableDefsObject(
  obj: Record<string, unknown>,
  sourceRef: string,
  out: UpsertDesignEntryInput[]
): boolean {
  let matched = false;

  if (Array.isArray(obj.collections)) {
    matched = true;
    for (const rawCol of obj.collections) {
      if (!rawCol || typeof rawCol !== "object") continue;
      const col = rawCol as Record<string, unknown>;
      const colName = String(col.name ?? "Figma Collection").trim();
      const modes =
        col.modes && typeof col.modes === "object" && !Array.isArray(col.modes)
          ? (col.modes as Record<string, unknown>)
          : null;
      if (!modes) continue;
      for (const [modeName, modeVal] of Object.entries(modes)) {
        const flat = flattenTokenLeaves(modeVal);
        if (Object.keys(flat).length === 0) continue;
        appendTokenEntriesByCategory(
          flat,
          `Tokens Figma: ${colName} [${modeName}]`,
          sourceRef,
          out
        );
      }
    }
  }

  if (Array.isArray(obj.usedVariables)) {
    matched = true;
    const byCategory = new Map<DesignSystemCategory, Record<string, unknown>>();
    for (const rawVar of obj.usedVariables) {
      if (!rawVar || typeof rawVar !== "object") continue;
      const item = rawVar as Record<string, unknown>;
      const name = String(item.name ?? "").trim();
      const val = item.resolvedValue ?? item.value;
      if (!name || val === undefined || val === null) continue;
      const cat = mapVariableCategory(
        name,
        typeof item.type === "string" ? item.type : undefined,
        typeof item.field === "string" ? item.field : undefined
      );
      const bucket = byCategory.get(cat) ?? {};
      bucket[name] = val;
      byCategory.set(cat, bucket);
    }

    for (const [category, tokens] of byCategory.entries()) {
      const pairs = Object.entries(tokens);
      const preview = pairs
        .slice(0, 5)
        .map(([k, v]) => `${k}: ${String(v)}`)
        .join(", ");
      out.push({
        category,
        title: `Variables Figma (${category})`,
        summary: `${pairs.length} variables aplicadas en Figma (${preview})`,
        content: pairs.map(([k, v]) => `- ${k}: ${String(v)}`).join("\n"),
        tokens,
        tags: ["figma-mcp", "variables", category],
        sourceRef,
      });
    }
  }

  return matched;
}

function collectCssVarTokens(snippet: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of snippet.matchAll(/var\((--[A-Za-z0-9_-]+)\)/g)) {
    const varName = match[1];
    if (varName) tokens[varName] = "css-var";
  }
  return tokens;
}

function parseDesignContextObject(
  obj: Record<string, unknown>,
  sourceRef: string,
  out: UpsertDesignEntryInput[]
): boolean {
  const hasContextShape =
    "layout" in obj || "styles" in obj || "codeSnippet" in obj || "code" in obj;
  if (!hasContextShape && !("name" in obj && "type" in obj)) {
    return false;
  }

  const rawName = String(obj.name ?? obj.componentName ?? "Componente Figma").trim();
  const nodeType = String(obj.type ?? "").trim();
  const stylesFlat = flattenTokenLeaves(obj.styles ?? {}, "style");
  const layoutFlat = flattenTokenLeaves(obj.layout ?? {}, "layout");
  const codeText =
    typeof obj.codeSnippet === "string"
      ? obj.codeSnippet
      : typeof obj.code === "string"
        ? obj.code
        : "";
  const cssVarTokens = collectCssVarTokens(codeText);

  const tokens: Record<string, unknown> = {
    ...stylesFlat,
    ...layoutFlat,
    ...cssVarTokens,
  };
  if (obj.tokens && typeof obj.tokens === "object" && !Array.isArray(obj.tokens)) {
    Object.assign(tokens, flattenTokenLeaves(obj.tokens));
  }

  const guessed = guessDesignCategory(rawName);
  const category: DesignSystemCategory =
    guessed === "foundation" || /FRAME|COMPONENT|INSTANCE/.test(nodeType.toUpperCase())
      ? guessed === "foundation"
        ? "component"
        : guessed
      : guessed;

  const tokenPreview = Object.entries(tokens)
    .slice(0, 5)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(", ");

  const lines: string[] = [];
  if (nodeType) lines.push(`Tipo Figma: ${nodeType}${obj.nodeId ? ` (${String(obj.nodeId)})` : ""}`);
  for (const [k, v] of Object.entries(tokens)) {
    lines.push(`- ${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
  }
  if (codeText.trim()) {
    lines.push("", "Referencia estructural (Figma):", codeText.trim().slice(0, 1200));
  }

  out.push({
    category,
    title: rawName,
    summary: tokenPreview
      ? `${rawName} [${nodeType || "component"}]: ${tokenPreview}`.slice(0, 220)
      : `Especificación desde Figma para ${rawName}`.slice(0, 220),
    content: lines.join("\n").trim(),
    tokens: Object.keys(tokens).length > 0 ? tokens : undefined,
    tags: ["figma-mcp", category, ...(nodeType ? [nodeType.toLowerCase()] : [])],
    sourceRef: obj.nodeId ? `${sourceRef}#${String(obj.nodeId)}` : sourceRef,
  });

  return true;
}

/** Convert parsed & plain-text Figma MCP tool outputs into normalized DesignSystemStore entries. */
export function ingestFigmaToolOutputs(
  store: DesignSystemStore,
  outputs: FigmaToolOutput[],
  opts: {
    systemSlug?: string | null;
    name?: string | null;
    version?: string | null;
    ownerTeam?: string | null;
    sourceRef: string;
    figmaTitle?: string | null;
  }
): {
  system_slug: string;
  system_name: string;
  version: string;
  created: number;
  updated: number;
  entry_ids: string[];
} {
  const sys = store.configureSystem({
    slug: opts.systemSlug ?? undefined,
    name: opts.name ?? opts.figmaTitle ?? "Figma Design System",
    version: opts.version ?? undefined,
    ownerTeam: opts.ownerTeam ?? undefined,
  });

  const pendingEntries: UpsertDesignEntryInput[] = [];
  const markdownChunks: string[] = [];

  for (const out of outputs) {
    for (const payload of out.payloads) {
      if (!payload || typeof payload !== "object") continue;

      if (Array.isArray(payload)) {
        for (const item of payload) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (!parseVariableDefsObject(rec, opts.sourceRef, pendingEntries)) {
            parseDesignContextObject(rec, opts.sourceRef, pendingEntries);
          }
        }
        continue;
      }

      const obj = payload as Record<string, unknown>;
      const handledVars = parseVariableDefsObject(obj, opts.sourceRef, pendingEntries);
      const handledCtx = !handledVars && parseDesignContextObject(obj, opts.sourceRef, pendingEntries);

      if (!handledVars && !handledCtx) {
        const flat = flattenTokenLeaves(obj);
        if (Object.keys(flat).length > 0) {
          appendTokenEntriesByCategory(flat, `Tokens Figma (${out.toolName})`, opts.sourceRef, pendingEntries);
        }
      }
    }

    for (const text of out.rawTexts) {
      if (/^#{1,3}\s+/m.test(text)) {
        markdownChunks.push(text);
        continue;
      }

      const kvTokens: Record<string, string> = {};
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*[-*]?\s*`?([A-Za-z0-9_./-]+)`?\s*[:=]\s*`?([^`\r\n]+)`?\s*$/);
        if (m?.[1] && m[2]) {
          kvTokens[m[1].trim()] = m[2].trim();
        }
      }

      if (Object.keys(kvTokens).length >= 2) {
        appendTokenEntriesByCategory(kvTokens, `Figma (${out.toolName})`, opts.sourceRef, pendingEntries);
      } else {
        const cssVars = collectCssVarTokens(text);
        pendingEntries.push({
          category: out.toolName.includes("variable") ? "foundation" : "component",
          title: `Figma ${out.toolName}${opts.figmaTitle ? ` - ${opts.figmaTitle}` : ""}`,
          summary: text.replace(/\s+/g, " ").slice(0, 220),
          content: text.slice(0, 4000),
          tokens: Object.keys(cssVars).length > 0 ? cssVars : undefined,
          tags: ["figma-mcp", out.toolName],
          sourceRef: opts.sourceRef,
        });
      }
    }
  }

  let created = 0;
  let updated = 0;
  const entryIds: string[] = [];

  store.runInTransaction(() => {
    for (const entry of pendingEntries) {
      const res = store.upsertEntry({
        ...entry,
        systemSlug: sys.slug,
      });
      if (res.action === "created") created += 1;
      else updated += 1;
      entryIds.push(res.id);
    }

    for (const md of markdownChunks) {
      const res = store.importContent(md, {
        sourceName: "figma-mcp.md",
        systemSlug: sys.slug,
        name: sys.name,
        version: sys.version,
        ownerTeam: opts.ownerTeam ?? undefined,
      });
      created += res.created;
      updated += res.updated;
      entryIds.push(...res.entry_ids);
    }
  });

  return {
    system_slug: sys.slug,
    system_name: sys.name,
    version: sys.version,
    created,
    updated,
    entry_ids: entryIds,
  };
}

function buildToolCallArgs(
  toolDef: RemoteToolSummary | undefined,
  target: ParsedFigmaTarget,
  explicitArgs?: Record<string, unknown> | null
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const props = toolDef?.inputSchema?.properties ?? null;

  if (target.nodeId) {
    if (!props || "nodeId" in props) args.nodeId = target.nodeId;
    else if ("node_id" in props) args.node_id = target.nodeId;
  }
  if (target.fileKey && props) {
    if ("fileKey" in props) args.fileKey = target.fileKey;
    else if ("file_key" in props) args.file_key = target.fileKey;
  }
  if (target.canonicalFigmaUrl && props) {
    if ("url" in props) args.url = target.canonicalFigmaUrl;
    else if ("figmaUrl" in props) args.figmaUrl = target.canonicalFigmaUrl;
  }

  if (explicitArgs && typeof explicitArgs === "object") {
    Object.assign(args, explicitArgs);
  }
  return args;
}

/**
 * Connect directly to a Figma MCP server (default: Figma Desktop at http://127.0.0.1:3845/mcp),
 * fetch variables and design context, and store normalized RAG entries in `DesignSystemStore`.
 */
export async function syncDesignSystemFromMcp(
  store: DesignSystemStore,
  opts: FigmaMcpSyncOptions = {}
): Promise<FigmaMcpSyncResult> {
  const mcpUrlRaw = opts.mcpUrl?.trim() || DEFAULT_FIGMA_DESKTOP_MCP_URL;
  const endpointUrl = assertHttpsOrLoopbackUrl(mcpUrlRaw, "mcp_url");
  const target = parseFigmaTarget(opts.figmaUrl, opts.nodeId);

  const requestedTools =
    opts.tools && opts.tools.length > 0
      ? opts.tools.map((t) => t.trim()).filter(Boolean)
      : [...DEFAULT_FIGMA_SYNC_TOOLS];

  const headers: Record<string, string> = {};
  if (opts.authToken && opts.authToken.trim()) {
    headers.Authorization = `Bearer ${opts.authToken.trim()}`;
  }

  const client = new Client({
    name: "mcp2-core-figma-sync",
    version: "0.2.0",
  });
  const transport = new StreamableHTTPClientTransport(endpointUrl, {
    ...(Object.keys(headers).length > 0 ? { requestInit: { headers } } : {}),
    reconnectionOptions: {
      maxRetries: 1,
      initialReconnectionDelay: 200,
      maxReconnectionDelay: 800,
      reconnectionDelayGrowFactor: 1.5,
    },
  });

  try {
    try {
      await client.connect(transport, { signal: AbortSignal.timeout(15_000) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|403|unauthorized/i.test(msg)) {
        throw new Error(
          `El servidor MCP ${endpointUrl.href} requiere autenticación OAuth/Bearer (${msg}). ` +
            `Si es el Figma MCP remoto (https://mcp.figma.com/mcp), usa el flujo 'Agente Puente' desde tu cliente IDE/Claude (/design-system mode="sync-figma"), o usa Figma Desktop en ${DEFAULT_FIGMA_DESKTOP_MCP_URL}.`
        );
      }
      throw new Error(
        `No se pudo conectar al servidor MCP de Figma en ${endpointUrl.href} (${msg}). ` +
          `Asegúrate de tener Figma Desktop abierto con el servidor MCP activo, o usa el modo 'Agente Puente' con /design-system.`
      );
    }

    const listed = await client.listTools(undefined, { signal: AbortSignal.timeout(15_000) });
    const availableMap = new Map<string, RemoteToolSummary>();
    for (const tool of listed.tools ?? []) {
      availableMap.set(tool.name, tool as RemoteToolSummary);
    }

    const resolvedTools: string[] = [];
    for (const wanted of requestedTools) {
      if (availableMap.has(wanted)) {
        resolvedTools.push(wanted);
      } else if (wanted === "get_design_context" && availableMap.has("get_code")) {
        resolvedTools.push("get_code");
      }
    }

    if (resolvedTools.length === 0) {
      throw new Error(
        `Ninguna de las tools solicitadas (${requestedTools.join(", ")}) está disponible en ${endpointUrl.href}. ` +
          `Tools expuestas: ${[...availableMap.keys()].join(", ") || "(ninguna)"}.`
      );
    }

    const outputs: FigmaToolOutput[] = [];
    const warnings: string[] = [];

    for (const toolName of resolvedTools) {
      const args = buildToolCallArgs(availableMap.get(toolName), target, opts.toolArgs);
      const res = await client.callTool(
        { name: toolName, arguments: args },
        { signal: AbortSignal.timeout(30_000) }
      );
      if (res.isError) {
        const errText = extractToolPayloads(res).rawTexts.join(" ") || JSON.stringify(res);
        warnings.push(`${toolName}: ${errText}`);
        continue;
      }
      const extracted = extractToolPayloads(res);
      if (extracted.payloads.length === 0 && extracted.rawTexts.length === 0) {
        warnings.push(`${toolName}: respuesta vacía`);
        continue;
      }
      outputs.push({ toolName, ...extracted });
    }

    if (outputs.length === 0) {
      throw new Error(
        `El servidor MCP ${endpointUrl.href} no devolvió datos útiles` +
          (warnings.length > 0 ? ` (${warnings.join("; ")})` : ".")
      );
    }

    const ingested = ingestFigmaToolOutputs(store, outputs, {
      systemSlug: opts.systemSlug,
      name: opts.name,
      version: opts.version,
      ownerTeam: opts.ownerTeam,
      sourceRef: target.canonicalFigmaUrl ?? endpointUrl.href,
      figmaTitle: target.fileTitle,
    });

    return {
      mcp_url: endpointUrl.href,
      figma_url: target.canonicalFigmaUrl,
      node_id: target.nodeId,
      file_key: target.fileKey,
      tools_called: outputs.map((o) => o.toolName),
      ...ingested,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}
