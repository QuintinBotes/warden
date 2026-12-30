import { CTRFReportSchema, WardenError, type CTRFReport, type CTRFTest } from '@warden/core';
import type { z } from 'zod';

const ANSI = /\x1b\[[0-9;]*m/g;

export function stripAnsi(value: string): string {
  return value.replace(ANSI, '');
}

/** Raised for an input that is cut off, malformed or not what the format says it is. */
export class ConvertError extends WardenError {
  constructor(message: string) {
    super(message, 'E_CONVERT');
    this.name = 'ConvertError';
  }
}

/** Parses `text` as JSON of `schema`'s shape, or says which field is not what `what` writes. */
export function parseReport<T>(text: string, schema: z.ZodType<T>, what: string): T {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new ConvertError(`this is not a whole ${what}: ${(err as Error).message}`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new ConvertError(`this is not a ${what}: ${issues}`);
  }
  return parsed.data;
}

/** A CTRF report over `tests`, its counts taken from them. */
export function toReport(tool: string, tests: CTRFTest[], start: number, stop: number): CTRFReport {
  const count = (status: CTRFTest['status']) => tests.filter((t) => t.status === status).length;
  return CTRFReportSchema.parse({
    results: {
      tool: { name: tool },
      summary: {
        tests: tests.length,
        passed: count('passed'),
        failed: count('failed'),
        skipped: count('skipped'),
        pending: count('pending'),
        other: count('other'),
        start,
        stop,
      },
      tests,
    },
  });
}
