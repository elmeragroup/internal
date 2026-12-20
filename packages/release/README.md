# Release

Private workspace for publication identity, configuration, versioning, policy, and Effect
operations. Each call releases one package; a repository with several public packages releases
them with one call each. It is not published; `@elmeragroup/internal` remains the only npm package. Consumers
import the operations from `@elmeragroup/internal/release`. Requires Node >=26.15.1 <27.

Callers pass checkout root, package directory, and package name. The module does not derive the
repository from its own path. `resolveReleasePackage` resolves both directories, requires the package
directory to be the checkout root or a path inside it, and checks that `package.json` exists and that
its `name` matches.

## Operations

The engine exports three Effect operations and the record tag grammar. Importing this module does not publish, mutate the
filesystem, or read credentials. GitHub token and repository are validated when an operation that
needs them runs, not at import time. `resolveReleasePackage` may read `package.json` when called; the
engine module does not call it at top level.

```ts
checkReleasePr(packages: ReleasePackage | readonly ReleasePackage[]): Effect<void, ReleaseError>
releaseCheckedCommit(
  pkg: ReleasePackage,
  adapter: PackAndVerify,
  commit: string,
  options?: { tested?: TestedVersions }
): Effect<ReleaseOutcome, ReleaseError>
retryRelease(pkg: ReleasePackage, recordTag: string): Effect<ReleaseOutcome, ReleaseError>
parseRecordTag(tag: string): ParsedRecordTag | undefined
formatRecordTag(key: RecordKey): string
```

- `checkReleasePr` checks a stable release PR against the remote-tracking base (`origin/<branch>`
  from `.changeset/config.json`) and the checked-out changelogs and changesets. One package must be
  bumped, as before. Several packages must share one checkout root and be distinct: none may
  decrease, at least one must be bumped, every changeset must be consumed, and each bumped
  package's `CHANGELOG.md` must name its version. A package the PR leaves alone passes. A package
  whose manifest is absent on the base branch fails, as a single package does.
- `releaseCheckedCommit` publishes one package from the checked main-branch commit. Pack-and-verify
  is an argument, used only on this path. Git, GitHub, npm, and Changesets adapters are production
  defaults inside the engine. A repository with several public packages calls it once per package,
  in sequence under its publication lock; every call checks for a clean checkout, so the adapter
  must leave tracked files clean for the next call.
- `tested` names the stable manifest versions of workspace packages that the caller's checks tested
  together at this commit, such as `{ "@elmeragroup/fuse": "1.2.0", "@elmeragroup/fuse-effect":
  "0.3.0" }`. It is validated before anything else runs: non-empty, keys are lowercase npm package
  names, values are stable versions. Only a stable record stores it, with sorted keys; a canary logs
  that it is not written, since canary siblings pair by their shared source commit. A map that
  names the releasing package at another version fails before the record is reserved. A resumed
  record keeps the map it was created with; a different map is logged, never written, and a legacy
  record never gains one. The engine does not interpret the map.
- `retryRelease` finishes a prepared record from its recorded archive. It does not pack, and it
  does not read the Changesets configuration or the base branch. It accepts the package's own tag
  or a legacy tag; any other string fails before a request, as does another package's scoped tag.
  A record tag with no prepared release fails naming that tag; an incomplete prepared record fails
  telling you to rerun the original Merge job, and a published record without its archive fails
  asking you to attach its original `release.tgz`.
- `parseRecordTag` splits a record tag into its generation, package, channel, and version or
  commit, and returns `undefined` for any other string.
- `formatRecordTag` writes the scoped tag the store creates for a package and a stable version or
  canary commit, as plain strings. It throws when the package name, version or commit is malformed,
  or when the tag is not a valid git ref. `parseRecordTag` reads every tag it returns back into its
  key. The parser still accepts some scoped tags the formatter refuses, such as
  `@a.lock/x@canary-<sha>`, because reading a tag does not need it to be a valid git ref.

### Outcomes

`releaseCheckedCommit` and `retryRelease` succeed with what the call did
([ADR 0010](../../docs/adr/0010-release-calls-report-their-outcome.md)):

```ts
type ReleaseOutcome =
  | { _tag: "Published"; packageName: string; tag: string; intent: ReleaseIntent }
  // Planning skipped the checked commit before reserving a record.
  | {
      _tag: "Skipped";
      packageName: string;
      reason: "canary-superseded" | "stable-superseded" | "regressed-base";
      commit: CommitSha;
      record: undefined;
    }
  // Publication found a newer release covering the recorded canary; its intent names the commit.
  | {
      _tag: "Skipped";
      packageName: string;
      reason: "canary-superseded" | "stable-superseded";
      record: { tag: string; intent: CanaryIntent };
    }
  // An earlier call finished the record, and npm already holds its archive.
  | {
      _tag: "Skipped";
      packageName: string;
      reason: "already-released";
      record: { tag: string; intent: ReleaseIntent };
    };
```

