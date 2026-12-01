/**
 * Environment variables that let a process act as the publish job: the GitHub tokens the engine
 * uses, the OIDC request pair npm exchanges for a trusted-publishing token, and the npm tokens. A
 * child process that runs dependency code and does not publish runs without them.
 */
export const RELEASE_CREDENTIAL_ENV = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "NODE_AUTH_TOKEN",
  "NPM_TOKEN",
] as const;

/**
 * Copies an environment without the release credentials.
 *
 * @param env - The environment to copy. It is not modified.
 * @returns A new environment with every other variable kept.
 */
export function withoutReleaseCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of RELEASE_CREDENTIAL_ENV) Reflect.deleteProperty(copy, name);
  return copy;
}
