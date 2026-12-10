import {
  contentId,
  ctrfTestIdentity,
  readPriority,
  type CTRFReport,
  type TestExecution,
  type TestResult,
  type TestStatus,
} from '@warden/core';

/**
 * Maps a CTRF test status onto the Warden `TestStatus` enum. CTRF's `pending` roughly
 * corresponds to a test that was started but never finished, which we treat as `BLOCKED` —
 * and `BLOCKED` blocks the merge gate, because an unfinished test's result is unknown.
 * That is where Playwright's `interrupted` lands.
 *
 * `other` (a catch-all in CTRF) is treated as `SKIP`: the runners that emit it do so for
 * findings that are deliberately non-blocking — an informational ZAP alert, a visual diff
 * configured with `gate: 'warn'` — so it must not be conflated with an unfinished test.
 */
const CTRF_STATUS_MAP: Record<CTRFReport['results']['tests'][number]['status'], TestStatus> = {
  passed: 'PASS',
  failed: 'FAIL',
  skipped: 'SKIP',
  pending: 'BLOCKED',
  other: 'SKIP',
};

/** Options for {@link ctrfToExecution}. */
export interface CtrfToExecutionOptions {
  /** The `TestPlan` this execution belongs to. Defaults to `'ad-hoc'`. */
  testPlanId?: string;
  /** What triggered this run. Defaults to `'manual'`. */
  triggerType?: TestExecution['triggerType'];
  /** A ref describing the trigger (grep tag, PR number, ...). Defaults to `'local'`. */
  triggerRef?: string;
  /** Defaults to `'ci'`. */
  environment?: string;
  /**
   * Retry/flake metadata keyed by `ctrfTestIdentity` — the same
   * identity used to derive `testCaseId`. When present for a test, its `retries`/`flakeFlag` are
   * stamped from here (instead of the hardcoded `0`/`false`), and a flaky pass becomes `FLAKY`.
   */
  retryMeta?: Map<string, { retries: number; flakeFlag: boolean }>;
}

/**
 * Converts a CTRF report (as produced by the runner) into a Warden `TestExecution` so it can
 * be handed to a `Reporter`, whose contract is fixed to `report(execution, ctx)`. Each CTRF
 * test becomes one `TestResult`; the test's stable id is derived from its file path + name via
 * `contentId` so the same test always maps to the same `testCaseId` across runs.
 */
export function ctrfToExecution(
  report: CTRFReport,
  opts: CtrfToExecutionOptions = {},
): TestExecution {
  const results: TestResult[] = report.results.tests.map((test) => {
    const identity = ctrfTestIdentity(test);
    const meta = opts.retryMeta?.get(identity);
    // Warden's own retry rounds and the runner's native ones both make a test flaky.
    const flaky = meta?.flakeFlag === true || test.flaky === true;
    const result: TestResult = {
      testCaseId: contentId('TC', identity),
      name: test.name,
      status: flaky ? 'FLAKY' : CTRF_STATUS_MAP[test.status],
      duration: test.duration,
      retries: Math.max(meta?.retries ?? 0, test.retries ?? 0),
      flakeFlag: flaky,
      artifacts: [],
    };
    // Criticality reaches the gate only if the runner marked it. `blockOnCritical` and
    // `warnOnHighCount` are decided on this field, so an unmarked test stays unmarked.
    const priority = readPriority(test);
    if (priority !== undefined) {
      result.priority = priority;
    }
    if (test.filePath !== undefined) {
      result.filePath = test.filePath;
    }
    if (test.line !== undefined) {
      result.line = test.line;
    }
    // Media the runner captured, so the dashboard and the PR report can link to it.
    const media = (key: string): string | undefined =>
      typeof test.extra?.[key] === 'string' ? (test.extra[key] as string) : undefined;
    const screenshotPath = media('screenshot') ?? media('screenshotPath');
    const videoPath = media('video') ?? media('videoPath');
    const tracePath = media('trace') ?? media('tracePath');
    if (screenshotPath) result.screenshotPath = screenshotPath;
    if (videoPath) result.videoPath = videoPath;
    if (tracePath) result.tracePath = tracePath;
    // The dashboard groups and filters results by where they came from. A Vitest run reports
    // a suite and no file path, so dropping this left every result in such a run ungroupable.
    if (test.suite !== undefined) {
      result.suite = test.suite;
    }
    if (test.message !== undefined) {
      result.errorMessage = test.message;
    }
    return result;
  });

  return {
    id: contentId('EXEC', `${opts.triggerRef ?? 'local'}:${report.results.summary.start}`),
    testPlanId: opts.testPlanId ?? 'ad-hoc',
    triggerType: opts.triggerType ?? 'manual',
    triggerRef: opts.triggerRef ?? 'local',
    environment: opts.environment ?? 'ci',
    startedAt: new Date(report.results.summary.start),
    completedAt: new Date(report.results.summary.stop),
    results,
  };
}
