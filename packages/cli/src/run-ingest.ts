import { promises as fs } from 'node:fs';
import path from 'node:path';
import { load as parseYaml } from 'js-yaml';
import { z } from 'zod';
import { contentId, RequirementSchema, WardenError, type Requirement } from '@warden/core';
import { mergeCtrf, readCtrfReports } from '@warden/reporter';
import { SqliteStore } from '@warden/test-management';
import { ctrfToExecution } from './ctrf-execution';
import { isQuarantined } from './flake-state';
import { withCoverage } from './run-coverage';

/** The requirements file: what is claimed, and the tests (by identity) that hold each claim. */
const RequirementsFileSchema = z.array(
  z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    type: RequirementSchema.shape.type,
    tests: z.array(z.string().min(1)),
  }),
);

/** Options for {@link runIngest}. */
export interface RunIngestOptions {
  db: string;
  reports: string;
  requirements?: string;
  environment?: string;
  triggerRef?: string;
}

/** Return value of {@link runIngest}. */
export interface RunIngestResult {
  executionId: string;
  results: number;
  reports: number;
  /** Requirements at least one of whose tests some execution in the store holds. */
  linked: number;
  /** Keys a requirement names that no execution in the store holds. */
  unlinked: { requirementId: string; key: string }[];
  /** Keys answered only by an earlier execution, not by the one just stored. */
  answeredEarlier: number;
}

async function readRequirements(file: string): Promise<Requirement[]> {
  let raw: unknown;
  try {
    raw = parseYaml(await fs.readFile(file, 'utf-8'));
  } catch (err) {
    throw new WardenError(`cannot read ${file}: ${(err as Error).message}`, 'CLI_REQUIREMENTS');
  }
  const parsed = RequirementsFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new WardenError(
      `${file} is not a requirements file: ${issues.join('; ')}`,
      'CLI_REQUIREMENTS',
    );
  }
  const seen = new Set<string>();
  return parsed.data.map(({ id, title, type, tests }) => {
    if (seen.has(id)) {
      throw new WardenError(`${file} holds ${id} twice`, 'CLI_REQUIREMENTS');
    }
    seen.add(id);
    const keys = [...new Set(tests)];
    return {
      id,
      title,
      type,
      linkedTestIds: keys.map((key) => contentId('TC', key)),
      linkedTestKeys: keys,
      coverageStatus: 'NOT_TESTED',
    };
  });
}

/**
 * Stores every CTRF report under `opts.reports` as one execution and links the requirements to it.
 * Everything is read and checked before the store is opened, so a bad input changes nothing.
 */
export async function runIngest(
  opts: RunIngestOptions,
  deps: { now?: () => Date } = {},
): Promise<RunIngestResult> {
  const requirements = opts.requirements ? await readRequirements(opts.requirements) : [];
  const reports = await readCtrfReports(opts.reports);
  if (reports.length === 0) {
    throw new WardenError(`there is no CTRF report under ${opts.reports}`, 'CLI_INGEST_EMPTY');
  }
  const undated = reports.find((report) => report.results.summary.start <= 0);
  if (undated) {
    throw new WardenError(
      `a ${undated.results.tool.name} report says no start time, so its run has no place in the history`,
      'CLI_INGEST_UNDATED',
    );
  }
  const execution = ctrfToExecution(mergeCtrf(reports), {
    ...(opts.triggerRef !== undefined && { triggerRef: opts.triggerRef }),
    ...(opts.environment !== undefined && { environment: opts.environment }),
  });
  if (execution.results.length === 0) {
    throw new WardenError(
      `the ${reports.length} report(s) under ${opts.reports} hold no test result`,
      'CLI_INGEST_EMPTY',
    );
  }

  await fs.mkdir(path.dirname(path.resolve(opts.db)), { recursive: true });
  const store = new SqliteStore(opts.db);
  try {
    // The tests somebody tracks, plus any that needed a retry: the same two `warden run` watches.
    const watched = new Set([
      ...requirements.flatMap((r) => r.linkedTestIds),
      ...execution.results.filter((r) => r.flakeFlag).map((r) => r.testCaseId),
    ]);
    const before = new Map([...watched].map((id) => [id, isQuarantined(store, id)]));
    store.saveExecution(execution);
    for (const [testCaseId, was] of before) {
      const is = isQuarantined(store, testCaseId);
      if (is === was) continue;
      store.recordQuarantineEvent({
        testCaseId,
        event: is ? 'quarantined' : 'cleared',
        at: (deps.now ?? (() => new Date()))(),
      });
    }

    const covered = withCoverage(store, requirements);
    for (const { requirement } of covered) store.saveRequirement(requirement);

    const keys = covered.flatMap((c) => c.tests.map((t) => ({ ...t, id: c.requirement.id })));
    return {
      executionId: execution.id,
      results: execution.results.length,
      reports: reports.length,
      linked: covered.filter((c) => c.tests.some((t) => t.latest)).length,
      unlinked: keys.filter((k) => !k.latest).map((k) => ({ requirementId: k.id, key: k.key })),
      answeredEarlier: new Set(
        keys.filter((k) => k.latest && k.latest.executionId !== execution.id).map((k) => k.key),
      ).size,
    };
  } finally {
    store.close();
  }
}
