# Release

Private workspace for publication identity, configuration, versioning, policy, and Effect
operations. It is not published; `@elmeragroup/internal` remains the only npm package. Consumers
import the operations from `@elmeragroup/internal/release`. Requires Node >=24.13.0 <25.

Callers pass checkout root, package directory, and package name. The module does not derive the
repository from its own path. `resolveReleasePackage` resolves both directories, requires the package
directory to be the checkout root or a path inside it, and checks that `package.json` exists and that
its `name` matches.

## Operations

The engine exports three Effect operations. Importing this module does not publish, mutate the
filesystem, or read credentials. GitHub token and repository are validated when an operation that
needs them runs, not at import time. `resolveReleasePackage` may read `package.json` when called; the
engine module does not call it at top level.

```ts
checkReleasePr(pkg: ReleasePackage): Effect<void, ReleaseError>
releaseCheckedCommit(pkg: ReleasePackage, adapter: PackAndVerify, commit: string): Effect<void, ReleaseError>
retryRelease(pkg: ReleasePackage, recordTag: string): Effect<void, ReleaseError>
```

- `checkReleasePr` asserts a stable version bump against the remote-tracking base
  (`origin/<branch>` from `.changeset/config.json`) and the checked-out changelog and changesets.
- `releaseCheckedCommit` publishes the checked main-branch commit. Pack-and-verify is an argument,
  used only on this path. Git, GitHub, npm, and Changesets adapters are production defaults inside
  the engine.
- `retryRelease` finishes a prepared record from its recorded archive. It does not pack, and it
  does not read the Changesets configuration or the base branch. A record tag with no prepared
  release fails naming that tag; an incomplete prepared record fails telling you to rerun the
  original Merge job.

The engine reads `repository` and `token` from `GITHUB_REPOSITORY` and `GH_TOKEN` inside each
operation. Tests inject an environment through the internal `createReleaseOperations`
constructor, which is not part of the package entry.

### Connections

Each publication or retry sends its GitHub and npm registry requests through its own transport:
undici's `fetch` over an `Agent` the operation owns. The agent is destroyed when the operation ends,
so it holds no handle open afterwards. Two settings make every connection carry exactly one
request:

- HTTP/1.1 only (`allowH2: false`). GitHub and npm otherwise negotiate HTTP/2, which multiplexes
  every request over one long-lived session and ignores the keep-alive setting.
- No keep-alive (`pipelining: 0`). Each request is sent with `connection: close`, and its connection
  is closed after the response.

The adapter's `pack` and the engine's git, tar, Changesets, and npm calls block the event loop, and
a connection pool cannot notice a connection that GitHub or npm closed in the meantime. Because the
engine opens a new connection for every request in a pool it shares with nobody, a request after a
blocking phase always reaches the server, however long the phase lasted and whatever connections
the adapter or other code in the process left idle. Requests are never resent, so a POST is sent at
most once. `undici` is a pinned runtime dependency of `@elmeragroup/internal`, loaded only by its
`release` entry.

## Ports and errors

Ports are `Effect`-native at the seam: git, the stable gate, the npm registry, Changesets planning,
archive verification, and publication each return `Effect`. The GitHub record store and the npm CLI
run promise- and process-based code lifted into that channel with `liftPromise` and `lift`. Every
failure — wherever it is raised — surfaces as one `ReleaseError` (`Schema.TaggedError`,
`_tag: "ReleaseError"`) carrying its `message` and the original `cause`.
Integrity and source mismatches are fatal: they are never retried as transient and never accepted
as success. After `npm publish`, and again after the dist-tag update, registry confirmation keeps
reading `npm` for the injected `confirmationWindow`. It waits `confirmationInterval` before the
second read and doubles the wait after each read, up to 30 seconds. The live engine uses a
5-second interval and a 10-minute window, because npm processes a new version asynchronously and
has taken longer than four minutes to show it. The window counts scheduled waits, so it does not
depend on registry latency. When the window runs out, confirmation fails with the same retry
message as before. Tests inject a zero interval, which reads once without waiting, or run the live
timing on Effect's `TestClock`.

