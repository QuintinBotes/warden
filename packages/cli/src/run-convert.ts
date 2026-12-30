import { promises as fs } from 'node:fs';
import path from 'node:path';
import { WardenError, type CTRFReport } from '@warden/core';
import { cargoLogToCtrf, vitestJsonToCtrf, wdioJsonToCtrf } from '@warden/runner';

/** The formats `warden convert --from` reads. */
export const CONVERT_FORMATS = ['vitest-json', 'cargo-log', 'wdio-json'] as const;
export type ConvertFormat = (typeof CONVERT_FORMATS)[number];

/** Options for {@link runConvert}. */
export interface RunConvertOptions {
  from: string;
  file: string;
  out: string;
  /** What a Vitest report's absolute file paths are made relative to. Defaults to the cwd. */
  repoRoot?: string;
}

/**
 * Converts one tool's own output to a CTRF report at `opts.out`. An input that is cut off or is not
 * that format throws and writes nothing: an empty report would read as a run with nothing wrong.
 */
export async function runConvert(opts: RunConvertOptions): Promise<CTRFReport> {
  const input = path.resolve(opts.file);
  const from = CONVERT_FORMATS.find((format) => format === opts.from);
  if (from === undefined) {
    throw new WardenError(
      `cannot convert from "${opts.from}"; the formats are ${CONVERT_FORMATS.join(', ')}`,
      'CLI_CONVERT_FORMAT',
    );
  }
  const text = await fs.readFile(input, 'utf-8');

  let report: CTRFReport;
  try {
    if (from === 'vitest-json') {
      report = vitestJsonToCtrf(text, path.resolve(opts.repoRoot ?? '.'));
    } else if (from === 'wdio-json') {
      report = wdioJsonToCtrf(text, path.dirname(input));
    } else {
      report = cargoLogToCtrf(text, (await fs.stat(input)).mtimeMs);
    }
  } catch (err) {
    throw new WardenError(`${opts.file}: ${(err as Error).message}`, 'CLI_CONVERT_INPUT');
  }

  await fs.mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
  await fs.writeFile(opts.out, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
