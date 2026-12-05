#!/usr/bin/env node
/** CLI entrypoint for decoupled batch embedding sync and lazy single-query search. */
export declare function syncMain(argv?: string[]): Promise<number>;
export declare function queryMain(argv?: string[]): Promise<number>;
export declare function main(argv?: string[]): Promise<number>;
