import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDiff } from './analyze-change-surface';

describe('readDiff', () => {
  let dir: string;
  const git = (...args: string[]) =>
    // Hermetic: neither the developer's signing key nor their global hooks belong in a unit test.
    execFileSync(
      'git',
      ['user.name=t', 'user.email=t@t', 'commit.gpgsign=false', 'core.hooksPath=/dev/null']
        .flatMap((setting) => ['-c', setting])
        .concat(args),
      { cwd: dir },
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'warden-read-diff-'));
    git('init', '-q');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-qm', 'one');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('gives each changed file its own patch', () => {
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    writeFileSync(join(dir, 'b.txt'), 'new\n');
    git('add', '.');
    git('commit', '-qm', 'two');

    const diff = readDiff('HEAD~1', 'HEAD', dir);
    expect(diff.map((f) => [f.path, f.status])).toEqual([
      ['a.txt', 'modified'],
      ['b.txt', 'added'],
    ]);
    expect(diff[0]!.patch).toContain('+two');
    expect(diff[0]!.patch).not.toContain('+new');
    expect(diff[1]!.patch).toContain('+new');
  });

  it('says which commits it could not compare', () => {
    expect(() => readDiff('nope', 'HEAD', dir)).toThrow(/nope\.\.\.HEAD/);
  });
});