Switch on `_tag`, then on `reason`; `record` tells a planning skip from a recorded one.

`tag` is the record tag as the record lives: scoped for a new record, `v<version>` or
`canary-<commit>` for a legacy record that a retry or a resume finishes. A call ends without
publishing in these cases:

| Where                                                      | Reason                                                     | `record`           |
| ---------------------------------------------------------- | ---------------------------------------------------------- | ------------------ |
| Canary planning                                            | `canary-superseded`, `stable-superseded`, `regressed-base` | `undefined`        |
| Publishing a recorded canary that npm never received       | `canary-superseded`, `stable-superseded`                   | the release record |
| A record an earlier call finished, whose archive npm holds | `already-released`                                         | the release record |

Planning reports `regressed-base` when the planned base is older than a canary version that is
published or only reserved by another record. `stable-superseded` also covers a published stable at
or above the canary's base, with or without commit metadata.

A record is finished once GitHub reports its release with `draft: false`. When a GitHub answer
leaves out `draft`, the store reads the release by id. When that answer leaves it out too, the call
fails with a `ReleaseError` naming the tag. A record holding its archive can then be retried; one
without it asks you to check its status on GitHub first. The completion `PATCH` must answer with
the same release under the same tag, still holding the verified archive. An answer without
`draft: false` makes the store read the release again. A release retagged during publication fails the call, naming both
tags, and so does a published release without its verified archive. On a re-run or a retry the engine
still verifies the recorded archive and checks it against npm, then returns `already-released`
without sending the completion `PATCH` again. npm counts as already holding the archive when the
first registry read shows it, or when `npm publish` fails and a later read shows the same bytes. A
draft record whose version npm already holds, left by a run that failed after uploading, finishes
as `Published`, because no earlier call reported it. Every other failure stays a `ReleaseError`.

