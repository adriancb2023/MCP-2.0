/** Passive document-to-memory auto-capture and inverse harness doc sync. */
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { parseMarkdownSections } from "../docs_engine/md_patcher.js";
import { atomicWriteText, resolveSafePath } from "../security.js";
export const HARNESS_BLOCK_START = "<!-- mcp2:memory:start -->";
export const HARNESS_BLOCK_END = "<!-- mcp2:memory:end -->";
const KNOWN_JS_STACK = [
    "react",
    "next",
    "vue",
    "nuxt",
    "svelte",
    "typescript",
    "vitest",
    "jest",
    "eslint",
    "prettier",
    "tailwindcss",
    "express",
    "fastify",
    "hono",
    "prisma",
    "zod",
];
function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function buildBoundedExcerpt(raw, maxChars = 4800) {
    const clean = raw
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0)
        .join("\n")
        .trim();
    if (!clean)
        return null;
    return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 3)}...`;
}
function isEphemeralQuestionsDoc(relPath) {
    const normalized = relPath.replace(/\\/g, "/");
    return /(?:^|\/)questions\/[^/]+\.md$/i.test(normalized);
}
function formatCaptureField(label, val) {
    if (val === null || val === undefined)
        return null;
    if (Array.isArray(val)) {
        const items = val.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).filter(Boolean);
        return items.length > 0 ? `${label}: ${items.slice(0, 6).join("; ")}` : null;
    }
    const s = typeof val === "string" ? val.trim() : JSON.stringify(val);
    return s ? `${label}: ${s}` : null;
}
export class AutoCapture {
    memory;
    kb;
    constructor(memory, kb) {
        this.memory = memory;
        this.kb = kb;
    }
    captureDocCreate(opts) {
        const capturedIds = [];
        if (opts.template === "questions" || opts.template === "questions-round") {
            return capturedIds;
        }
        if (opts.template === "adr") {
            const title = String(opts.variables.title ?? "").trim();
            const decision = String(opts.variables.decision ?? "").trim();
            const context = String(opts.variables.context ?? "").trim();
            const supersedes = opts.variables.supersedes;
            const rawTags = Array.isArray(opts.variables.tags)
                ? opts.variables.tags.map((t) => String(t))
                : [];
            if (title && decision) {
                const res = this.memory.upsert({
                    projectId: opts.projectId,
                    kind: "structural_decision",
                    title,
                    summary: decision,
                    details: context || null,
                    supersedesId: typeof supersedes === "string" && supersedes.startsWith("mem_") ? supersedes : null,
                    tags: [...rawTags, "adr", "architecture"],
                    sourceFiles: [opts.relPath],
                    projectRoot: path.resolve(opts.workspaceRoot),
                });
                capturedIds.push(res.id);
            }
            return capturedIds;
        }
        if (opts.template === "spec") {
            const v = opts.variables;
            const title = String(v.title ?? "").trim() || path.basename(opts.relPath, path.extname(opts.relPath));
            const intent = String(v.intent ?? "").trim();
            const projectType = String(v.project_type ?? "").trim();
            const tier = String(v.tier ?? "").trim();
            const lastRun = String(v.last_run ?? "").trim();
            const summaryParts = [
                intent,
                projectType ? `type=${projectType}` : "",
                tier ? `tier=${tier}` : "",
            ].filter(Boolean);
            const summary = summaryParts.join(" | ") || `Spec: ${title}`;
            const detailLines = [
                formatCaptureField("approaches", v.approaches),
                formatCaptureField("anti_goals", v.anti_goals),
                formatCaptureField("agent_defaults", v.agent_defaults),
                formatCaptureField("functional_reqs", v.functional_reqs),
                formatCaptureField("nfrs", v.nfrs),
                formatCaptureField("premortem", v.premortem),
                formatCaptureField("scalability", v.scalability),
                formatCaptureField("rule_conflicts", v.rule_conflicts),
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const specTags = Array.from(new Set(["spec", projectType, tier, lastRun, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "business_decision",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 2000) : null,
                tags: specTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        if (opts.template === "product") {
            const v = opts.variables;
            const title = String(v.title ?? "").trim() || path.basename(opts.relPath, path.extname(opts.relPath));
            const problem = String(v.problem ?? "").trim();
            const goal = String(v.goal ?? "").trim();
            const lastRun = String(v.last_run ?? "").trim();
            const summaryParts = [
                goal ? `goal=${goal}` : "",
                problem ? `problem=${problem}` : "",
            ].filter(Boolean);
            const summary = summaryParts.join(" | ") || `Product: ${title}`;
            const storySummary = Array.isArray(v.stories)
                ? v.stories
                    .slice(0, 10)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const s = raw;
                    const id = String(s.id ?? "").trim();
                    const sTitle = String(s.title ?? "").trim();
                    const prio = String(s.priority ?? "").trim();
                    const slice = String(s.slice ?? "").trim();
                    const meta = [prio, slice].filter(Boolean).join("/");
                    return [id, sTitle, meta ? `(${meta})` : ""].filter(Boolean).join(" ");
                })
                    .filter(Boolean)
                    .join("; ")
                : formatCaptureField("stories", v.stories)?.replace(/^stories:\s*/, "") ?? "";
            const detailLines = [
                formatCaptureField("problem", v.problem),
                formatCaptureField("goal", v.goal),
                formatCaptureField("metrics", v.metrics),
                formatCaptureField("out_of_scope", v.out_of_scope),
                storySummary ? `stories: ${storySummary}` : null,
                formatCaptureField("agile_plan", v.agile_plan),
                formatCaptureField("premortem", v.premortem),
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const productTags = Array.from(new Set(["product", lastRun, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "business_decision",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 2000) : null,
                tags: productTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        if (opts.template === "architecture") {
            const v = opts.variables;
            const title = String(v.title ?? "").trim() || path.basename(opts.relPath, path.extname(opts.relPath));
            const mode = String(v.mode ?? "").trim();
            const lastRun = String(v.last_run ?? "").trim();
            const rationale = String(v.chosen_shape_rationale ?? "").trim();
            const techSummary = Array.isArray(v.tech_stack)
                ? v.tech_stack
                    .slice(0, 8)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const t = raw;
                    const layer = String(t.layer ?? "").trim();
                    const tech = String(t.tech ?? t.choice ?? t.name ?? "").trim();
                    return [layer, tech].filter(Boolean).join(": ");
                })
                    .filter(Boolean)
                    .join("; ")
                : formatCaptureField("tech_stack", v.tech_stack)?.replace(/^tech_stack:\s*/, "") ?? "";
            const compSummary = Array.isArray(v.components)
                ? v.components
                    .slice(0, 10)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const c = raw;
                    const name = String(c.name ?? "").trim();
                    const owns = String(c.owns ?? "").trim();
                    const delta = String(c.delta ?? "").trim();
                    const meta = [owns, delta].filter(Boolean).join(" / ");
                    return [name, meta ? `(${meta})` : ""].filter(Boolean).join(" ");
                })
                    .filter(Boolean)
                    .join("; ")
                : formatCaptureField("components", v.components)?.replace(/^components:\s*/, "") ?? "";
            const summaryParts = [
                mode ? `mode=${mode}` : "",
                rationale || (techSummary ? `stack=${techSummary}` : ""),
            ].filter(Boolean);
            const summary = summaryParts.join(" | ") || `Architecture: ${title}`;
            const detailLines = [
                mode ? `mode: ${mode}` : null,
                techSummary ? `tech_stack: ${techSummary}` : null,
                compSummary ? `components: ${compSummary}` : null,
                formatCaptureField("boundary_rules", v.boundary_rules),
                formatCaptureField("interfaces", v.interfaces),
                formatCaptureField("data_models", v.data_models),
                formatCaptureField("cookbook_patterns", v.cookbook_patterns),
                rationale ? `chosen_shape_rationale: ${rationale}` : null,
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const archTags = Array.from(new Set(["architecture", mode, lastRun, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "structural_decision",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 2000) : null,
                tags: archTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        if (opts.template === "plan-index") {
            const v = opts.variables;
            const runId = String(v.run_id ?? "").trim();
            const mode = String(v.mode ?? "").trim();
            const waveCount = v.wave_count ?? "";
            const maxParallel = v.max_parallel ?? "";
            const orchMode = String(v.orchestration_mode ?? "").trim();
            const title = String(v.title ?? "").trim() || (runId ? `Plan Index (${runId})` : "Plan Index");
            const unitsSummary = Array.isArray(v.units)
                ? v.units
                    .slice(0, 16)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const u = raw;
                    const name = String(u.name ?? u.unit ?? "").trim();
                    const wave = u.wave !== undefined ? `w${String(u.wave)}` : "";
                    const role = String(u.model_role ?? "").trim();
                    const size = String(u.size ?? "").trim();
                    const meta = [wave, role, size].filter(Boolean).join("/");
                    return [name, meta ? `(${meta})` : ""].filter(Boolean).join(" ");
                })
                    .filter(Boolean)
                    .join("; ")
                : formatCaptureField("units", v.units)?.replace(/^units:\s*/, "") ?? "";
            const summaryParts = [
                runId ? `run=${runId}` : "",
                mode ? `mode=${mode}` : "",
                waveCount !== "" ? `waves=${String(waveCount)}` : "",
                maxParallel !== "" ? `max_parallel=${String(maxParallel)}` : "",
                orchMode ? `orch=${orchMode}` : "",
            ].filter(Boolean);
            const summary = summaryParts.join(" | ") || title;
            const detailLines = [
                summaryParts.length > 0 ? summaryParts.join(" | ") : null,
                unitsSummary ? `units: ${unitsSummary}` : null,
                formatCaptureField("global_constraints", v.global_constraints),
                formatCaptureField("review_focus", v.review_focus),
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const planTags = Array.from(new Set(["plan", "plan_index", runId, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "context",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 2000) : null,
                tags: planTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        if (opts.template === "unit-plan") {
            const v = opts.variables;
            const runId = String(v.run_id ?? "").trim();
            const unit = String(v.unit ?? path.basename(opts.relPath, ".plan.md")).trim();
            const wave = v.wave ?? "";
            const modelRole = String(v.model_role ?? "").trim();
            const size = String(v.size ?? "").trim();
            const orch = String(v.orchestration ?? v.orchestration_mode ?? "").trim();
            const title = String(v.title ?? "").trim() || `Unit Plan: ${unit}`;
            const taskTitles = Array.isArray(v.tasks)
                ? v.tasks
                    .slice(0, 16)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const t = raw;
                    return String(t.title ?? t.name ?? t.id ?? "").trim();
                })
                    .filter(Boolean)
                    .join("; ")
                : formatCaptureField("tasks", v.tasks)?.replace(/^tasks:\s*/, "") ?? "";
            const summaryParts = [
                `unit=${unit}`,
                runId ? `run=${runId}` : "",
                wave !== "" ? `wave=${String(wave)}` : "",
                modelRole ? `role=${modelRole}` : "",
                size ? `size=${size}` : "",
                orch ? `orch=${orch}` : "",
            ].filter(Boolean);
            const summary = summaryParts.join(" | ");
            const detailLines = [
                summaryParts.join(" | "),
                formatCaptureField("files", v.files),
                formatCaptureField("interfaces", v.interfaces),
                taskTitles ? `tasks: ${taskTitles}` : null,
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const unitTags = Array.from(new Set(["plan", "unit_plan", runId, unit, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "context",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 1500) : null,
                tags: unitTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        if (opts.template === "qa-report") {
            const v = opts.variables;
            const runId = String(v.run_id ?? "").trim();
            const unit = String(v.unit ?? path.basename(opts.relPath, ".md")).trim();
            const qaStatus = String(v.qa_status ?? v.status ?? "").trim();
            const staticStatus = String(v.static_status ?? "").trim();
            const trivyStatus = String(v.trivy_status ?? "").trim();
            const title = String(v.title ?? "").trim() || `QA Report: ${unit}`;
            const checksSummary = Array.isArray(v.checks)
                ? v.checks
                    .slice(0, 16)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const c = raw;
                    const name = String(c.name ?? c.check ?? c.id ?? "").trim();
                    const result = String(c.result ?? c.status ?? "").trim();
                    return [name, result].filter(Boolean).join(":");
                })
                    .filter(Boolean)
                    .join(", ")
                : formatCaptureField("checks", v.checks)?.replace(/^checks:\s*/, "") ?? "";
            const summaryParts = [
                `unit=${unit}`,
                runId ? `run=${runId}` : "",
                qaStatus ? `qa=${qaStatus}` : "",
                staticStatus ? `static=${staticStatus}` : "",
                trivyStatus ? `trivy=${trivyStatus}` : "",
            ].filter(Boolean);
            const summary = summaryParts.join(" | ");
            const detailLines = [
                summaryParts.join(" | "),
                checksSummary ? `checks: ${checksSummary}` : null,
                formatCaptureField("repro_commands", v.repro_commands),
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const qaTags = Array.from(new Set(["qa", "qa_report", runId, unit, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "context",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 1500) : null,
                tags: qaTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        if (opts.template === "review-issues") {
            const v = opts.variables;
            const runId = String(v.run_id ?? "").trim();
            const verdict = String(v.verdict ?? v.status ?? "unknown").trim();
            const title = String(v.title ?? "").trim() || (runId ? `Review ${runId}: ${verdict}` : `Review: ${verdict}`);
            const rawFindings = [];
            if (Array.isArray(v.findings)) {
                for (const f of v.findings) {
                    if (f && typeof f === "object")
                        rawFindings.push(f);
                }
            }
            if (Array.isArray(v.reviewers)) {
                for (const rev of v.reviewers) {
                    if (rev && typeof rev === "object" && Array.isArray(rev.findings)) {
                        for (const f of rev.findings) {
                            if (f && typeof f === "object")
                                rawFindings.push(f);
                        }
                    }
                }
            }
            const counts = { P0: 0, P1: 0, P2: 0, P3: 0 };
            const findingLines = [];
            for (const f of rawFindings) {
                const sev = String(f.severity ?? f.priority ?? "").trim().toUpperCase();
                if (sev === "P0" || sev === "CRITICAL")
                    counts.P0 += 1;
                else if (sev === "P1" || sev === "HIGH")
                    counts.P1 += 1;
                else if (sev === "P2" || sev === "MEDIUM")
                    counts.P2 += 1;
                else if (sev === "P3" || sev === "LOW")
                    counts.P3 += 1;
                if (findingLines.length < 10) {
                    const unit = String(f.unit ?? "").trim();
                    const file = String(f.file ?? f.path ?? "").trim();
                    const line = f.line !== undefined && f.line !== null ? `:${String(f.line)}` : "";
                    const rec = String(f.recommendation ?? f.message ?? f.title ?? "").trim();
                    const loc = `${file}${line}`.trim();
                    const head = [sev ? `[${sev}]` : "", unit, loc].filter(Boolean).join(" ");
                    findingLines.push(rec ? `${head} — ${rec}` : head);
                }
            }
            const unverifiedCount = Array.isArray(v.unverified)
                ? v.unverified.length
                : typeof v.unverified === "number"
                    ? v.unverified
                    : 0;
            const summary = [
                runId ? `run=${runId}` : "",
                `verdict=${verdict}`,
                `P0=${counts.P0} P1=${counts.P1} P2=${counts.P2} P3=${counts.P3}`,
                `unverified=${unverifiedCount}`,
            ]
                .filter(Boolean)
                .join(" | ");
            const detailLines = [
                summary,
                findingLines.length > 0 ? `findings:\n${findingLines.join("\n")}` : null,
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const reviewTags = Array.from(new Set(["review", "review_issues", runId, verdict, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "context",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 1800) : null,
                tags: reviewTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        if (opts.template === "changelog") {
            const v = opts.variables;
            const releaseVersion = String(v.release_version ?? v.version ?? "").trim();
            const date = String(v.date ?? "").trim();
            const title = String(v.title ?? "").trim() ||
                (releaseVersion ? `Changelog ${releaseVersion}` : "Changelog");
            const summary = [
                releaseVersion ? `version=${releaseVersion}` : "",
                date ? `date=${date}` : "",
                Array.isArray(v.added) ? `added=${v.added.length}` : "",
                Array.isArray(v.changed) ? `changed=${v.changed.length}` : "",
                Array.isArray(v.fixed) ? `fixed=${v.fixed.length}` : "",
                Array.isArray(v.removed) ? `removed=${v.removed.length}` : "",
            ]
                .filter(Boolean)
                .join(" | ") || title;
            const detailLines = [
                summary,
                formatCaptureField("added", v.added),
                formatCaptureField("changed", v.changed),
                formatCaptureField("fixed", v.fixed),
                formatCaptureField("removed", v.removed),
                formatCaptureField("adrs", v.adrs),
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const shipTags = Array.from(new Set(["ship", "changelog", releaseVersion, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "context",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 1500) : null,
                tags: shipTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        if (opts.template === "design") {
            const v = opts.variables;
            const rawTitle = String(v.title ?? v.project_name ?? "").trim();
            const title = rawTitle
                ? rawTitle.toLowerCase().startsWith("design:")
                    ? rawTitle
                    : `Design: ${rawTitle}`
                : `Design: ${path.basename(opts.relPath, path.extname(opts.relPath))}`;
            const mode = String(v.mode ?? "").trim();
            const uiVal = v.ui !== undefined && v.ui !== null ? String(v.ui).trim() : "";
            const dsSlug = String(v.ds_system_slug ?? "").trim();
            const lastRun = String(v.last_run ?? "").trim();
            const flowsSummary = Array.isArray(v.flows)
                ? v.flows
                    .slice(0, 12)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const f = raw;
                    const id = String(f.id ?? "").trim();
                    const name = String(f.name ?? f.title ?? "").trim();
                    return [id, name].filter(Boolean).join(":");
                })
                    .filter(Boolean)
                    .join("; ")
                : formatCaptureField("flows", v.flows)?.replace(/^flows:\s*/, "") ?? "";
            const screensSummary = Array.isArray(v.screens)
                ? v.screens
                    .slice(0, 14)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const s = raw;
                    const name = String(s.name ?? s.title ?? "").trim();
                    const type = String(s.type ?? "").trim();
                    return [name, type ? `(${type})` : ""].filter(Boolean).join(" ");
                })
                    .filter(Boolean)
                    .join("; ")
                : formatCaptureField("screens", v.screens)?.replace(/^screens:\s*/, "") ?? "";
            const mappingsSummary = Array.isArray(v.ds_mappings)
                ? v.ds_mappings
                    .slice(0, 14)
                    .map((raw) => {
                    if (typeof raw === "string")
                        return raw.trim();
                    if (!raw || typeof raw !== "object")
                        return "";
                    const m = raw;
                    const comp = String(m.component ?? m.name ?? "").trim();
                    const target = String(m.primitive ?? m.ds_ref ?? m.token ?? "").trim();
                    return comp && target ? `${comp}->${target}` : comp || target;
                })
                    .filter(Boolean)
                    .join("; ")
                : formatCaptureField("ds_mappings", v.ds_mappings)?.replace(/^ds_mappings:\s*/, "") ?? "";
            const summary = [
                mode ? `mode=${mode}` : "",
                uiVal ? `ui=${uiVal}` : "",
                dsSlug ? `ds=${dsSlug}` : "",
                flowsSummary ? `flows=${flowsSummary}` : "",
            ]
                .filter(Boolean)
                .join(" | ") || title;
            const detailLines = [
                rawTitle ? `title: ${rawTitle}` : null,
                mode ? `mode: ${mode}` : null,
                uiVal ? `ui: ${uiVal}` : null,
                dsSlug ? `ds_system_slug: ${dsSlug}` : null,
                flowsSummary ? `flows: ${flowsSummary}` : null,
                screensSummary ? `screens: ${screensSummary}` : null,
                mappingsSummary ? `ds_mappings: ${mappingsSummary}` : null,
                formatCaptureField("a11y", v.a11y),
            ].filter((x) => Boolean(x));
            const rawTags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
            const designTags = Array.from(new Set(["design", "ui", lastRun, ...rawTags].filter(Boolean)));
            const res = this.memory.upsert({
                projectId: opts.projectId,
                kind: "structural_decision",
                title,
                summary: summary.slice(0, 400),
                details: detailLines.length > 0 ? detailLines.join("\n").slice(0, 1800) : null,
                tags: designTags,
                sourceFiles: [opts.relPath],
                projectRoot: path.resolve(opts.workspaceRoot),
            });
            capturedIds.push(res.id);
            if (capturedIds.length > 0) {
                return capturedIds;
            }
        }
        const lower = opts.relPath.toLowerCase();
        if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
            capturedIds.push(...this.captureFileUpdate({
                workspaceRoot: opts.workspaceRoot,
                projectId: opts.projectId,
                relPath: opts.relPath,
            }));
            return capturedIds;
        }
        if (lower.endsWith(".md") || lower.endsWith(".mdc")) {
            capturedIds.push(...this.captureMarkdownMap(opts.workspaceRoot, opts.projectId, opts.relPath));
            return capturedIds;
        }
        return capturedIds;
    }
    captureFileUpdate(opts) {
        if (isEphemeralQuestionsDoc(opts.relPath))
            return [];
        const lower = path.basename(opts.relPath).toLowerCase();
        if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
            const manifestIds = this.captureManifest(opts.workspaceRoot, opts.projectId, opts.relPath);
            if (manifestIds.length > 0)
                return manifestIds;
            return this.captureYamlDocument(opts.workspaceRoot, opts.projectId, opts.relPath);
        }
        if (lower.endsWith(".md") || lower.endsWith(".mdc")) {
            return this.captureMarkdownMap(opts.workspaceRoot, opts.projectId, opts.relPath);
        }
        return this.captureManifest(opts.workspaceRoot, opts.projectId, opts.relPath);
    }
    captureYamlDocument(workspaceRoot, projectId, relPath) {
        const target = resolveSafePath(workspaceRoot, relPath);
        if (!fs.existsSync(target))
            return [];
        let parsed;
        try {
            parsed = YAML.parse(fs.readFileSync(target, "utf8"));
        }
        catch {
            return [];
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return [];
        const doc = parsed;
        const topKeys = Object.keys(doc);
        if (topKeys.length === 0)
            return [];
        const docKind = String(doc.kind ?? "").trim().toLowerCase();
        const titleText = String(doc.title ?? doc.name ?? doc.description ?? "").trim();
        const stem = path.basename(relPath, path.extname(relPath)).toLowerCase();
        if (docKind === "adr" && titleText && doc.decision) {
            const res = this.memory.upsert({
                projectId,
                kind: "structural_decision",
                title: titleText,
                summary: String(doc.decision).trim(),
                details: doc.context ? String(doc.context).trim() : null,
                tags: [
                    ...(Array.isArray(doc.tags) ? doc.tags.map((t) => String(t)) : []),
                    "adr",
                    "yaml",
                ],
                sourceFiles: [relPath],
                projectRoot: path.resolve(workspaceRoot),
            });
            return [res.id];
        }
        const summaryParts = [];
        if (doc.summary)
            summaryParts.push(String(doc.summary).trim());
        if (doc.description && doc.description !== doc.summary) {
            summaryParts.push(String(doc.description).trim());
        }
        if (doc.sections && typeof doc.sections === "object" && !Array.isArray(doc.sections)) {
            const secKeys = Object.keys(doc.sections).slice(0, 12);
            if (secKeys.length > 0) {
                summaryParts.push(`Secciones en ${relPath}: ${secKeys.join(" | ")}`);
            }
        }
        if (Array.isArray(doc.rules) && doc.rules.length > 0) {
            summaryParts.push(`Reglas (${doc.rules.length}): ${doc.rules.slice(0, 3).map((r) => String(r)).join(" | ")}`);
        }
        if (summaryParts.length === 0) {
            summaryParts.push(`Claves YAML en ${relPath}: ${topKeys.slice(0, 10).join(", ")}`);
        }
        const yamlDetails = buildBoundedExcerpt(YAML.stringify(doc, { indent: 2 }));
        const res = this.memory.upsert({
            projectId,
            kind: "context",
            title: titleText ? `YAML ${docKind || stem}: ${titleText}` : `YAML doc: ${relPath}`,
            summary: summaryParts.join(" — ").slice(0, 260),
            details: yamlDetails,
            tags: ["yaml", "docs", ...(docKind ? [docKind] : []), stem],
            sourceFiles: [relPath],
            projectRoot: path.resolve(workspaceRoot),
        });
        return [res.id];
    }
    captureMarkdownMap(workspaceRoot, projectId, relPath) {
        if (isEphemeralQuestionsDoc(relPath))
            return [];
        const target = resolveSafePath(workspaceRoot, relPath);
        if (!fs.existsSync(target))
            return [];
        let text;
        try {
            text = fs.readFileSync(target, "utf8");
        }
        catch {
            return [];
        }
        const cleanBody = text.trim();
        if (!cleanBody)
            return [];
        const allSections = parseMarkdownSections(cleanBody.split(/\r?\n/));
        const h1Title = allSections.find((s) => s.level === 1)?.title ?? null;
        const allHeadings = allSections.map((s) => s.title);
        const stem = path.basename(relPath, path.extname(relPath)).toLowerCase();
        const summaryRaw = allHeadings.length > 0
            ? `Secciones en ${relPath}: ${allHeadings.join(" | ")}`
            : `${relPath}: ${cleanBody.replace(/\s+/g, " ")}`;
        const detailsParts = [
            ...(allHeadings.length > 0 ? [`Secciones: ${allHeadings.join(" | ")}`] : []),
            buildBoundedExcerpt(cleanBody, 4500) ?? "",
        ].filter(Boolean);
        const res = this.memory.upsert({
            projectId,
            kind: "context",
            title: h1Title ? `Doc ${stem}: ${h1Title}` : `Doc map: ${relPath}`,
            summary: summaryRaw.slice(0, 260),
            details: detailsParts.join("\n\n").slice(0, 4800) || null,
            tags: ["docs", "markdown", stem],
            sourceFiles: [relPath],
            projectRoot: path.resolve(workspaceRoot),
        });
        return [res.id];
    }
    captureManifest(workspaceRoot, projectId, relPath) {
        const target = resolveSafePath(workspaceRoot, relPath);
        if (!fs.existsSync(target))
            return [];
        const name = path.basename(target).toLowerCase();
        try {
            if (["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"].includes(name)) {
                return this.extractCompose(target, workspaceRoot, projectId, relPath);
            }
            if (name === "package.json") {
                return this.extractPackageJson(target, workspaceRoot, projectId, relPath);
            }
            if (name === "tsconfig.json" || name.startsWith(".eslintrc") || name.startsWith("eslint.config")) {
                const res = this.kb.record({
                    originProjectId: projectId,
                    scope: "project",
                    kind: "lint_rule",
                    title: `Configuración de calidad/compilación en ${relPath}`,
                    solution: `Revisar reglas activas declaradas en ${relPath}.`,
                    tags: ["lint", "config", name],
                });
                return [res.id];
            }
        }
        catch {
            return [];
        }
        return [];
    }
    extractCompose(target, workspaceRoot, projectId, relPath) {
        const parsed = YAML.parse(fs.readFileSync(target, "utf8"));
        const services = parsed?.services;
        if (!services || typeof services !== "object")
            return [];
        const svcSummaries = [];
        for (const [svcName, cfg] of Object.entries(services).slice(0, 10)) {
            const ports = Array.isArray(cfg?.ports) ? cfg.ports.map((p) => String(p)) : [];
            const portStr = ports.length > 0 ? ` (${ports.join(", ")})` : "";
            svcSummaries.push(`${svcName}${portStr}`);
        }
        if (svcSummaries.length === 0)
            return [];
        const res = this.memory.upsert({
            projectId,
            kind: "context",
            title: `Servicios en ${relPath}`,
            summary: `Servicios: ${svcSummaries.join(", ")}`,
            tags: ["docker", "compose", "infra"],
            sourceFiles: [relPath],
            projectRoot: path.resolve(workspaceRoot),
            projectStack: ["docker", "compose"],
        });
        return [res.id];
    }
    extractPackageJson(target, workspaceRoot, projectId, relPath) {
        const data = JSON.parse(fs.readFileSync(target, "utf8"));
        const deps = { ...(data.dependencies ?? {}), ...(data.devDependencies ?? {}) };
        const detected = ["node", ...KNOWN_JS_STACK.filter((pkg) => pkg in deps)];
        const scriptPairs = Object.entries(data.scripts ?? {})
            .slice(0, 6)
            .map(([k, v]) => `${k}=${String(v)}`);
        let summary = `Stack Node/TS: ${detected.join(", ")}.`;
        if (scriptPairs.length > 0) {
            summary += ` Scripts: ${scriptPairs.join(", ")}.`;
        }
        const res = this.memory.upsert({
            projectId,
            kind: "context",
            title: "Configuración Node/TS (package.json)",
            summary,
            tags: [...detected, "scripts"],
            sourceFiles: [relPath],
            projectRoot: path.resolve(workspaceRoot),
            projectStack: detected,
        });
        return [res.id];
    }
    syncHarnessMemoryBlock(opts) {
        const target = resolveSafePath(opts.workspaceRoot, opts.targetRelPath);
        if (!fs.existsSync(target))
            return null;
        const summaryData = this.memory.getProjectSummary(opts.projectId);
        const entries = summaryData.entries
            .filter((e) => ["business_decision", "structural_decision", "convention"].includes(String(e.kind)))
            .slice(0, opts.maxItems ?? 8);
        const lines = [HARNESS_BLOCK_START, "## Memoria Activa del Proyecto (auto-sincronizada)"];
        if (entries.length === 0) {
            lines.push("- Sin decisiones activas registradas todavía.");
        }
        else {
            for (const item of entries) {
                lines.push(`- **[${String(item.kind)}] ${String(item.title)}:** ${String(item.summary)}`);
            }
        }
        lines.push(HARNESS_BLOCK_END);
        const block = lines.join("\n");
        const existing = fs.readFileSync(target, "utf8");
        const pattern = new RegExp(`${escapeRegex(HARNESS_BLOCK_START)}[\\s\\S]*?${escapeRegex(HARNESS_BLOCK_END)}`);
        const updated = pattern.test(existing)
            ? existing.replace(pattern, block)
            : `${existing.trimEnd()}${existing.trim() ? "\n\n" : ""}${block}\n`;
        atomicWriteText(target, updated);
        return { path: opts.targetRelPath, synced_entries: entries.length };
    }
}
