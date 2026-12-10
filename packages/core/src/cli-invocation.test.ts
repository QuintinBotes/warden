import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { CLI_BUILD_STEPS, CLI_RELEASE } from './cli-invocation';

function manifest(path: string): { version: string; packageManager: string } {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf-8'));
}

it('a scaffolded workflow builds the release it came from, with the pnpm that release uses', () => {
  expect(CLI_RELEASE).toBe(`v${manifest('../../cli/package.json').version}`);
  const { packageManager } = manifest('../../../package.json');
  for (const args of CLI_BUILD_STEPS) expect(args).toContain(packageManager);
});
