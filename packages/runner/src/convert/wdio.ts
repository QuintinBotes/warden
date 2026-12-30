import path from 'node:path';
import { z } from 'zod';
import type { CTRFReport } from '@warden/core';
import { ConvertError, parseReport, stripAnsi, toReport } from './report';

/** One spec file's report: WebdriverIO has no JSON reporter of its own that says all of this. */
const WdioJsonSchema = z.object({
  tool: z.literal('webdriverio'),
  started: z.string(),
  stopped: z.string(),
  scenarios: z.array(
    z.object({
      suite: z.string(),
      title: z.string(),
      file: z.string(),
      state: z.enum(['passed', 'failed', 'skipped']),
      durationMs: z.number(),
      error: z.string().optional(),
      screenshot: z.string().optional(),
    }),
  ),
});

function at(value: string, field: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new ConvertError(`\`${field}\` is not a date: ${value}`);
  return ms;
}

/**
 * Converts one spec's WebdriverIO report to CTRF. A scenario's identity is
 * `<file>::<suite> > <title>`, and its screenshot is resolved against `reportDir`, the directory
 * the report names it relative to.
 */
export function wdioJsonToCtrf(text: string, reportDir: string): CTRFReport {
  const report = parseReport(text, WdioJsonSchema, 'WebdriverIO spec report');
  const tests = report.scenarios.map((s) => ({
    name: `${s.suite} > ${s.title}`,
    status: s.state,
    duration: s.durationMs,
    filePath: s.file,
    ...(s.error !== undefined && { message: stripAnsi(s.error), trace: stripAnsi(s.error) }),
    ...(s.screenshot !== undefined && {
      extra: { screenshot: path.resolve(reportDir, s.screenshot) },
    }),
  }));
  return toReport(
    'webdriverio',
    tests,
    at(report.started, 'started'),
    at(report.stopped, 'stopped'),
  );
}
