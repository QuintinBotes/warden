import path from 'node:path';
import { CTRFReportSchema, type CTRFReport, type CTRFTest } from '@warden/core';

/**
 * Pure converter from a Playwright JSON report (`--reporter=json`) to a {@link CTRFReport}.
 *
 * The merge gate is decided on what comes out of here, so it must never read greener than
 * Playwright itself: every project's result is its own test, `outcome` (not the last attempt's
 * raw status) decides pass or fail, and an error outside any test — a spec that would not import,
 * a global setup that threw — becomes a failed test rather than an empty report.
 */

export interface PlaywrightJsonToCtrfOptions {
  /** Overrides the tool version recorded in the report (defaults to the Playwright config version). */
  toolVersion?: string;
  /** Test paths are made relative to this, so annotations land on the file. Playwright's own are
   *  relative to its `rootDir` (the testDir), which is not a path in the repository. */
  cwd?: string;
}

interface PwAttachment {
  name?: string;
  path?: string;
  contentType?: string;
}

interface PwResult {
  status?: string;
  duration?: number;
  error?: { message?: string; stack?: string };
  attachments?: PwAttachment[];
}

interface PwTest {
  /** The outcome over all attempts: `expected` | `unexpected` | `flaky` | `skipped`. */
  status?: string;
  expectedStatus?: string;
  projectName?: string;
  results?: PwResult[];
}

interface PwSpec {
  title?: string;
  file?: string;
  line?: number;
  tags?: string[];
  tests?: PwTest[];
}

interface PwSuite {
  title?: string;
  file?: string;
  specs?: PwSpec[];
  suites?: PwSuite[];
}

interface PwError {
  message?: string;
  stack?: string;
  location?: { file?: string; line?: number };
}

interface PwReport {
  config?: { version?: string; rootDir?: string };
  errors?: PwError[];
  stats?: { startTime?: string; duration?: number };
  suites?: PwSuite[];
}

