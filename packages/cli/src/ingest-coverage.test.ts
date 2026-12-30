import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CTRFReport } from '@warden/core';
import { SqliteStore } from '@warden/test-management';
import { buildProgram } from './program';
import type { CoverageReport } from './run-coverage';

/** Real output of the three tools; `packages/runner/src/convert` says how it was taken. */
const FIXTURES = fileURLToPath(new URL('../../runner/src/convert/fixtures/', import.meta.url));

const ADDS = 'shop.test.ts::cart adds a line';
const TOTALS = 'shop.test.ts::cart totals the lines';
const RECEIPT = 'shop.test.ts::cart prints a receipt';
const BASKET = 'checkout::a_basket_totals';
const GONE = 'shop.test.ts::cart refunds';

const REQUIREMENTS = `
- id: REQ-ADD
  title: A basket adds up
  type: story
  tests: ["${ADDS}", "${BASKET}"]
- id: REQ-TOTAL
  title: A cart totals its lines
  type: story
  tests: ["${ADDS}", "${TOTALS}"]
- id: REQ-RECEIPT
  title: A receipt is printed
  type: feature
  tests: ["${RECEIPT}"]
- id: REQ-REFUND
  title: A refund is made
  type: feature
  tests: ["${GONE}"]
`;

let dir: string;
let db: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'warden-ingest-'));
  db = path.join(dir, 'store', 'warden.sqlite');
  writeFileSync(path.join(dir, 'requirements.yaml'), REQUIREMENTS);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function warden(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const proc: { exitCode?: number | string | null | undefined } = {};
  const program = buildProgram({
    proc,
    env: {},
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
  });
  await program.parseAsync(['node', 'warden', ...argv]).catch(() => undefined);
  return { code: proc.exitCode ?? 0, stdout: out.join(''), stderr: err.join('') };
}

const convert = (from: string, file: string, out: string) =>
  warden(
    'convert',
    '--from',
    from,
    file,
    '--out',
    path.join(dir, 'ctrf', out),
    '--repo-root',
    '/repo',
  );

const ingest = (ref: string) =>
  warden(
    ...['ingest', '--db', db, '--reports', path.join(dir, 'ctrf')],
    ...['--requirements', path.join(dir, 'requirements.yaml')],
    ...['--environment', 'local', '--trigger-ref', ref],
  );

const coverage = async (...keys: string[]): Promise<CoverageReport> => {
  const asked = await warden(
    'coverage',
    '--db',
    db,
    '--json',
    ...keys.flatMap((k) => ['--key', k]),
  );
  return JSON.parse(asked.stdout);
};

/** The cargo log, last written at a fixed time: a checkout's own times would move the run. */
function cargoLog(): string {
  const log = path.join(dir, 'cargo.log');
  writeFileSync(log, readFileSync(path.join(FIXTURES, 'cargo.txt')));
  utimesSync(log, 1_798_640_000, 1_798_640_000);
  return log;
}

async function convertAll() {
  await convert('vitest-json', path.join(FIXTURES, 'vitest.json'), 'vitest.json');
  await convert('cargo-log', cargoLog(), 'cargo.json');
  await convert('wdio-json', path.join(FIXTURES, 'wdio-empty.json'), 'e2e-gate.json');
}

/** One Vitest-shaped report of one test, `minute` minutes into the history. */
function oneTest(minute: number, status: 'passed' | 'failed', extra: object = {}) {
  const start = 1_800_000_000_000 + minute * 60_000;
  const report: CTRFReport = {
    results: {
      tool: { name: 'vitest' },
      summary: {
        ...{ tests: 1, passed: 0, failed: 0, skipped: 0, pending: 0, other: 0 },
        ...{ [status]: 1, start, stop: start + 1 },
      },
      tests: [
        { name: 'cart adds a line', filePath: 'shop.test.ts', status, duration: 1, ...extra },
      ],
    },
  };
  writeFileSync(path.join(dir, 'ctrf', 'vitest.json'), JSON.stringify(report));
}