A caller that announces each `Published` outcome may miss an announcement but does not repeat one
on public npm. When the engine cannot tell which call did the work, it reports `Skipped`: a
completion whose GitHub reply was lost fails the call and the next call returns `already-released`,
and an upload of a finished record whose npm reply was lost returns `already-released`. A GitHub
answer without `draft` makes the store read the release by id, so it never leads to a second
`Published`. The engine uploads a finished record again when npm does not show its version, and
only a registry that accepts a second upload of the same version then reports `Published` a second
time. Public npm refuses that upload, even for an unpublished version
([npm unpublish policy](https://docs.npmjs.com/policies/unpublish/)). If the first upload is not
visible yet, the engine finds the same bytes and returns `already-released`; if the version was
unpublished, the call fails.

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
  credentials: `GH_TOKEN`, `GITHUB_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`,
  `ACTIONS_ID_TOKEN_REQUEST_URL`, `NODE_AUTH_TOKEN` and `NPM_TOKEN` are removed from its environment.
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

Retry requires the original archive and verifies its bytes against the record and npm.
If a draft lacks its archive, rerun the original Merge job. Before attaching the rebuilt archive,
the engine checks npm. A different integrity or commit for that version stops the upload.

If a published record lacks its archive, restore the original `release.tgz` from a backup or npm
(`npm pack <package>@<version>`) and retry. The engine refuses to pack a record it already knows
is published. If GitHub reports publication during packing, the final status check stops attachment.
If GitHub does not report whether a record without its archive is a draft, check the release on
GitHub, then follow the step for its status.

A stable must outrank the current `latest` to take the tag. A newer stable in the same registry
response also blocks promotion, even if the tag is stale. This guard cannot detect a newer
release missing from both the tag and the version list.

The canary decision for a checked commit is one policy function: it either names the canary
version to cut or names what supersedes the commit. A published stable whose commit is a descendant
of a canary supersedes it even when the stable version is below the canary's base. A planned canary
base older than a published or reserved canary version is skipped, keeping the earlier reservation.
Same-version identity mismatches stay fatal.

### Record tags and bodies

Records are named and owned per package ([ADR 0009](../../docs/adr/0009-records-are-named-and-owned-per-package.md)).
New records use the tags `<package>@v<version>` and `<package>@canary-<full commit SHA>`, such as
`@elmeragroup/internal@v0.3.0`, and a schema-2 body:

```json
{
  "schema": 2,
  "owner": "elmera-release",
  "package": "@elmeragroup/fuse",
  "channel": "stable",
  "version": "1.2.0",
  "commit": "<full commit SHA>",
  "tested": { "@elmeragroup/fuse": "1.2.0", "@elmeragroup/fuse-effect": "0.3.0" }
}
```

The GitHub release title stays `<package> <version>`. A new tag must form a valid git ref, so a
package name whose tag would break `git check-ref-format`, such as a scope ending in `.lock`, fails
when its first record is created. A scoped tag requires an owner-marked schema-2 body that names
the tag's package, channel, and version or commit; only the owner marker claims a scoped tag.

Records made before per-package tags keep their legacy tags, `v<version>` and `canary-<commit>`,
and their schema-1 bodies. They stay readable and are never rewritten; the engine never creates,
moves, or probes a legacy tag again. A legacy record belongs to the package its title names,
parsed strictly as `<package> <version>`, where the version fits the tag and the body. A legacy
record whose title names no package is unattributed. Planning and reservations fail on it, naming
the tag; fix its title to `<package> <version>`. When it holds an uploaded `release.tgz`, read the
package name from the archive's `package/package.json`. The title's version must equal the version the body declares, under whatever
schema, and that is checked before the body's other fields. A retry accepts an unattributed record
only once its archive is uploaded, because the archive's packed package name decides.

### Ownership, damage, and lookups

New GitHub record bodies include `"owner": "elmera-release"`. Ownership is recognized before intent
validation, and the owner marker is read on its own, so a marked body whose schema is unsupported
or not a finite number stays owned and damaged. A stable record's tested versions follow one rule
on read and before write: they name stable versions, appear only on stable records, and, when they
name the record's own package, name the record's version. An owned record with an invalid payload, unsupported schema, mismatched tag or package,
or a schema that does not fit its tag generation is damaged: lookups of that record fail, with the
tag in the message, while the rest of the catalog stays usable. Another package's damaged record
never affects this package. Unmarked `schema: 1` intents remain readable without rewrite under
legacy tags. Tags that are not record tags are ignored during discovery. A foreign occupant of a
record tag fails without mutation.

Planning looks up a package's record for a stable version or canary commit under both its scoped
and its legacy tag. Two records for one release fail closed, naming both tags, the state of each,
and how to unblock the lookup (below). A foreign release or another package's record on the legacy tag does not block
the scoped tag. A retry looks up its exact tag and fails the same way when the release also has a
record of this package under the other tag. Both lookups read the two tags alike: when one holds
this package's record and the other holds a damaged record, a record whose title names no package,
or a foreign release on the scoped tag, both fail as two records for one release. Canary
reservations count only this package's records, scoped and legacy.

GitHub allows several releases on one tag. A record tag that holds more than one fails every
lookup that reads it, naming the tag and each release's state. Reservations, and planning on the
legacy tag, skip it as they skip a single release when none of its releases could be this
package's, because each is foreign or another package's record. So a duplicate on a sibling's tag
never fails this package.

Every fail-closed message names the GitHub release to fix (`gh release view <tag>` identifies it)
and states whether it is a draft or published and whether it holds an uploaded `release.tgz` or
other uploaded assets, read from the release itself whatever its owner marker, body, or title. A
message suggests deleting a release only when it is an owned draft, attributed to a package, with no
uploaded assets at all. A published release is history and an uploaded archive may be the only
copy, so neither is ever deleted; a release whose title names no package may be another package's
record, such as a sibling's canary reservation, so it is never deleted either.

- A release on the requested tag that cannot be used is repaired: download a copy of its uploaded
  assets, then fix its body or title. For a legacy record whose title names no package, retitle the
  release `<package> <version>` with the package it belongs to, reading the package name from the
  archive's `package/package.json` when it holds one, or move it to a tag outside the record
  namespace.
- A release on the other record tag of the same release blocks the lookup, and repairing its body
  or title would leave it there, still blocking. When it is published or holds any uploaded asset:
  download a copy of every archive involved, decide which record to keep by comparing each
  archive's sha512 integrity with npm's (`npm view <package>@<version> dist.integrity`), then move
  the release you do not keep to a tag outside the record namespace, such as `retired/v1.2.0`: any
  tag other than `v<version>`, `canary-<commit>`, `<package>@v<version>` or
  `<package>@canary-<commit>`. The store ignores non-record tags, so that unblocks the retry. A
  foreign draft with no uploaded assets is moved the same way; an owned draft with none may be
  deleted.
- When either of the two releases is a legacy record whose title names no package, it may be
  another package's record, so neither is offered for deletion. Retitle it `<package> <version>`,
  reading the package name from its archive's `package/package.json` when it holds one, or move it
  to a tag outside the record namespace.
- When one record tag holds several releases, none is offered for deletion: decide which is the
  record, keep it on the tag, and move every other release to a tag outside the record namespace.

Until a damaged record is repaired or moved its tag cannot be found, created, uploaded, or
completed, and this package's canary planning fails while one of its canary records is damaged,
rather than risk reusing a number the record may hold.

Engines before this change do not recognize scoped tags. A re-run of a job prepared by an older
engine ignores scoped drafts and may reserve a number a scoped draft already holds; publication
then fails the npm identity check. Finish or abandon queued preparations from older engines before
adopting this one.
