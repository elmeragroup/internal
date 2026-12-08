import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { createGitHubClient } from "../../src/github.ts";
import type { GitHubClient } from "../../src/github.ts";
import { decodeJson } from "../../src/json.ts";
import type { ReleaseTransport, TransportRequest } from "../../src/release-transport.ts";
import { createReleaseStore } from "../../src/store.ts";
import type { ReleaseStore } from "../../src/store.ts";

/**
 * An in-memory GitHub repository that serves the release-record API the store calls: the paged
 * release listing, tag refs, draft creation, asset upload, deletion and download, and the publish
 * PATCH. Its state is the oracle the tests read back, so several stores, one per package, can share
 * one repository the way two release runs share one GitHub repository.
 */

const repository = "acme/repo";
const apiRoot = `https://api.github.com/repos/${repository}`;
const uploadRoot = `https://uploads.github.com/repos/${repository}`;

/** One asset of a fake release; `bytes` are what a download returns. */
export type FakeAsset = {
  id: number;
  name: string;
  state: string;
  size: number;
  bytes?: Uint8Array;
};

/** One fake GitHub release, shaped like the API's JSON. */
export type FakeRelease = {
  id: number;
  tag_name: string;
  name?: string | null;
  body: string;
  draft: boolean;
  prerelease?: boolean;
  assets: FakeAsset[];
};

/** Live repository state plus the requests it served. */
export type FakeGitHub = {
  /** Every release, in listing order; tests may edit it to model a concurrent change. */
  releases: FakeRelease[];
  /** Tag name to the commit its ref points at. */
  refs: Map<string, string>;
  /** `METHOD URL` of every request served, in order. */
  requests: string[];
  client: GitHubClient;
  /** A fresh store for `packageName`, listing this repository on first use. */
  store: (packageName: string) => ReleaseStore;
  /** The release under `tag`, or `undefined`. */
  release: (tag: string) => FakeRelease | undefined;
};

const RefRequest = Schema.Struct({ ref: Schema.String, sha: Schema.String });
const ReleaseRequest = Schema.Struct({
  tag_name: Schema.String,
  name: Schema.String,
  body: Schema.String,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
});
const PatchRequest = Schema.Struct({ draft: Schema.Boolean });

/** A release as GitHub sends it, which may leave out `draft`. */
type WireRelease = Omit<FakeRelease, "draft"> & { draft?: boolean };

function json(value: WireRelease | WireRelease[] | Schema.Json, status = 200): Response {
  return Response.json(value, { status });
}

function wire(release: FakeRelease, omitDraft: boolean): WireRelease {
  const { draft, ...rest } = release;
  const assets = release.assets.map(({ bytes: _bytes, ...asset }) => ({ ...asset }));
  return omitDraft ? { ...rest, assets } : { ...rest, draft, assets };
}

const isText = Schema.is(Schema.String);

function textBody(init: TransportRequest): string {
  if (!isText(init.body)) throw new Error("expected a JSON string body");
  return init.body;
}