describe('warden convert', () => {
  it('writes a report the gate reads', async () => {
    const converted = await convert(
      'vitest-json',
      path.join(FIXTURES, 'vitest.json'),
      'vitest.json',
    );
    expect(converted).toMatchObject({ code: 0, stderr: '' });
    expect(converted.stdout).toContain('converted 6 test(s), 2 passed, 2 failed');
    const gate = await warden('gate', '--reports', path.join(dir, 'ctrf'), '--cwd', dir);
    expect(gate.stdout).toContain('BLOCK — 2 test(s) failed');
  });

  it("dates a cargo run by its log's last write", async () => {
    await convert('cargo-log', cargoLog(), 'cargo.json');
    const { results } = JSON.parse(readFileSync(path.join(dir, 'ctrf', 'cargo.json'), 'utf-8'));
    expect(results.summary.stop).toBe(1_798_640_000_000);
  });

  it('fails on a cut-off input and writes no report', async () => {
    const cut = path.join(dir, 'cut.log');
    writeFileSync(cut, readFileSync(path.join(FIXTURES, 'cargo.txt'), 'utf-8').slice(0, 700));
    const converted = await convert('cargo-log', cut, 'cargo.json');
    expect(converted.code).toBe(1);
    expect(converted.stderr).toContain('cut.log: the log ends inside shop_core');
    expect(existsSync(path.join(dir, 'ctrf', 'cargo.json'))).toBe(false);
  });

  it('names the formats when asked for another', async () => {
    const converted = await convert('junit', path.join(FIXTURES, 'vitest.json'), 'x.json');
    expect(converted.code).toBe(1);
    expect(converted.stderr).toContain('vitest-json, cargo-log, wdio-json');
  });
});

describe('warden ingest', () => {
  it('stores every report as one execution and names the keys nothing ran', async () => {
    await convertAll();
    const done = await ingest('abc123');
    expect(done.stderr).toBe('');
    expect(done.stdout).toMatch(
      /^ingested 12 result\(s\) from 3 report\(s\) as EXEC-[0-9a-f]{8}$/m,
    );
    expect(done.stdout).toContain('linked 3 requirement(s)\n');
    expect(done.stdout.match(/^unlinked: .*$/gm)).toEqual([`unlinked: REQ-REFUND ${GONE}`]);
    expect(done.stdout).toContain(`wrote ${db}\n`);

    const store = new SqliteStore(db);
    const executions = store.listExecutions();
    store.close();
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({ triggerRef: 'abc123', environment: 'local' });
  });

  it('stores the same reports once however often they are ingested', async () => {
    await convertAll();
    const first = await ingest('abc123');
    expect((await ingest('abc123')).stdout).toBe(first.stdout);
    const store = new SqliteStore(db);
    expect(store.listExecutions()).toHaveLength(1);
    store.close();
  });

  it('refuses an input it cannot trust and leaves no store', async () => {
    const without = await ingest('a');
    expect(without.code).toBe(1);

    await convertAll();
    writeFileSync(path.join(dir, 'requirements.yaml'), '- id: REQ-1\n  title: no tests key\n');
    const malformed = await ingest('a');
    expect(malformed.code).toBe(1);
    expect(malformed.stderr).toContain('is not a requirements file');
    expect(existsSync(db)).toBe(false);
  });

  it('refuses reports that hold no test', async () => {
    await convert('wdio-json', path.join(FIXTURES, 'wdio-empty.json'), 'e2e.json');
    const done = await ingest('a');
    expect(done.code).toBe(1);
    expect(done.stderr).toContain('hold no test result');
    expect(existsSync(db)).toBe(false);
  });

  it('records a test entering and leaving quarantine', async () => {
    await convertAll();
    const expected = [
      ['passed', false, 0],
      ['failed', true, 1],
      ['failed', true, 1],
      ['failed', true, 1],
      ['failed', false, 1],
    ] as const;
    for (const [minute, [status, quarantined, quarantineEvents]] of expected.entries()) {
      oneTest(minute, status);
      await ingest(`c${minute}`);
      const [flaky] = (await coverage()).flaky!;
      if (!quarantined) expect(flaky).toBeUndefined();
      else expect(flaky).toMatchObject({ key: ADDS, quarantined, quarantineEvents });
    }
    const store = new SqliteStore(db);
    expect(store.listQuarantineEvents().map((e) => e.event)).toEqual(['quarantined', 'cleared']);
    store.close();
  });
});