## Pack-and-verify adapter

```ts
type PackAndVerify = {
  pack: (intent: ReleaseIntent) => Uint8Array;
};
```

The consumer stamps packed identity, builds, packs, verifies, and returns the package archive bytes.
The engine verifies those bytes against the intent, uploads them to the record, and re-verifies the
same bytes on retry. The shared engine does not hardcode `pnpm packages:pack` or Internal archive
names.

`pack` must return bytes that remain valid until the engine copies them into the GitHub upload.
Returning a `Uint8Array` is the supported contract.

## Tool prerequisites

Needed when operations run, not at import:

- `git`
- `npm` (publish and dist-tag updates). The engine runs the first `npm` on `PATH` with the inherited
  environment, so the calling workflow owns npm authentication. Trusted publishing of the
  `dist-tag` promotion needs npm 11.21.0 or later. An adapter that strips credentials does so only
  around its own child processes, because the engine's npm calls read the OIDC request variables
  after `pack` returns.
- `@changesets/cli` in the **consuming checkout** (`pkg.checkoutRoot`), never from this package's
  location, for `checkReleasePr` and `releaseCheckedCommit` (not for `retryRelease`). Planning uses
  `status --output` with a relative plan file and does not pass `--since`. The base branch must
  already be the remote-tracking name in `.changeset/config.json` (`origin/main` for Internal).
  Planning needs only the checkout, so the engine runs this Changesets child without the release
  credentials: every variable in `RELEASE_CREDENTIAL_ENV` (`GH_TOKEN`, `GITHUB_TOKEN`,
  `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_URL`, `NODE_AUTH_TOKEN`, `NPM_TOKEN`)
  is removed from its environment. A pack adapter can strip the same list around its own children.
- GitHub repository and token (`GITHUB_REPOSITORY`, `GH_TOKEN`) for publication and retry. Not
  required for `checkReleasePr`. `GH_TOKEN` is not declared in `turbo.json`: release operations and
  the tests that clear it do not read the token inside Turbo tasks, and declaring it would hand the
  publication token to every build, lint, and test child. The Turbo lint rule allow-lists it for
  this package instead.

## Recovery and cleanup

Archive verification materializes the bytes in a scratch directory acquired with Effect `Scope` /
`acquireRelease`, removed when the operation finishes or fails. **Process kill is not covered** by
scoped cleanup; a killed process can leave temp directories and, for a consumer pack adapter that
rewrites the working tree, rewritten manifests.

Retry restores the recorded archive bytes and verifies those exact bytes. If preparation never
uploaded the archive, retry refuses and the original Merge job must be rerun.

New GitHub record bodies include `"owner": "elmera-release"`. Ownership is recognized before intent
validation. An owned record with an invalid payload, unsupported schema, or mismatched tag is
damaged: only `find(<tag>)` for that record fails, with the tag in the message, while the rest of
the catalog stays usable. Unmarked `schema: 1` intents remain readable without rewrite. Tags that
are not record tags are ignored during discovery. A foreign occupant of a record tag fails without
mutation.

Recover a damaged record by repairing or deleting that GitHub release and its tag (`gh release view
<tag>` identifies it). Until then its tag cannot be found, created, uploaded, or completed, and a
damaged canary does not contribute to version reservations. Delete only that record, and only after
confirming its archive is not the only copy of an already published release.

The canary decision for a checked commit is one policy function: it either names the canary
version to cut or names what supersedes the commit. A published stable whose commit is a descendant
of a canary supersedes it even when the stable version is below the canary's base. A planned canary
base older than a published or reserved canary version is skipped, keeping the earlier reservation.
Same-version identity mismatches stay fatal.
