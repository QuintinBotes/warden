import path from 'node:path';
import { z } from 'zod';
import type { CTRFReport, CTRFTest } from '@warden/core';
import { ConvertError, parseReport, stripAnsi, toReport } from './report';

/** What `vitest run --reporter=json` writes, as far as a verdict needs it. */
const VitestJsonSchema = z.object({
  numTotalTests: z.number(),
  startTime: z.number(),
  success: z.boolean(),
  testResults: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      message: z.string().default(''),
      endTime: z.number(),
      assertionResults: z.array(
        z.object({
          fullName: z.string(),
          status: z.enum(['passed', 'failed', 'skipped', 'pending', 'todo', 'disabled']),
          duration: z.number().nullish(),
          failureMessages: z.array(z.string()).nullish(),
        }),
      ),
    }),
  ),
});

/** `pending` is a test vitest collected and never finished, which is not a skip. */
const STATUS: Record<string, CTRFTest['status']> = { todo: 'skipped', disabled: 'skipped' };

/**
 * Converts a Vitest JSON report to CTRF. Each test's file is relative to `repoRoot` and its name
 * is Vitest's `fullName`, so its identity is `<file>::<describes and title>`.
 */
export function vitestJsonToCtrf(text: string, repoRoot: string): CTRFReport {
  const report = parseReport(text, VitestJsonSchema, 'Vitest JSON report');
  const tests: CTRFTest[] = [];
  let stop = report.startTime;

  for (const file of report.testResults) {
    stop = Math.max(stop, file.endTime);
    const filePath = path.relative(repoRoot, file.name).split(path.sep).join('/');
    for (const test of file.assertionResults) {
      const failures = (test.failureMessages ?? []).map(stripAnsi);
      const status = STATUS[test.status] ?? (test.status as CTRFTest['status']);
      // Vitest keeps the failed attempts of a test that then passed on a retry.
      const flaky = status === 'passed' && failures.length > 0;
      tests.push({
        name: test.fullName,
        status,
        duration: test.duration ?? 0,
        filePath,
        ...(failures.length > 0 && { message: failures.join('\n\n') }),
        ...(flaky && { flaky: true, retries: failures.length }),
      });
    }
    // An import that threw, or a hook outside every test: Vitest fails the file and no test in it.
    if (file.status === 'failed' && !file.assertionResults.some((t) => t.status === 'failed')) {
      tests.push({
        name: 'Vitest could not run this file',
        status: 'failed',
        duration: 0,
        filePath,
        message: stripAnsi(file.message) || 'the file failed outside every test',
      });
    }
  }

  const held = report.testResults.reduce((n, file) => n + file.assertionResults.length, 0);
  if (held !== report.numTotalTests) {
    throw new ConvertError(
      `the Vitest report counts ${report.numTotalTests} test(s) and holds ${held}, so it is not whole`,
    );
  }
  if (!report.success && tests.length > 0 && !tests.some((t) => t.status === 'failed')) {
    throw new ConvertError('the Vitest report says the run failed and names no failure');
  }
  return toReport('vitest', tests, report.startTime, stop);
}