describe('warden coverage', () => {
  it('answers each asked key with its execution and the first line of its error', async () => {
    await convertAll();
    const id = /as (EXEC-\w+)/.exec((await ingest('abc123')).stdout)![1];
    const report = await coverage(ADDS, TOTALS, GONE, 'shop.test.ts::retries');
    expect(report).toMatchObject({ schema: 'warden.coverage/1', store: db });
    expect(report.requirements).toBeUndefined();
    const [adds, totals, gone, retries] = report.keys!;
    expect(adds).toMatchObject({
      requirementIds: ['REQ-ADD', 'REQ-TOTAL'],
      latest: { status: 'PASS', executionId: id, triggerRef: 'abc123' },
      quarantined: false,
    });
    expect(totals!.latest).toMatchObject({
      status: 'FAIL',
      executionId: id,
      error: 'AssertionError: expected 2 to be 3 // Object.is equality',
    });
    expect(gone).toMatchObject({ requirementIds: ['REQ-REFUND'], latest: null });
    expect(retries).toMatchObject({ requirementIds: [], latest: { status: 'FLAKY' } });
  });

  it("answers every requirement with Warden's own coverage word when no key is asked", async () => {
    await convertAll();
    await ingest('abc123');
    const { requirements, keys } = await coverage();
    expect(keys).toBeUndefined();
    expect(requirements!.map((r) => [r.id, r.status, r.unlinkedKeys])).toEqual([
      ['REQ-ADD', 'PASSED', []],
      ['REQ-TOTAL', 'FAILED', []],
      ['REQ-RECEIPT', 'PARTIAL', []],
      ['REQ-REFUND', 'NOT_TESTED', [GONE]],
    ]);
    expect(requirements![3]!.latest).toBeNull();
  });

  it('reads a key that reported twice in one run as its worst answer', async () => {
    await convertAll();
    const file = path.join(dir, 'ctrf', 'vitest.json');
    const report: CTRFReport = JSON.parse(readFileSync(file, 'utf-8'));
    const totals = report.results.tests.find((t) => t.name === 'cart totals the lines')!;
    report.results.tests.push({ ...totals, status: 'passed' });
    writeFileSync(file, JSON.stringify(report));
    await ingest('abc123');
    expect((await coverage(TOTALS)).keys![0]!.latest!.status).toBe('FAIL');
    expect((await coverage()).requirements![1]!.status).toBe('FAILED');
  });

  it('answers from the newest run that holds the key, and says it was an earlier one', async () => {
    await convertAll();
    await ingest('full');
    oneTest(5, 'passed');
    rmSync(path.join(dir, 'ctrf', 'cargo.json'));
    rmSync(path.join(dir, 'ctrf', 'e2e-gate.json'));
    const later = await ingest('partial');
    expect(later.stdout).toContain('3 key(s) answered by an earlier execution only');
    const [adds, basket] = (await coverage(ADDS, BASKET)).keys!;
    expect([adds!.latest!.triggerRef, basket!.latest!.triggerRef]).toEqual(['partial', 'full']);
  });

  it('is an error, and creates nothing, when there is no store', async () => {
    const asked = await warden('coverage', '--db', db, '--json');
    expect(asked).toMatchObject({ code: 1, stdout: '' });
    expect(asked.stderr).toContain(`there is no store at ${db}`);
    expect(existsSync(db)).toBe(false);
  });

  it('prints lines for a person without --json', async () => {
    await convertAll();
    await ingest('abc123');
    const { stdout } = await warden('coverage', '--db', db);
    expect(stdout).toContain('FAILED: REQ-TOTAL A cart totals its lines');
    expect(stdout).toContain(`  unlinked: ${GONE}`);
  });
});
