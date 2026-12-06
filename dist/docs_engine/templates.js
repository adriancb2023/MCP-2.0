/** Eta template engine for token-saving document and configuration creation. */
import fs from "node:fs";
import path from "node:path";
import { Eta } from "eta";
import YAML from "yaml";
import { atomicWriteText, resolveSafePath, summarizeDiff } from "../security.js";
import { markdownToYaml, resolveDocTargetPath, structuredDataToMarkdown } from "./md_to_yaml.js";
const ALLOWED_YAML_EXTS = new Set([".yaml", ".yml"]);
const ALLOWED_DOC_EXTS = new Set([".yaml", ".yml", ".md"]);
export function isYamlFilePath(filePath) {
    return ALLOWED_YAML_EXTS.has(path.extname(filePath).toLowerCase());
}
export function isManagedDocFilePath(filePath) {
    return ALLOWED_DOC_EXTS.has(path.extname(filePath).toLowerCase());
}
export const TEMPLATE_METADATA = {
    adr: {
        file: "adr.yaml.eta",
        description: "Architecture Decision Record (.yaml)",
        ext: ".yaml",
        required: ["title", "context", "decision"],
        optional: ["number", "status", "date", "consequences", "supersedes", "tags"],
    },
    readme: {
        file: "readme.yaml.eta",
        description: "Project README (.yaml)",
        ext: ".yaml",
        required: ["name", "summary"],
        optional: ["stack", "install", "usage", "sections"],
    },
    skill: {
        file: "skill.yaml.eta",
        description: "Agent Skill definition (.yaml)",
        ext: ".yaml",
        harnesses: ["antigravity", "claude", "opencode"],
        required: ["name", "description", "rules"],
        optional: ["examples"],
    },
    agents: {
        file: "agents.yaml.eta",
        description: "Repository agents instructions (.yaml)",
        ext: ".yaml",
        harnesses: ["opencode", "antigravity", "codex"],
        required: ["project_name"],
        optional: ["stack", "commands", "rules"],
    },
    "cursor-rule": {
        file: "cursor-rule.yaml.eta",
        description: "Cursor IDE rule config (.yaml)",
        ext: ".yaml",
        harnesses: ["cursor"],
        required: ["description", "rules"],
        optional: ["title", "globs", "always_apply"],
    },
    "copilot-instructions": {
        file: "copilot-instructions.yaml.eta",
        description: "VS Code / GitHub Copilot instructions (.yaml)",
        ext: ".yaml",
        harnesses: ["vscode", "copilot"],
        required: ["title", "rules"],
        optional: ["apply_to"],
    },
    "claude-rule": {
        file: "claude-rule.yaml.eta",
        description: "Claude Code modular rule (.yaml)",
        ext: ".yaml",
        harnesses: ["claude"],
        required: ["title", "rules"],
        optional: ["paths"],
    },
    "github-workflow": {
        file: "github-workflow.yml.eta",
        description: "GitHub Actions CI workflow (.yml)",
        ext: ".yml",
        required: ["name", "runtime"],
        optional: ["branches", "install_cmd", "lint_cmd", "test_cmd"],
    },
    compose: {
        file: "compose.yml.eta",
        description: "Docker Compose service file (.yml)",
        ext: ".yml",
        required: ["services"],
        optional: ["project_name", "networks", "volumes"],
    },
    "decisions-export": {
        file: "decisions_export.yaml.eta",
        description: "Exported decisions & context report (.yaml)",
        ext: ".yaml",
        required: ["entries"],
        optional: ["project_id"],
    },
    "pitfalls-export": {
        file: "pitfalls_export.yaml.eta",
        description: "Exported cross-project pitfalls & fixes (.yaml)",
        ext: ".yaml",
        required: ["entries"],
        optional: ["project_id"],
    },
    "living-doc": {
        file: "living-doc.yaml.eta",
        description: "AIDLC / Harness v2 living project doc (spec, product, design, architecture)",
        ext: ".yaml",
        harnesses: ["aidlc"],
        required: ["title", "sections"],
        optional: ["kind", "last_run", "version", "sha256", "summary", "tags"],
    },
    "unit-plan": {
        file: "unit-plan.yaml.eta",
        description: "AIDLC / Harness v2 SDD unit plan (tasks, files, wave, shared_design ref)",
        ext: ".yaml",
        harnesses: ["aidlc"],
        required: ["unit", "files", "tasks"],
        optional: ["run_id", "wave", "shared_design", "tags"],
    },
};
export class TemplateEngine {
    templatesDir;
    customDir;
    defaultEta;
    customEta;
    constructor(templatesDir, customDir = null) {
        this.templatesDir = templatesDir;
        this.customDir = customDir;
        this.defaultEta = new Eta({
            views: templatesDir,
            autoEscape: false,
            autoTrim: false,
        });
        this.customEta =
            customDir && fs.existsSync(customDir)
                ? new Eta({ views: customDir, autoEscape: false, autoTrim: false })
                : null;
    }
    catalog(extraDirs = []) {
        const items = [];
        const knownFiles = new Set(Object.values(TEMPLATE_METADATA).map((m) => m.file));
        for (const dir of extraDirs) {
            if (!fs.existsSync(dir))
                continue;
            for (const file of fs.readdirSync(dir).sort()) {
                if (file.endsWith(".yaml.eta") ||
                    file.endsWith(".yml.eta") ||
                    file.endsWith(".yml") ||
                    file.endsWith(".yaml") ||
                    file.endsWith(".md")) {
                    const isMd = file.endsWith(".md");
                    items.push({
                        template: file.replace(/\.[^.]+\.eta$/, "").replace(/\.eta$/, ""),
                        file,
                        ext: file.endsWith(".yml") || file.endsWith(".yml.eta")
                            ? ".yml"
                            : isMd || file.endsWith(".md.eta")
                                ? ".md"
                                : ".yaml",
                        description: isMd
                            ? `Workspace Markdown template (${dir})`
                            : `Workspace YAML template (${dir})`,
                        required: [],
                        optional: [],
                    });
                }
            }
        }
        for (const [name, meta] of Object.entries(TEMPLATE_METADATA)) {
            items.push({ template: name, ...meta });
        }
        for (const dir of [this.customDir, this.templatesDir]) {
            if (!dir || !fs.existsSync(dir))
                continue;
            for (const file of fs.readdirSync(dir).sort()) {
                if (file.endsWith(".eta") && !knownFiles.has(file)) {
                    items.push({
                        template: file.replace(/\.[^.]+\.eta$/, "").replace(/\.eta$/, ""),
                        file,
                        description: "Custom template",
                        required: [],
                        optional: [],
                    });
                }
            }
        }
        return items;
    }
    buildTemplateCtx(variables) {
        return {
            number: "0001",
            status: "Accepted",
            date: "",
            consequences: [],
            supersedes: null,
            tags: [],
            stack: [],
            commands: {},
            rules: [],
            sections: [],
            examples: [],
            branches: ["main"],
            networks: {},
            volumes: [],
            project_name: "app",
            project_id: null,
            install: null,
            usage: null,
            install_cmd: null,
            lint_cmd: null,
            test_cmd: null,
            yamlDoc: (obj) => YAML.stringify(obj, { indent: 2 }),
            ...variables,
        };
    }
    renderNativeMarkdownTemplate(templateName, variables, extraDirs) {
        const cleanName = templateName.trim();
        const stem = cleanName.replace(/\.(md|markdown|md\.eta|yaml|yml|yaml\.eta|yml\.eta)$/i, "");
        const ctx = this.buildTemplateCtx(variables);
        const interpolate = (rawTpl) => rawTpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k) => k in ctx ? String(ctx[k] ?? "") : `{{${k}}}`);
        for (const dir of [...extraDirs, ...(this.customDir ? [this.customDir] : [])]) {
            if (!dir || !fs.existsSync(dir))
                continue;
            for (const candName of [`${stem}.md.eta`, `${stem}.md`, `${stem}.markdown`]) {
                const candidate = path.join(dir, candName);
                if (!fs.existsSync(candidate))
                    continue;
                if (candName.endsWith(".eta")) {
                    const wsEta = new Eta({ views: dir, autoEscape: false, autoTrim: false });
                    return wsEta.render(`./${candName}`, ctx);
                }
                return interpolate(fs.readFileSync(candidate, "utf8"));
            }
        }
        return null;
    }
    render(templateName, variables = {}, extraDirs = []) {
        const cleanName = templateName.trim();
        const stemFromLegacy = cleanName.replace(/\.(md|markdown|mdc|json)$/i, "");
        const meta = TEMPLATE_METADATA[cleanName] ?? TEMPLATE_METADATA[stemFromLegacy];
        let filename = meta ? meta.file : cleanName;
        if (!filename.endsWith(".eta") && !fs.existsSync(path.join(this.templatesDir, filename))) {
            const files = fs.existsSync(this.templatesDir) ? fs.readdirSync(this.templatesDir) : [];
            const candidate = files.find((f) => (f.startsWith(cleanName) || f.startsWith(stemFromLegacy)) && f.endsWith(".eta"));
            if (candidate)
                filename = candidate;
        }
        if (meta) {
            const missing = meta.required.filter((req) => !(req in variables));
            if (missing.length > 0) {
                throw new Error(`Template ${JSON.stringify(templateName)} missing required vars: ${missing.join(", ")}`);
            }
        }
        const ctx = this.buildTemplateCtx(variables);
        const interpolateLegacy = (rawTpl) => rawTpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k) => k in ctx ? String(ctx[k] ?? "") : `{{${k}}}`);
        let rendered = null;
        for (const dir of extraDirs) {
            if (!fs.existsSync(dir))
                continue;
            // Prefer YAML variants in extraDirs, fallback to legacy `.md` template auto-converted to YAML.
            const candidates = meta
                ? [filename]
                : [
                    filename,
                    `${stemFromLegacy}.yaml.eta`,
                    `${stemFromLegacy}.yml.eta`,
                    `${stemFromLegacy}.yaml`,
                    `${stemFromLegacy}.yml`,
                    `${stemFromLegacy}.md`,
                ];
            for (const candName of candidates) {
                const candidate = path.join(dir, candName);
                if (!fs.existsSync(candidate))
                    continue;
                if (candName.endsWith(".eta")) {
                    const wsEta = new Eta({ views: dir, autoEscape: false, autoTrim: false });
                    rendered = wsEta.render(`./${candName}`, ctx);
                }
                else if (candName.endsWith(".md") || candName.endsWith(".markdown")) {
                    rendered = markdownToYaml(interpolateLegacy(fs.readFileSync(candidate, "utf8")));
                }
                else {
                    rendered = interpolateLegacy(fs.readFileSync(candidate, "utf8"));
                }
                break;
            }
            if (rendered !== null)
                break;
        }
        if (rendered === null && this.customEta && this.customDir && fs.existsSync(path.join(this.customDir, filename))) {
            rendered = this.customEta.render(`./${filename}`, ctx);
        }
        if (rendered === null) {
            if (!fs.existsSync(path.join(this.templatesDir, filename))) {
                throw new Error(`Template ${JSON.stringify(templateName)} not found.`);
            }
            rendered = this.defaultEta.render(`./${filename}`, ctx);
        }
        YAML.parse(rendered);
        return rendered;
    }
    createFile(opts) {
        const resolved = resolveDocTargetPath(opts.path);
        if (!resolved.outputFormat || !isManagedDocFilePath(resolved.outputPath)) {
            throw new Error(`YAML+Markdown mode: target ${JSON.stringify(opts.path)} must be .yaml, .yml, .md, or convertible (.json/.mdc -> .yaml, .markdown -> .md).`);
        }
        const outputPath = resolved.outputPath;
        const target = resolveSafePath(opts.workspaceRoot, outputPath);
        if (fs.existsSync(target) && !opts.overwrite) {
            throw new Error(`Target ${JSON.stringify(outputPath)} already exists; set overwrite=true to replace it.`);
        }
        let rendered;
        if (opts.content !== undefined && (!opts.template || !opts.template.trim())) {
            const ext = path.extname(opts.path).toLowerCase();
            if (resolved.outputFormat === "md") {
                rendered = opts.content.endsWith("\n") ? opts.content : `${opts.content}\n`;
            }
            else if (ext === ".json") {
                rendered = YAML.stringify(JSON.parse(opts.content), { indent: 2 });
            }
            else if (ext === ".yaml" || ext === ".yml") {
                YAML.parse(opts.content);
                rendered = opts.content.endsWith("\n") ? opts.content : `${opts.content}\n`;
            }
            else {
                rendered = markdownToYaml(opts.content);
            }
        }
        else if (opts.template && opts.template.trim()) {
            if (resolved.outputFormat === "md") {
                const nativeMd = this.renderNativeMarkdownTemplate(opts.template, opts.vars ?? {}, opts.extraDirs ?? []);
                if (nativeMd !== null) {
                    rendered = nativeMd.endsWith("\n") ? nativeMd : `${nativeMd}\n`;
                }
                else {
                    const yamlRendered = this.render(opts.template, opts.vars ?? {}, opts.extraDirs ?? []);
                    rendered = structuredDataToMarkdown(YAML.parse(yamlRendered));
                }
            }
            else {
                rendered = this.render(opts.template, opts.vars ?? {}, opts.extraDirs ?? []);
            }
        }
        else if (opts.vars && Object.keys(opts.vars).length > 0) {
            rendered =
                resolved.outputFormat === "md"
                    ? structuredDataToMarkdown(opts.vars)
                    : YAML.stringify(opts.vars, { indent: 2 });
        }
        else {
            throw new Error("doc.create requires `template`, raw `content`, or `vars`.");
        }
        const before = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
        const summary = summarizeDiff(before, rendered);
        if (!opts.dryRun) {
            atomicWriteText(target, rendered);
        }
        const relPath = path.relative(path.resolve(opts.workspaceRoot), target).replace(/\\/g, "/");
        return {
            op: "doc.create",
            status: opts.dryRun ? "dry_run" : "ok",
            ...(opts.template ? { template: opts.template } : {}),
            path: relPath,
            ...(resolved.convertedFrom
                ? { converted_from: resolved.convertedFrom, conversion: resolved.conversion }
                : {}),
            lines: summary.total_lines,
            bytes: summary.bytes,
        };
    }
}