/** Builds a fake repository seeded with `releases` and `refs`. */
export function fakeGitHub(
  seed: {
    releases?: FakeRelease[];
    refs?: Record<string, string>;
    /** Replaces the release GitHub answers a create with, modelling a concurrent edit. */
    answerCreate?: (created: FakeRelease) => FakeRelease;
    /**
     * Replaces the release GitHub answers a publish PATCH with. It receives the stored release after
     * the PATCH applied, which it may also edit to model GitHub's state.
     */
    answerPatch?: (patched: FakeRelease) => FakeRelease;
    /** Leaves `draft` out of every release in GitHub's answer to `request` (`METHOD URL`). */
    omitDraft?: (request: string) => boolean;
    /**
     * Wraps GitHub's answer to `request` (`METHOD URL`), modelling a failed request or an answer
     * the store cannot decode. `serve` applies the request to the repository and returns the usual
     * answer.
     */
    intercept?: (request: string, serve: () => Promise<Response>) => Promise<Response>;
  } = {}
): FakeGitHub {
  const releases: FakeRelease[] = [...(seed.releases ?? [])];
  const refs = new Map(Object.entries(seed.refs ?? {}));
  const requests: string[] = [];
  let nextId = 1000;

  function byId(id: number): FakeRelease {
    const found = releases.find((release) => release.id === id);
    if (found === undefined) throw new Error(`no fake release ${String(id)}`);
    return found;
  }

  async function answer(url: string, init: TransportRequest, request: string): Promise<Response> {
    const method = init.method;
    const omitDraft = seed.omitDraft?.(request) === true;
    if (method === "GET" && url.startsWith(`${apiRoot}/releases?`)) {
      const page = Number(new URL(url).searchParams.get("page"));
      return json(releases.slice((page - 1) * 100, page * 100).map((release) => wire(release, omitDraft)));
    }
    if (method === "GET" && url.startsWith(`${apiRoot}/git/ref/tags/`)) {
      const sha = refs.get(decodeURIComponent(url.slice(`${apiRoot}/git/ref/tags/`.length)));
      return sha === undefined
        ? new Response("", { status: 404 })
        : json({ object: { type: "commit", sha } });
    }
    if (method === "POST" && url === `${apiRoot}/git/refs`) {
      const { ref, sha } = decodeJson(textBody(init), RefRequest, "ref request");
      const tag = ref.slice("refs/tags/".length);
      if (refs.has(tag)) return new Response("", { status: 422 });
      refs.set(tag, sha);
      return json({ object: { type: "commit", sha } }, 201);
    }
    if (method === "POST" && url === `${apiRoot}/releases`) {
      const requested = decodeJson(textBody(init), ReleaseRequest, "release request");
      nextId += 1;
      const requestedRelease: FakeRelease = { id: nextId, ...requested, assets: [] };
      const created =
        seed.answerCreate === undefined ? requestedRelease : seed.answerCreate(requestedRelease);
      releases.push(created);
      return json(wire(created, omitDraft), 201);
    }
    const assetMatch = /^\/releases\/assets\/(\d+)$/.exec(url.slice(apiRoot.length));
    if (assetMatch !== null) {
      const id = Number(assetMatch[1]);
      const owner = releases.find((release) => release.assets.some((asset) => asset.id === id));
      const asset = owner?.assets.find((candidate) => candidate.id === id);
      if (owner === undefined || asset === undefined) return new Response("", { status: 404 });
      if (method === "DELETE") {
        owner.assets = owner.assets.filter((candidate) => candidate.id !== id);
        return new Response(null, { status: 204 });
      }
      return new Response(asset.bytes ?? new Uint8Array());
    }
    const releaseMatch = /^\/releases\/(\d+)$/.exec(url.slice(apiRoot.length));
    if (releaseMatch !== null && url.startsWith(apiRoot)) {
      const release = byId(Number(releaseMatch[1]));
      if (method === "PATCH") {
        release.draft = decodeJson(textBody(init), PatchRequest, "patch request").draft;
        return json(wire(seed.answerPatch === undefined ? release : seed.answerPatch(release), omitDraft));
      }
      return json(wire(release, omitDraft));
    }
    const uploadMatch = /^\/releases\/(\d+)\/assets\?name=(.+)$/.exec(url.slice(uploadRoot.length));
    if (method === "POST" && url.startsWith(uploadRoot) && uploadMatch !== null) {
      const release = byId(Number(uploadMatch[1]));
      if (!(init.body instanceof Blob)) throw new Error("expected the archive as a Blob body");
      const bytes = new Uint8Array(await init.body.arrayBuffer());
      nextId += 1;
      const asset: FakeAsset = {
        id: nextId,
        name: uploadMatch[2] ?? "",
        state: "uploaded",
        size: bytes.length,
        bytes,
      };
      release.assets.push(asset);
      return json({ id: asset.id, name: asset.name, state: asset.state, size: asset.size }, 201);
    }
    throw new Error(`unexpected GitHub request: ${method} ${url}`);
  }

  function serve(url: string, init: TransportRequest): Promise<Response> {
    const request = `${init.method} ${url}`;
    requests.push(request);
    const usual = () => answer(url, init, request);
    return seed.intercept === undefined ? usual() : seed.intercept(request, usual);
  }

  const fetch: ReleaseTransport = (url, init) => serve(url, init);
  const client = createGitHubClient({ repository, token: Redacted.make("test-token"), fetch });
  return {
    releases,
    refs,
    requests,
    client,
    store: (packageName) => createReleaseStore(client, packageName),
    release: (tag) => releases.find((release) => release.tag_name === tag),
  };
}

/** An uploaded `release.tgz` asset carrying `bytes`. */
export function uploadedArchive(id: number, bytes: Uint8Array): FakeAsset {
  return { id, name: "release.tgz", state: "uploaded", size: bytes.length, bytes };
}

/** An empty `release.tgz` placeholder left by an interrupted upload. */
export function starterArchive(id: number): FakeAsset {
  return { id, name: "release.tgz", state: "starter", size: 0 };
}