const ANSI = /\x1b\[[0-9;]*m/g;

function stripAnsi(value: string): string {
  return value.replace(ANSI, '');
}

function mapStatus(status: string | undefined): CTRFTest['status'] {
  switch (status) {
    case 'passed':
      return 'passed';
    case 'failed':
    case 'timedOut':
      return 'failed';
    case 'skipped':
      return 'skipped';
    // Playwright marks every unfinished test `interrupted` when the run is cut short:
    // `--max-failures` tripped, the global timeout hit, or the process took SIGINT/SIGTERM.
    // The test started and never produced a result, which is CTRF's `pending` — not `skipped`,
    // which is a choice the author made and which the gate is entitled to read as harmless.
    case 'interrupted':
      return 'pending';
    default:
      return 'other';
  }
}

function collectMedia(result: PwResult | undefined): Record<string, unknown> {
  const media: Record<string, unknown> = {};
  for (const att of result?.attachments ?? []) {
    if (!att?.path || !att.name) continue;
    if (att.name === 'video' || att.name === 'screenshot' || att.name === 'trace') {
      media[att.name] = att.path;
    }
  }
  return media;
}

/**
 * The status the gate should see. An `interrupted` attempt is reported by Playwright as outcome
 * `skipped`, so it is checked first; so is a test that was expected to run and never did (a serial
 * group or a setup project failed before it), which is unfinished rather than skipped by choice.
 */
function outcome(test: PwTest, result: PwResult | undefined): CTRFTest['status'] {
  if (result?.status === 'interrupted') return 'pending';
  switch (test.status) {
    case 'expected':
    case 'flaky':
      return 'passed';
    case 'unexpected':
      return 'failed';
    case 'skipped':
      return test.expectedStatus === undefined || test.expectedStatus === 'skipped'
        ? 'skipped'
        : 'pending';
    default:
      return mapStatus(result?.status);
  }
}

function toCtrfTest(
  spec: PwSpec,
  test: PwTest | undefined,
  describes: string[],
  file: string | undefined,
): CTRFTest {
  // The final result is the authoritative attempt (retries append later results).
  const results = test?.results ?? [];
  const result = results[results.length - 1];
  const name = spec.title ?? 'unnamed test';
  const status = outcome(test ?? {}, result);
  const suite = [test?.projectName ? `[${test.projectName}]` : '', ...describes]
    .filter(Boolean)
    .join(' › ');

  const ctrfTest: CTRFTest = {
    name,
    status,
    duration: result?.duration ?? 0,
    filePath: file,
    ...(suite && { suite }),
    ...(spec.line && { line: spec.line }),
    ...(results.length > 1 && { retries: results.length - 1 }),
    ...(test?.status === 'flaky' && { flaky: true }),
  };

  const error = result?.error;
  if (error?.message) ctrfTest.message = stripAnsi(error.message);
  else if (status === 'failed' && result?.status === 'passed') {
    ctrfTest.message = 'Expected to fail (test.fail), but passed.';
  }
  if (error?.stack) ctrfTest.trace = stripAnsi(error.stack);

  if (spec.tags && spec.tags.length > 0) ctrfTest.tags = spec.tags;
  ctrfTest.extra = { ...collectMedia(result), grep: [...describes, name].join(' ') };

  return ctrfTest;
}

/** An error outside any test. Playwright exits non-zero on one while reporting zero failures. */
function errorToTest(error: PwError, cwd: string | undefined): CTRFTest {
  const message = stripAnsi(error.message ?? 'Playwright reported an error outside any test');
  const file = error.location?.file;
  return {
    name: `Playwright could not run: ${message.split('\n')[0]}`,
    status: 'failed',
    duration: 0,
    message,
    ...(error.stack && { trace: stripAnsi(error.stack) }),
    ...(file && { filePath: cwd ? path.relative(cwd, file) : file }),
    ...(error.location?.line && { line: error.location.line }),
  };
}

export function playwrightJsonToCtrf(
  json: unknown,
  opts: PlaywrightJsonToCtrfOptions = {},
): CTRFReport {
  const report = (json ?? {}) as PwReport;

  const rootDir = report.config?.rootDir;
  const repoPath = (file: string | undefined): string | undefined =>
    file && rootDir && opts.cwd ? path.relative(opts.cwd, path.resolve(rootDir, file)) : file;

  const tests: CTRFTest[] = [];
  const walk = (suites: PwSuite[] | undefined, describes: string[], depth: number): void => {
    for (const suite of suites ?? []) {
      // The top level is the file; only the suites below it are `describe` blocks.
      const titles = depth > 0 && suite.title ? [...describes, suite.title] : describes;
      for (const spec of suite.specs ?? []) {
        const file = repoPath(spec.file ?? suite.file);
        const runs = spec.tests?.length ? spec.tests : [undefined];
        for (const run of runs) tests.push(toCtrfTest(spec, run, titles, file));
      }
      walk(suite.suites, titles, depth + 1);
    }
  };
  walk(report.suites, [], 0);

  for (const error of report.errors ?? []) {
    // A filter that matched nothing is not a broken run: the gate already warns "no tests ran".
    if (/No tests found/.test(error.message ?? '')) continue;
    tests.push(errorToTest(error, opts.cwd));
  }

  const summary = {
    tests: tests.length,
    passed: tests.filter((t) => t.status === 'passed').length,
    failed: tests.filter((t) => t.status === 'failed').length,
    skipped: tests.filter((t) => t.status === 'skipped').length,
    pending: tests.filter((t) => t.status === 'pending').length,
    other: tests.filter((t) => t.status === 'other').length,
    start: 0,
    stop: 0,
  };

  const parsedStart = report.stats?.startTime ? Date.parse(report.stats.startTime) : NaN;
  const start = Number.isNaN(parsedStart) ? 0 : parsedStart;
  summary.start = start;
  summary.stop = start + (report.stats?.duration ?? 0);

  const version = opts.toolVersion ?? report.config?.version;

  return CTRFReportSchema.parse({
    results: {
      tool: { name: 'playwright', ...(version ? { version } : {}) },
      summary,
      tests,
    },
  });
}
