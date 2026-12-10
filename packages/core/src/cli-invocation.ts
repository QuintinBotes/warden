/**
 * How Warden gets its own CLI onto a CI runner, for the GitHub Action and for the workflow
 * `warden init` scaffolds.
 *
 * The rule: **the code that runs comes from a Warden release, and nothing in the pull request
 * can choose it.** Both used to run `npx --package=@warden/cli`, inside the checkout, with the
 * model key in the environment. That package is not published, so whoever publishes it first
 * chooses what runs; and npx consults the checkout's `node_modules` and `.npmrc` before the
 * registry, so a pull request could choose instead. Building a pinned release outside the
 * checkout leaves neither any say.
 */

/** The executable. */
export const CLI_BIN = 'warden';

/** The built CLI, from the root of a Warden checkout. */
export const CLI_ENTRY = 'packages/cli/dist/bin/warden.js';

/**
 * Where the source comes from, and the release a scaffolded workflow pins. v0.4.1 and older lack
 * flags the scaffold uses, so this names the next release.
 */
export const CLI_REPOSITORY = 'https://github.com/QuintinBotes/warden.git';
export const CLI_RELEASE = 'v0.4.2';

/** argv for `npx`, in order, that builds the CLI from the root of a Warden checkout. */
export const CLI_BUILD_STEPS = [
  ['--yes', 'pnpm@10.14.0', '--filter', '@warden/cli...', 'install', '--frozen-lockfile'],
  ['--yes', 'pnpm@10.14.0', '--filter', '@warden/cli...', 'build'],
];
