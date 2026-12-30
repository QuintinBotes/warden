import type { TestResult } from '@warden/core';
import { shouldQuarantine, type SqliteStore } from '@warden/test-management';

/** How many recent executions to consider when computing a test case's flake history. */
export const HISTORY_LIMIT = 1000;

/** Flake rate counting both hard FAILs and results that flaked to a non-FAIL. */
function flakeRateWithFlags(history: TestResult[]): number {
  if (history.length === 0) return 0;
  const flaky = history.filter((r) => r.status === 'FAIL' || r.flakeFlag).length;
  return flaky / history.length;
}

/** Whether a test case's stored history puts it in quarantine: `run`, `ingest` and `coverage`. */
export function isQuarantined(store: SqliteStore, testCaseId: string): boolean {
  return shouldQuarantine(flakeRateWithFlags(store.getRecentExecutions(testCaseId, HISTORY_LIMIT)));
}
