import { z } from 'zod';

/**
 * CTRF — the Common Test Report Format. A universal JSON schema for test results so
 * Warden speaks one report language regardless of whether tests ran under Playwright,
 * Vitest, k6, or ZAP. See https://ctrf.io.
 */

export const CTRFTestSchema = z.object({
  name: z.string(),
  status: z.enum(['passed', 'failed', 'skipped', 'pending', 'other']),
  duration: z.number(),
  message: z.string().optional(),
  trace: z.string().optional(),
  filePath: z.string().optional(),
  /**
   * The suite the test belongs to. Vitest and Jest reporters emit this where Playwright
   * emits `filePath`, and it is the only grouping some runners report at all — dropped
   * here, a whole run arrives at the dashboard with nothing to group or filter by.
   */
  suite: z.string().optional(),
  tags: z.array(z.string()).optional(),
  /** 1-based line of the test in `filePath`, when the runner reports one. */
  line: z.number().int().positive().optional(),
  /** Extra attempts the runner made, and whether the test only passed on one of them. */
  retries: z.number().int().nonnegative().optional(),
  flaky: z.boolean().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
export type CTRFTest = z.infer<typeof CTRFTestSchema>;

export const CTRFSummarySchema = z.object({
  tests: z.number(),
  passed: z.number(),
  failed: z.number(),
  skipped: z.number(),
  pending: z.number(),
  other: z.number(),
  start: z.number(),
  stop: z.number(),
});
export type CTRFSummary = z.infer<typeof CTRFSummarySchema>;

export const CTRFReportSchema = z.object({
  results: z.object({
    tool: z.object({ name: z.string(), version: z.string().optional() }),
    summary: CTRFSummarySchema,
    tests: z.array(CTRFTestSchema),
    environment: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type CTRFReport = z.infer<typeof CTRFReportSchema>;

/**
 * Stable identity of one test: file, suite and title. The suite matters — two `describe` blocks
 * may hold the same title, and one title runs once per runner project (`[webkit] cart`) — because
 * results that share an identity are treated as attempts of the same test, and a pass then hides
 * the other one's failure.
 */
export function ctrfTestIdentity(test: CTRFTest): string {
  return [test.filePath, test.suite, test.name].filter(Boolean).join('::');
}

/**
 * Merges several CTRF reports into one (e.g. smoke + regression + api tiers).
 * Declared here as the platform contract; implemented by the reporter (WS-14).
 */
export type MergeCtrf = (reports: CTRFReport[]) => CTRFReport;
