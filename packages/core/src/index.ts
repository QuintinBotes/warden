/**
 * `@warden/core` — the contract surface. Everything the platform shares lives here:
 * domain schemas, the CTRF report format, and the provider / browser / reporter / agent /
 * plugin interfaces that every other package implements. Waves 1–3 depend only on this.
 *
 * Test doubles and fixtures are published separately at `@warden/core/testing`.
 */
export * from './errors';
export * from './ids';
export * from './schema';
export * from './ctrf';
export * from './change-surface';
export * from './gate-report';
export * from './llm';
export * from './browser';
export * from './reporter';
export * from './agent';
export * from './plugin';
export * from './gate-policy';
export * from './config';
export * from './gates';
export * from './cli-invocation';
export * from './logger';
export * from './secrets';
export * from './v2';
export * from './coverage-sync';
export * from './apply-unified-diff';
export * from './proactive-heal';
export * from './visual';
export * from './flake-intelligence';
export * from './data-fixtures';
export * from './api-contracts';
export * from './grid';
export * from './test-management-sync';
export * from './vcs';
export * from './cuj';
export * from './impact';
export * from './traffic';
export * from './auth';
export * from './share';
export * from './plugin-manifest';
export * from './text-safety';
