/**
 * Credentials Warden itself is handed, and the code it must not hand them to.
 *
 * A test run executes the pull request's own code: its specs, its Playwright config, its
 * dependencies. None of it needs the key Warden calls a model with or the token it posts the
 * gate with, and anything in its environment is one `console.log` away from a public log.
 */

/** What `warden agent` calls a model with. */
export const MODEL_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
] as const;

/** What `warden report` posts the gate with. */
export const VCS_TOKENS = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'CI_JOB_TOKEN',
  'BITBUCKET_TOKEN',
  'AZURE_DEVOPS_TOKEN',
  'SYSTEM_ACCESSTOKEN',
] as const;

/** Lets a GitHub job mint credentials or write to its own cache and artifacts. */
const RUNNER_TOKENS = [
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
] as const;

const SECRETS = new Set<string>([...MODEL_KEYS, ...VCS_TOKENS, ...RUNNER_TOKENS]);

/**
 * A copy of `env` without Warden's credentials. `keep` names the ones this particular process
 * needs. `WARDEN_PASS_ENV=NAME,NAME` keeps more, for a suite that tests an app calling a model:
 * it is read from the environment only, so whoever runs Warden can allow it and the repository
 * under test cannot.
 */
export function withoutSecrets(
  env: NodeJS.ProcessEnv,
  keep: readonly string[] = [],
): NodeJS.ProcessEnv {
  const kept = new Set([...keep, ...(env.WARDEN_PASS_ENV ?? '').split(',').map((s) => s.trim())]);
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => {
      // `INPUT_*` is how a GitHub Action receives its inputs, the API key among them.
      const secret = SECRETS.has(name.toUpperCase()) || name.toUpperCase().startsWith('INPUT_');
      return !secret || kept.has(name);
    }),
  );
}
