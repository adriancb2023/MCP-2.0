#!/usr/bin/env node
/** Automatic workspace stack scanner, project memory seeder, and `mcp2-init` CLI. */
import { type InstallScope, type PlatformPathsEnv } from "./harness_adapters.js";
import { Database } from "./memory_engine/db.js";
import { MemoryStore } from "./memory_engine/memory_store.js";
export interface WorkspaceScan {
    name: string;
    stack: string[];
    commands: Record<string, string>;
    services: string[];
    source_files: string[];
    harness_profile: string;
    suggested_docs_dir: string;
    template_dirs: string[];
}
export declare function scanWorkspaceStack(workspaceRoot: string): WorkspaceScan;
export declare function buildOnboardingPrompt(prefs: Record<string, unknown>): Record<string, unknown> | null;
export type WorkspaceScanResult = ReturnType<typeof scanWorkspaceStack>;
export declare function ensureProjectBootstrapped(db: Database, memory: MemoryStore, workspaceRoot: string, projectId?: string | null, precomputedScan?: WorkspaceScanResult | null): {
    projectId: string;
    seededEntries: string[];
    prefs: Record<string, unknown>;
    onboarding: Record<string, unknown> | null;
    scan: WorkspaceScanResult;
};
export declare function bootstrapWorkspace(opts: {
    db: Database;
    memory: MemoryStore;
    workspaceRoot: string;
    serverPackageRoot: string;
    projectId?: string | null;
    harness?: string;
    scope?: InstallScope;
    portable?: boolean;
    npxPackage?: string | null;
    dryRun?: boolean;
    platformEnv?: PlatformPathsEnv;
}): Record<string, unknown>;
export declare function main(argv?: string[]): Promise<number>;
