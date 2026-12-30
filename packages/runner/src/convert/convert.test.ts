import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ctrfTestIdentity, type CTRFReport } from '@warden/core';
import { cargoLogToCtrf, vitestJsonToCtrf, wdioJsonToCtrf } from './index';

/** Real output of each tool, with only the machine's own paths replaced by `/repo`. */
const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf-8');

const statuses = (report: CTRFReport) =>
  Object.fromEntries(report.results.tests.map((t) => [ctrfTestIdentity(t), t.status]));

describe('vitestJsonToCtrf', () => {
  const report = vitestJsonToCtrf(fixture('vitest.json'), '/repo');

  it('keys each test by its file and full name', () => {
    expect(statuses(report)).toEqual({
      'broken.test.ts::Vitest could not run this file': 'failed',
      'shop.test.ts::cart adds a line': 'passed',
      'shop.test.ts::cart totals the lines': 'failed',
      'shop.test.ts::cart prints a receipt': 'skipped',
      'shop.test.ts::cart emails a receipt': 'skipped',
      'shop.test.ts::retries': 'passed',
    });
  });

  it('counts a file that would not import as a failure', () => {
    const broken = report.results.tests.find((t) => t.filePath === 'broken.test.ts');
    expect(broken?.message).toContain("Cannot find module './missing'");
    expect(report.results.summary).toMatchObject({ tests: 6, passed: 2, failed: 2, skipped: 2 });
  });

  it('marks a test that passed on a retry as flaky', () => {
    const retried = report.results.tests.find((t) => t.name === 'retries');
    expect(retried).toMatchObject({ flaky: true, retries: 1 });
  });

  it('refuses a report that is cut off, of another shape, or short of its own count', () => {
    const whole = fixture('vitest.json');
    expect(() => vitestJsonToCtrf(whole.slice(0, -40), '/repo')).toThrow('not a whole Vitest');
    expect(() => vitestJsonToCtrf('{}', '/repo')).toThrow('not a Vitest JSON report');
    const json = JSON.parse(whole);
    json.testResults.pop();
    expect(() => vitestJsonToCtrf(JSON.stringify(json), '/repo')).toThrow('counts 5 test(s)');
  });

  it('refuses a run that failed without naming a failure', () => {
    const json = JSON.parse(fixture('vitest.json'));
    json.testResults = json.testResults.slice(1);
    json.testResults[0].status = 'passed';
    for (const test of json.testResults[0].assertionResults) test.status = 'passed';
    expect(() => vitestJsonToCtrf(JSON.stringify(json), '/repo')).toThrow('names no failure');
  });
});

describe('cargoLogToCtrf', () => {
  const report = cargoLogToCtrf(fixture('cargo.txt'), 1_798_640_000_000);

  it('keys each test by its binary and its path', () => {
    expect(statuses(report)).toEqual({
      'shop_core::tests::prints': 'skipped',
      'shop_core::tests::adds': 'passed',
      'shop_core::tests::refuses_a_negative': 'passed',
      'shop_core::tests::rounds_up': 'failed',
      'checkout::a_basket_totals': 'passed',
      'shop_core::src/lib.rs - add (line 5)': 'passed',
    });
  });

  it("carries the panic's words first and is not misled by what the test printed", () => {
    const failed = report.results.tests.find((t) => t.status === 'failed');
    expect(failed?.message?.split('\n')[0]).toBe(
      'assertion `left == right` failed: the total rounds up',
    );
    expect(failed?.message).toContain('at src/lib.rs:22:9');
    expect(failed?.trace).toContain('9 passed; 0 failed');
  });

  it('says a duration is unknown rather than inventing one', () => {
    for (const test of report.results.tests) {
      expect(test).toMatchObject({ duration: 0, extra: { durationUnknown: true } });
    }
    expect(report.results.summary.stop).toBe(1_798_640_000_000);
  });

  it('reads a log in which every test passed', () => {
    const passed = cargoLogToCtrf(fixture('cargo-pass.txt'), 1);
    expect(passed.results.summary).toMatchObject({ tests: 5, passed: 4, failed: 0, skipped: 1 });
  });

  it("pairs binaries with cargo's lines when the two streams arrive out of step", () => {
    const lines = fixture('cargo.txt').split('\n');
    const main = lines.findIndex((l) => l.includes('src/main.rs'));
    const [moved] = lines.splice(main, 1);
    lines.splice(lines.indexOf('running 4 tests'), 0, moved!);
    expect(statuses(cargoLogToCtrf(lines.join('\n'), 1))).toEqual(statuses(report));
  });

  it('refuses a log cut off at any line before the last binary reported', () => {
    const whole = fixture('cargo.txt');
    const lines = whole.split('\n');
    const last = lines.findLastIndex((l) => l.startsWith('test result:'));
    for (let at = 0; at <= last; at++) {
      expect(() => cargoLogToCtrf(lines.slice(0, at).join('\n'), 1), `${at} lines`).toThrow();
    }
  });

  it('refuses a run that stopped at its first failing binary', () => {
    expect(() => cargoLogToCtrf(fixture('cargo-failfast.txt'), 1)).toThrow('--no-fail-fast');
  });

  it('refuses a build that failed', () => {
    const log = 'error: could not compile `shop-core` (lib test) due to 1 previous error\n';
    expect(() => cargoLogToCtrf(log, 1)).toThrow('did not build');
  });
});

describe('wdioJsonToCtrf', () => {
  it('keys each scenario by its file, suite and title', () => {
    const report = wdioJsonToCtrf(fixture('wdio.json'), '/repo/artifacts/e2e/warden');
    expect(report.results.summary).toMatchObject({ tests: 6, passed: 1, failed: 4, skipped: 1 });
    const [first] = report.results.tests;
    expect(ctrfTestIdentity(first!)).toBe(
      'tests/e2e/layouts.e2e.ts::Pane layouts in the real window (spec 051) > ' +
        'a_new_pane_starts_its_shell_in_the_directory_the_focused_shell_is_in_by_every_route',
    );
    expect(first?.message).toContain('did not open the command palette');
    expect(first?.extra?.['screenshot']).toMatch(/^\/repo\/artifacts\/e2e\/screenshots\/.+\.png$/);
  });

  it('keeps a spec that ran no scenario as a report of none', () => {
    const report = wdioJsonToCtrf(fixture('wdio-empty.json'), '/repo');
    expect(report.results.summary).toMatchObject({ tests: 0, passed: 0 });
  });

  it('refuses a report that is cut off or of another tool', () => {
    expect(() => wdioJsonToCtrf(fixture('wdio.json').slice(0, 900), '/repo')).toThrow('whole');
    expect(() => wdioJsonToCtrf(fixture('vitest.json'), '/repo')).toThrow('not a WebdriverIO');
  });
});
