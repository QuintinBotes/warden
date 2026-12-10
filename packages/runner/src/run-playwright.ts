import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrowserError, withoutSecrets, type CTRFReport } from '@warden/core';
import { playwrightJsonToCtrf } from './playwright-ctrf';
import { resolvePlaywrightCli } from './playwright-cli';

/**
 * Integration glue that actually shells out to Playwright. Launching real browsers is not
 * unit-tested; which binary gets launched is — see `run-playwright.test.ts`, which drives a real
 * child process through a stand-in CLI on disk. The pure conversion this delegates to,
 * {@link playwrightJsonToCtrf}, is covered separately.
 */

export interface RunPlaywrightOptions {
  /** Playwright `--grep` filter (e.g. a tier tag like `@smoke`). */
  grep?: string;
  /** Working directory to run Playwright in. Defaults to the current process cwd. */
  cwd?: string;
  /** Path to a Playwright config file (`--config`). */
  configPath?: string;
  /** Tool version to stamp into the CTRF report. */
  toolVersion?: string;
  /** Extra environment variables for the child process. */
  env?: Record<string, string>;
  /**
   * Playwright `--shard` slice for this lane, e.g. `'3/8'` (from a grid `ShardAssignment`). Fans
   * the tier across N CI shards. Optional — omit for an unsharded run.
   */
  shard?: string;
  /**
   * Remote grid connect endpoint (a provider Playwright connect URL). Surfaced to the Playwright
   * config via `PLAYWRIGHT_CONNECT_WS_ENDPOINT` so a desktop lane drives the grid instead of a
   * local browser. Optional — omit for a local run.
   */
  connectUrl?: string;
}

async function shellPlaywright(opts: RunPlaywrightOptions): Promise<CTRFReport> {
  const args = ['test', '--reporter=json'];
  if (opts.grep) args.push('--grep', opts.grep);
  if (opts.configPath) args.push('--config', opts.configPath);
  if (opts.shard) args.push('--shard', opts.shard);

  const cwd = opts.cwd ?? process.cwd();
  // Resolved, never fetched: `npx playwright` installs the package when the repo has none, so a
  // repo that never asked for Playwright got one downloaded and a run that tested nothing.
  const cli = resolvePlaywrightCli(cwd, { ...process.env, ...opts.env });

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'warden-playwright-'));
  try {
    // To a file, not stdout: a `console.log` in the project's config or global setup shares
    // stdout with the report and makes it unparseable. Older Playwrights read only the _NAME.
    const jsonPath = path.join(tmp, 'report.json');
    const env = {
      ...withoutSecrets(process.env),
      ...(opts.connectUrl && { PLAYWRIGHT_CONNECT_WS_ENDPOINT: opts.connectUrl }),
      ...opts.env,
      PLAYWRIGHT_JSON_OUTPUT_FILE: jsonPath,
      PLAYWRIGHT_JSON_OUTPUT_NAME: jsonPath,
    };

    // Playwright exits non-zero when tests fail and still writes its report, so the exit code is
    // a cross-check below rather than an error here.
    const run = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(cli, args, { cwd, env });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      },
    );

    const raw = await fs.readFile(jsonPath, 'utf-8').catch(() => run.stdout);
    if (!raw.trim()) {
      throw new BrowserError(`playwright produced no JSON output. stderr: ${run.stderr}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new BrowserError(`failed to parse playwright JSON report: ${(err as Error).message}`);
    }

    const report = playwrightJsonToCtrf(json, { toolVersion: opts.toolVersion, cwd });
    const { tests, summary } = report.results;
    if (run.code !== 0 && tests.length > 0 && summary.failed === 0 && summary.pending === 0) {
      throw new BrowserError(
        `playwright exited with ${run.code} but its report names no failing test, so the result ` +
          `cannot be trusted. stderr: ${run.stderr}`,
      );
    }
    return report;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Run Playwright browser tests and return a CTRF report. Rejects with a {@link BrowserError} when
 * the project has no Playwright installed — Warden will not download one to fill the gap.
 */
export function runPlaywright(opts: RunPlaywrightOptions = {}): Promise<CTRFReport> {
  return shellPlaywright(opts);
}

/** Run Playwright-driven API tests (defaults to the `@api` grep tag) and return a CTRF report. */
export function runApiTests(opts: RunPlaywrightOptions = {}): Promise<CTRFReport> {
  return shellPlaywright({ grep: '@api', ...opts });
}
