import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

/**
 * The committed bundle is what a runner executes, and nothing else here runs it: for several
 * releases it crashed on its first import while every unit test passed.
 */
it('the bundled action starts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'warden-bundle-'));
  try {
    const event = join(dir, 'event.json');
    await writeFile(event, '{}');
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
      { env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: event, 'INPUT_ANTHROPIC-API-KEY': 'x' } },
    );
    expect(stdout).toContain('no pull_request in the event payload');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
