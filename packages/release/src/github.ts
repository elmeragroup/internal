import * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { decodeJson } from "./json.ts";
import { acquireReleaseTransport } from "./release-transport.ts";
import type { ReleaseTransport, TransportRequest } from "./release-transport.ts";

/** GitHub release identity; distinct from a release asset identity even though both are numbers. */
export type ReleaseId = Brand.Branded<number, "ReleaseId">;

/** Brands a decoded GitHub release id; the two id spaces are nominal, so they must not mix. */
export const releaseId = Brand.nominal<ReleaseId>();

/** GitHub release asset identity; distinct from a release identity even though both are numbers. */
export type ReleaseAssetId = Brand.Branded<number, "ReleaseAssetId">;

/** Brands a decoded GitHub release asset id; the two id spaces are nominal, so they must not mix. */
export const releaseAssetId = Brand.nominal<ReleaseAssetId>();

/** One asset attached to a GitHub release, as the API returns it. */
export const GitHubReleaseAsset = Schema.Struct({
  name: Schema.String,
  id: Schema.Number,
  state: Schema.String,
  size: Schema.Number,
});
/** Decoded shape of {@link GitHubReleaseAsset}. */
export type GitHubReleaseAsset = typeof GitHubReleaseAsset.Type;

/**
 * One GitHub release, as the API returns it; `body` carries the serialized intent, and `name` (the
 * release title, `<package> <version>`) attributes a legacy record to its package.
 */
export const GitHubRelease = Schema.Struct({
  id: Schema.Number,
  tag_name: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  draft: Schema.optionalKey(Schema.Boolean),
  assets: Schema.Array(GitHubReleaseAsset),
});
/** Decoded shape of {@link GitHubRelease}. */
export type GitHubRelease = typeof GitHubRelease.Type;

/** A git ref lookup; release tags must resolve to a `commit` object. */
export const GitHubTagRef = Schema.Struct({
  object: Schema.Struct({
    type: Schema.String,
    sha: Schema.String,
  }),
});
/** Decoded shape of {@link GitHubTagRef}. */
export type GitHubTagRef = typeof GitHubTagRef.Type;

/** The pull-request fields the stable gate reads to prove a release PR was merged. */
export const GitHubPullRequest = Schema.Struct({
  merged_at: Schema.NullOr(Schema.String),
  merge_commit_sha: Schema.NullOr(Schema.String),
  head: Schema.Struct({
    ref: Schema.String,
    repo: Schema.Struct({
      full_name: Schema.String,
    }),
  }),
  base: Schema.Struct({
    ref: Schema.String,
  }),
});
/** Decoded shape of {@link GitHubPullRequest}. */
export type GitHubPullRequest = typeof GitHubPullRequest.Type;

/** Request options for one GitHub call; `allow404` is added by the requester overload. */
type GitHubRequest = {
  method?: string;
  body?: string | Blob;
  accept?: string;
};

type GitHubRequester = {
  (url: string, options: GitHubRequest & { allow404: true }): Promise<Response | undefined>;
  (url: string, options?: GitHubRequest): Promise<Response>;
};

/** Authenticated GitHub transport: one request shape, plus typed JSON reads of its bodies. */
export type GitHubClient = {
  repository: string;
  root: string;
  uploadRoot: string;
  request: GitHubRequester;
  json: <A>(response: Response, schema: Schema.Codec<A>, label: string) => Promise<A>;
  jsonFrom: <A>(url: string, schema: Schema.Codec<A>, label: string) => Promise<A>;
};

/** Repository and credentials shared by every production port; `fetch` is the injectable transport. */
export type ReleaseEnvironment = {
  repository: string;
  token: Redacted.Redacted<string>;
  fetch: ReleaseTransport;
};

/**
 * Reads credentials no earlier than the operation that needs them, and acquires the operation's
 * own transport, which is released with the scope.
 */
export function releaseEnvironment(): Effect.Effect<ReleaseEnvironment, never, Scope.Scope> {
  return Effect.map(acquireReleaseTransport(), (fetch) => ({
    repository: process.env.GITHUB_REPOSITORY ?? "",
    token: Redacted.make(process.env.GH_TOKEN ?? ""),
    fetch,
  }));
}

/**
 * Builds the authenticated GitHub transport. Throws when the repository does not look like
 * `owner/name` or the token is empty; non-2xx responses fail with the method, status, and URL.
 */
export function createGitHubClient(environment: ReleaseEnvironment): GitHubClient {
  const { repository, fetch: fetcher } = environment;
  // The token is unwrapped here and only reaches the Authorization header of this client.
  const token = Redacted.value(environment.token);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || token === "")
    throw new Error("GitHub repository and token are required");

  function request(url: string, options: GitHubRequest & { allow404: true }): Promise<Response | undefined>;
  function request(url: string, options?: GitHubRequest): Promise<Response>;
  async function request(
    url: string,
    options: GitHubRequest & { allow404?: boolean } = {}
  ): Promise<Response | undefined> {
    const method = options.method ?? "GET";
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: options.accept ?? "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const signal = AbortSignal.timeout(120_000);
    const init: TransportRequest =
      options.body === undefined
        ? { method, headers, signal }
        : {
            method,
            headers: {
              ...headers,
              "Content-Type": options.body instanceof Blob ? "application/gzip" : "application/json",
            },
            body: options.body,
            signal,
          };
    const response = await fetcher(url, init);
    if (options.allow404 === true && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GitHub ${method} failed: ${String(response.status)} ${url}`);
    return response;
  }

  return {
    repository,
    root: `https://api.github.com/repos/${repository}`,
    uploadRoot: `https://uploads.github.com/repos/${repository}`,
    request,
    json: async (response, schema, label) => decodeJson(await response.text(), schema, label),
    jsonFrom: async (url, schema, label) => decodeJson(await (await request(url)).text(), schema, label),
  };
}
