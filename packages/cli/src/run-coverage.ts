import { existsSync } from 'node:fs';
import {
  contentId,
  WardenError,
  type CoverageStatus,
  type Requirement,
  type TestResult,
  type TestStatus,
} from '@warden/core';
import { computeCoverage, SqliteStore, type LatestResults } from '@warden/test-management';
import { HISTORY_LIMIT, isQuarantined } from './flake-state';

/** Names the JSON's shape, so a reader can refuse one it does not know. */
export const COVERAGE_SCHEMA = 'warden.coverage/1';

/** One execution's answer for one test. */
export interface CoverageLatest {
  executionId: string;
  startedAt: string;
  triggerRef: string;
}

/** What the store says about one asked test key. */
export interface KeyCoverage {
  key: string;
  testCaseId: string;
  /** The requirements that name this key. Empty: no requirement does. */
  requirementIds: string[];
  /** The newest execution holding this key, or `null` when none does. */
  latest: (CoverageLatest & { status: TestStatus; error?: string }) | null;
  quarantined: boolean;
}

/** What the store says about one requirement. */
export interface RequirementCoverage {
  id: string;
  title: string;
  status: CoverageStatus;
  linkedKeys: string[];
  /** Keys it names that no execution in the store holds. */
  unlinkedKeys: string[];
  /** The newest execution holding any of its tests. */
  latest: CoverageLatest | null;
}

/** A tracked test that is quarantined, or that some execution saw flake. */
export interface FlakyTest {
  key: string;
  testCaseId: string;
  quarantined: boolean;
  /** How often it has been put in quarantine. */
  quarantineEvents: number;
}

/** `warden coverage --json`: `keys` when keys were asked for, else `requirements` and `flaky`. */
export interface CoverageReport {
  schema: typeof COVERAGE_SCHEMA;
  store: string;
  keys?: KeyCoverage[];
  requirements?: RequirementCoverage[];
  flaky?: FlakyTest[];
}

/** Worst first: a test that reported twice in one run is as good as its worst answer. */
const WORST_FIRST: TestStatus[] = ['FAIL', 'BLOCKED', 'FLAKY', 'SKIP', 'PASS'];

function worst(latest: LatestResults): TestResult {
  return latest.results.reduce((a, b) =>
    WORST_FIRST.indexOf(b.status) < WORST_FIRST.indexOf(a.status) ? b : a,
  );
}

interface CoveredRequirement {
  /** With `coverageStatus` recomputed. */
  requirement: Requirement;
  tests: { key: string; testCaseId: string; latest: LatestResults | undefined }[];
}

/** Each requirement's coverage from the newest execution of each of its tests. */
export function withCoverage(
  store: SqliteStore,
  requirements: Requirement[],
): CoveredRequirement[] {
  const latest = new Map<string, LatestResults | undefined>();
  for (const id of requirements.flatMap((r) => r.linkedTestIds)) {
    if (!latest.has(id)) latest.set(id, store.getLatestResults(id));
  }
  const results = [...latest.values()].filter((l) => l !== undefined).map(worst);
  return computeCoverage(requirements, results, {}).map((requirement) => {
    const keys = new Map((requirement.linkedTestKeys ?? []).map((k) => [contentId('TC', k), k]));
    return {
      requirement,
      tests: requirement.linkedTestIds.map((id) => ({
        // A requirement synced from a tracker names ids only.
        key: keys.get(id) ?? id,
        testCaseId: id,
        latest: latest.get(id),
      })),
    };
  });
}

const reference = (latest: LatestResults): CoverageLatest => ({
  executionId: latest.executionId,
  startedAt: latest.startedAt.toISOString(),
  triggerRef: latest.triggerRef,
});

function keyCoverage(store: SqliteStore, requirements: Requirement[], key: string): KeyCoverage {
  const testCaseId = contentId('TC', key);
  const latest = store.getLatestResults(testCaseId);
  let answer: KeyCoverage['latest'] = null;
  if (latest) {
    const result = worst(latest);
    const error = result.errorMessage?.split('\n').find((line) => line.trim() !== '');
    answer = {
      ...reference(latest),
      status: result.status,
      ...(error !== undefined && { error: error.trim() }),
    };
  }
  return {
    key,
    testCaseId,
    requirementIds: requirements
      .filter((r) => r.linkedTestIds.includes(testCaseId))
      .map((r) => r.id),
    latest: answer,
    quarantined: isQuarantined(store, testCaseId),
  };
}

/**
 * Reads what the store last observed: of the asked `keys`, or with none of every requirement it
 * holds. Never creates a store: a path with nothing at it is an error, not an empty answer.
 */
export function runCoverage(opts: { db: string; keys?: string[] }): CoverageReport {
  if (!existsSync(opts.db)) {
    throw new WardenError(`there is no store at ${opts.db}`, 'CLI_NO_STORE');
  }
  const store = new SqliteStore(opts.db);
  try {
    const requirements = store.getRequirements();
    const head = { schema: COVERAGE_SCHEMA, store: opts.db } as const;
    if (opts.keys && opts.keys.length > 0) {
      return { ...head, keys: opts.keys.map((key) => keyCoverage(store, requirements, key)) };
    }

    const covered = withCoverage(store, requirements);
    const tests = new Map(covered.flatMap((c) => c.tests.map((t) => [t.testCaseId, t.key])));
    const flaky = [...tests].flatMap(([testCaseId, key]): FlakyTest[] => {
      const quarantined = isQuarantined(store, testCaseId);
      const flaked = store
        .getRecentExecutions(testCaseId, HISTORY_LIMIT)
        .some((r) => r.flakeFlag || r.status === 'FLAKY');
      if (!quarantined && !flaked) return [];
      const events = store.listQuarantineEvents(testCaseId);
      return [
        {
          key,
          testCaseId,
          quarantined,
          quarantineEvents: events.filter((e) => e.event === 'quarantined').length,
        },
      ];
    });
    return {
      ...head,
      requirements: covered.map(({ requirement, tests }) => {
        const newest = tests
          .flatMap((t) => (t.latest ? [t.latest] : []))
          .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
        return {
          id: requirement.id,
          title: requirement.title,
          status: requirement.coverageStatus,
          linkedKeys: tests.filter((t) => t.latest).map((t) => t.key),
          unlinkedKeys: tests.filter((t) => !t.latest).map((t) => t.key),
          latest: newest ? reference(newest) : null,
        };
      }),
      flaky,
    };
  } finally {
    store.close();
  }
}

/** The same answer as lines for a person. */
export function describeCoverage(report: CoverageReport): string {
  const lines: string[] = [];
  for (const k of report.keys ?? []) {
    const status = k.latest ? `${k.latest.status} (${k.latest.executionId})` : 'NOT_TESTED';
    lines.push(`${status}${k.quarantined ? ' quarantined' : ''}: ${k.key}`);
    if (k.latest?.error) lines.push(`  ${k.latest.error}`);
    if (k.requirementIds.length === 0) lines.push('  no requirement names this key');
  }
  for (const r of report.requirements ?? []) {
    lines.push(`${r.status}: ${r.id} ${r.title}`);
    for (const key of r.unlinkedKeys) lines.push(`  unlinked: ${key}`);
  }
  for (const f of report.flaky ?? []) {
    lines.push(
      `${f.quarantined ? 'quarantined' : 'flaky'}: ${f.key} (quarantined ${f.quarantineEvents} time(s))`,
    );
  }
  if (report.requirements?.length === 0) lines.push('the store holds no requirement');
  return `${lines.join('\n')}\n`;
}
