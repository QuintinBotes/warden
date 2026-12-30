import type { CTRFReport, CTRFTest } from '@warden/core';
import { ConvertError, stripAnsi, toReport } from './report';

/** `Running unittests src/lib.rs (target/debug/deps/shop_core-2fb50e99efc3fa62)`. */
const RUNNING = /^\s+Running .+\((?:.*[\\/])?([^\\/]+)-[0-9a-f]{16}(?:\.exe)?\)$/;
const DOC_TESTS = /^\s+Doc-tests (\S+)$/;
const BLOCK = /^running (\d+) tests?$/;
const TEST = /^test (.+) \.\.\. (ok|FAILED|ignored|bench:)(?:, .*| .*)?$/;
const RESULT =
  /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; \d+ filtered out(?:; finished in ([\d.]+)s)?/;
const CAPTURED = /^---- (.+) stdout ----$/;
const PANICKED = /^thread '.*' (?:\(\d+\) )?panicked at (.*):$/;

interface Binary {
  expected: number;
  tests: { name: string; outcome: string }[];
  /** What each failed test printed, by name. */
  captured: Map<string, string[]>;
  seconds: number | undefined;
}

/** What a failed test said: the panic's own words first, where it happened after them. */
function failure(lines: string[]): { message?: string; trace?: string } {
  const trace = lines.join('\n').trim();
  if (trace === '') return {};
  const panic = lines.findIndex((line) => PANICKED.test(line));
  if (panic === -1) return { message: trace, trace };
  const said = lines
    .slice(panic + 1)
    .filter((line) => !line.startsWith('note: run with `RUST_BACKTRACE'))
    .join('\n')
    .trim();
  return { message: `${said}\nat ${PANICKED.exec(lines[panic]!)![1]}`.trim(), trace };
}

/**
 * Converts the output of `cargo test --no-fail-fast` to CTRF.
 *
 * libtest prints no file and no time for a test, so a result carries its binary as `suite`
 * (`shop_core`, or an integration test's file stem) and a duration of 0 marked
 * `extra.durationUnknown`. The log has no clock either: `stop` is when it was last written.
 *
 * Every binary cargo started has to have reported, and every count libtest prints has to match the
 * tests found, or the log is refused. One thing no log can show is binaries cargo never got to:
 * a passing log cut exactly between two of them reads as a shorter run.
 */
export function cargoLogToCtrf(text: string, stop: number): CTRFReport {
  const suites: string[] = [];
  const binaries: Binary[] = [];
  let open: Binary | undefined;
  let capturing: string[] | undefined;
  let stoppedEarly = false;
  let failedTargets = false;

  for (const line of stripAnsi(text).split(/\r?\n/)) {
    // Cargo's own lines arrive on stderr and may land out of step with a binary's stdout, so the
    // names are collected in order here and paired with the binaries by position afterwards.
    const suite = RUNNING.exec(line) ?? DOC_TESTS.exec(line);
    if (suite) {
      suites.push(suite[1]!);
      continue;
    }
    if (/^error(\[E\d+\])?: could not compile /.test(line)) {
      throw new ConvertError(`cargo did not build the tests: ${line}`);
    }
    if (/^error: (?:doc)?test failed, to rerun pass /.test(line)) stoppedEarly = true;
    if (/^error: \d+ targets? failed:$/.test(line)) failedTargets = true;

    if (!open) {
      const block = BLOCK.exec(line);
      if (block) {
        open = { expected: Number(block[1]), tests: [], captured: new Map(), seconds: undefined };
        binaries.push(open);
      }
      continue;
    }

    if (open.tests.length < open.expected) {
      const test = TEST.exec(line);
      // `- should panic` is libtest's remark about the test, not part of its path.
      if (test)
        open.tests.push({ name: test[1]!.replace(/ - should panic$/, ''), outcome: test[2]! });
      continue;
    }

    const result = RESULT.exec(line);
    const tally = (...outcomes: string[]) =>
      String(open!.tests.filter((t) => outcomes.includes(t.outcome)).length);
    // A failed test may have printed a result line of its own; the binary's is the one that counts
    // what was found.
    if (
      result &&
      result[1] === tally('ok') &&
      result[2] === tally('FAILED') &&
      result[3] === tally('ignored') &&
      result[4] === tally('bench:')
    ) {
      open.seconds = Number(result[5] ?? 0);
      open = undefined;
      capturing = undefined;
      continue;
    }

    const captured = CAPTURED.exec(line);
    if (captured && open.tests.some((t) => t.name === captured[1] && t.outcome === 'FAILED')) {
      capturing = [];
      open.captured.set(captured[1]!, capturing);
    } else if (line === 'failures:') {
      capturing = undefined;
    } else {
      capturing?.push(line);
    }
  }

  if (open) {
    const suite = suites[binaries.length - 1] ?? 'a test binary';
    throw new ConvertError(
      `the log ends inside ${suite}: ${open.tests.length} of ${open.expected} test(s) reported and ` +
        'no matching `test result:` line. Either it was cut off or the binary died.',
    );
  }
  if (binaries.length === 0) throw new ConvertError('this log holds no `running N tests` line');
  if (binaries.length !== suites.length) {
    throw new ConvertError(
      `cargo started ${suites.length} test binaries and ${binaries.length} reported, so the log is not whole`,
    );
  }
  // With `--no-fail-fast` a red run ends by naming its failed targets, and only then.
  const red = binaries.some((b) => b.tests.some((t) => t.outcome === 'FAILED'));
  if ((red || stoppedEarly) && !failedTargets) {
    throw new ConvertError(
      'cargo stopped at the first failing binary, or the log is cut off after it: the binaries ' +
        'after it never reported. Run `cargo test` with `--no-fail-fast`.',
    );
  }

  const tests = binaries.flatMap((binary, at) =>
    binary.tests.map(({ name, outcome }): CTRFTest => ({
      name,
      status: outcome === 'FAILED' ? 'failed' : outcome === 'ignored' ? 'skipped' : 'passed',
      duration: 0,
      suite: suites[at]!,
      ...(outcome === 'FAILED' && failure(binary.captured.get(name) ?? [])),
      extra: { durationUnknown: true },
    })),
  );
  const seconds = binaries.reduce((sum, b) => sum + (b.seconds ?? 0), 0);
  return toReport('cargo', tests, Math.round(stop - seconds * 1000), Math.round(stop));
}
