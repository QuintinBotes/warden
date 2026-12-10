import { describe, expect, it } from 'vitest';
import { CTRFReportSchema, type CTRFTest } from '@warden/core';
import { playwrightJsonToCtrf } from './playwright-ctrf';

const playwrightJson = {
  config: { version: '1.61.1' },
  stats: { startTime: '2026-07-07T12:00:00.000Z', duration: 1234 },
  suites: [
    {
      title: 'checkout.spec.ts',
      file: 'e2e/checkout.spec.ts',
      specs: [
        {
          title: 'completes a purchase',
          file: 'e2e/checkout.spec.ts',
          tags: ['@smoke', '@apps/checkout'],
          tests: [
            { status: 'expected', results: [{ status: 'passed', duration: 500, attachments: [] }] },
          ],
        },
        {
          title: 'shows an error when the card is declined',
          file: 'e2e/checkout.spec.ts',
          tags: ['@regression'],
          tests: [
            {
              status: 'unexpected',
              results: [
                {
                  status: 'failed',
                  duration: 700,
                  error: {
                    message: 'Expected element to be visible',
                    stack: 'Error: Expected element to be visible\n    at checkout.spec.ts:42',
                  },
                  attachments: [
                    { name: 'screenshot', contentType: 'image/png', path: '/artifacts/shot.png' },
                    { name: 'video', contentType: 'video/webm', path: '/artifacts/vid.webm' },
                    { name: 'trace', contentType: 'application/zip', path: '/artifacts/trace.zip' },
                  ],
                },
              ],
            },
          ],
        },
      ],
      suites: [
        {
          title: 'edge cases',
          file: 'e2e/checkout.spec.ts',
          specs: [
            {
              title: 'is skipped in preview',
              file: 'e2e/checkout.spec.ts',
              tests: [
                {
                  status: 'skipped',
                  results: [{ status: 'skipped', duration: 0, attachments: [] }],
                },
              ],
            },
            {
              title: 'times out talking to the gateway',
              file: 'e2e/checkout.spec.ts',
              tests: [
                {
                  status: 'unexpected',
                  results: [{ status: 'timedOut', duration: 30000, attachments: [] }],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

function byName(tests: CTRFTest[], name: string): CTRFTest {
  const found = tests.find((t) => t.name === name);
  if (!found) throw new Error(`no CTRF test named ${name}`);
  return found;
}

describe('playwrightJsonToCtrf', () => {
  it('produces a CTRFReportSchema-valid report', () => {
    const report = playwrightJsonToCtrf(playwrightJson, { toolVersion: '1.61.1' });
    expect(CTRFReportSchema.safeParse(report).success).toBe(true);
  });

  it('sets the tool to playwright with the given version', () => {
    const report = playwrightJsonToCtrf(playwrightJson, { toolVersion: '9.9.9' });
    expect(report.results.tool.name).toBe('playwright');
    expect(report.results.tool.version).toBe('9.9.9');
  });

  it('walks nested suites and converts every spec', () => {
    const report = playwrightJsonToCtrf(playwrightJson);
    expect(report.results.tests).toHaveLength(4);
  });

  it('maps playwright statuses passed/failed/skipped/timedOut', () => {
    const { tests } = playwrightJsonToCtrf(playwrightJson).results;
    expect(byName(tests, 'completes a purchase').status).toBe('passed');
    expect(byName(tests, 'shows an error when the card is declined').status).toBe('failed');
    expect(byName(tests, 'is skipped in preview').status).toBe('skipped');
    expect(byName(tests, 'times out talking to the gateway').status).toBe('failed');
  });

  it('carries name, duration, message, filePath and tags', () => {
    const { tests } = playwrightJsonToCtrf(playwrightJson).results;
    const passing = byName(tests, 'completes a purchase');
    expect(passing.duration).toBe(500);
    expect(passing.filePath).toBe('e2e/checkout.spec.ts');
    expect(passing.tags).toEqual(['@smoke', '@apps/checkout']);

    const failing = byName(tests, 'shows an error when the card is declined');
    expect(failing.message).toContain('Expected element to be visible');
  });

  it('puts captured media paths (video/screenshot/trace) into extra', () => {
    const { tests } = playwrightJsonToCtrf(playwrightJson).results;
    const failing = byName(tests, 'shows an error when the card is declined');
    expect(failing.extra).toMatchObject({
      screenshot: '/artifacts/shot.png',
      video: '/artifacts/vid.webm',
      trace: '/artifacts/trace.zip',
    });
  });

  it('computes a summary with per-status counts', () => {
    const { summary } = playwrightJsonToCtrf(playwrightJson).results;
    expect(summary).toMatchObject({
      tests: 4,
      passed: 1,
      failed: 2,
      skipped: 1,
      pending: 0,
      other: 0,
    });
    expect(summary.start).toBe(Date.parse('2026-07-07T12:00:00.000Z'));
    expect(summary.stop).toBe(summary.start + 1234);
  });
});

describe('playwrightJsonToCtrf — an interrupted run', () => {
  // Playwright marks every unfinished test `interrupted` when the run is cut short:
  // `--max-failures` tripped, the global timeout hit, or the process took SIGINT/SIGTERM.
  const interruptedJson = {
    config: { version: '1.61.1' },
    stats: { startTime: '2026-07-07T12:00:00.000Z', duration: 1200 },
    suites: [
      {
        title: 'checkout.spec.ts',
        file: 'e2e/checkout.spec.ts',
        specs: [
          {
            title: 'adds to cart',
            file: 'e2e/checkout.spec.ts',
            tests: [{ results: [{ status: 'passed', duration: 100 }] }],
          },
          {
            title: 'completes payment',
            file: 'e2e/checkout.spec.ts',
            tests: [{ results: [{ status: 'interrupted', duration: 0 }] }],
          },
        ],
      },
    ],
  };

  it('records an interrupted test as pending, never as skipped', () => {
    const { tests } = playwrightJsonToCtrf(interruptedJson).results;
    // `skipped` is a choice the author made; `pending` is a test that started and never finished.
    expect(byName(tests, 'completes payment').status).toBe('pending');
  });

  it('counts the unfinished test under pending so the summary is not silently green', () => {
    const { summary } = playwrightJsonToCtrf(interruptedJson).results;
    expect(summary).toMatchObject({ tests: 2, passed: 1, failed: 0, skipped: 0, pending: 1 });
  });
});

describe('never greener than Playwright itself', () => {
  const pass = { status: 'passed', duration: 1 };
  const fail = { status: 'failed', duration: 1, error: { message: 'boom' } };
  const convert = (tests: unknown[], rest: object = {}) =>
    playwrightJsonToCtrf({
      suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', specs: [{ title: 'pays', tests }] }],
      ...rest,
    }).results;

  it('reports a failure in any project, not only the last', () => {
    const { tests, summary } = convert([
      { projectName: 'chromium', status: 'unexpected', results: [fail] },
      { projectName: 'webkit', status: 'expected', results: [pass] },
    ]);
    expect(summary).toMatchObject({ tests: 2, passed: 1, failed: 1 });
    expect(tests.map((t) => [t.suite, t.status])).toEqual([
      ['[chromium]', 'failed'],
      ['[webkit]', 'passed'],
    ]);
  });

  it.each([
    ['a test.fail that fails is a pass', 'expected', [fail], 'passed'],
    ['a test.fail that passes is a failure', 'unexpected', [pass], 'failed'],
    ['a test that never got to run is unfinished', 'skipped', [], 'pending'],
    ['an interrupted test is unfinished', 'skipped', [{ status: 'interrupted' }], 'pending'],
  ])('%s', (_name, status, results, expected) => {
    const { tests } = convert([{ status, expectedStatus: 'passed', results }]);
    expect(tests[0]!.status).toBe(expected);
  });

  it('says when a test needed a retry', () => {
    const { tests } = convert([{ status: 'flaky', results: [fail, pass] }]);
    expect(tests[0]).toMatchObject({ status: 'passed', flaky: true, retries: 1 });
  });

  it('fails the run on an error outside any test', () => {
    const { tests, summary } = playwrightJsonToCtrf(
      {
        suites: [],
        errors: [
          { message: 'Cannot find module x', location: { file: '/repo/e2e/a.spec.ts', line: 3 } },
        ],
      },
      { cwd: '/repo' },
    ).results;
    expect(summary.failed).toBe(1);
    expect(tests[0]).toMatchObject({ filePath: 'e2e/a.spec.ts', line: 3 });
    expect(tests[0]!.message).toContain('Cannot find module x');
  });

  it('leaves a filter that matched nothing to the gate', () => {
    const report = playwrightJsonToCtrf({ errors: [{ message: 'Error: No tests found' }] });
    expect(report.results.tests).toEqual([]);
  });

  it('keeps same-named tests in different describes apart', () => {
    const spec = { title: 'works', tests: [{ status: 'expected', results: [pass] }] };
    const { tests } = playwrightJsonToCtrf({
      suites: [
        {
          title: 'a.spec.ts',
          suites: [
            { title: 'cart', specs: [spec] },
            { title: 'checkout', specs: [spec] },
          ],
        },
      ],
    }).results;
    expect(tests.map((t) => t.suite)).toEqual(['cart', 'checkout']);
  });

  it('gives paths from the repository, not from the test folder', () => {
    const { tests } = playwrightJsonToCtrf(
      {
        config: { rootDir: '/repo/e2e' },
        suites: [{ file: 'a.spec.ts', specs: [{ title: 'x', file: 'a.spec.ts', tests: [] }] }],
      },
      { cwd: '/repo' },
    ).results;
    expect(tests[0]!.filePath).toBe('e2e/a.spec.ts');
  });
});
