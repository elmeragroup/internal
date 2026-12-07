# Package release

Publication of an npm package from a main-branch commit, with durable identity so a failed run can finish the same artifact. Each package of a repository is released and recorded on its own.

## Language

**Channel**:
The release line a commit is on: canary or stable.
_Avoid_: pending, latest, beta, dist-tag

**Dist-tag**:
An npm tag that points at a published version. Installable tags are `canary` and `latest`. `pending` is staging only and is not an install line.
_Avoid_: channel

**Intent**:
The identity of a release: its channel, version, and source commit.

**Record**:
An owned release's durable saved intent and, once prepared, its recorded archive. An incomplete record still preserves the intent and reservation. Ownership is distinct from intent validity; an invalid owned record is an error, not a foreign release.
_Avoid_: GitHub release, npm version

**Record tag**:
The lookup key for a record, named after its package: `<package>@v<version>` for stable records and `<package>@canary-<full source commit>` for canary records. Records made before per-package tags keep their legacy tags, `v<version>` and `canary-<commit>`; they stay readable, are never rewritten, and belong to the package their GitHub release title (`<package> <version>`) names. A legacy record whose title names no package, or a version other than its body's, fails closed until its title is fixed. A record tag holds one GitHub release; a tag holding several fails closed, for any package whose record it could hold, until all but one are moved off it.

**Record namespace**:
The tags the store reads as record tags: `v<version>`, `canary-<commit>`, `<package>@v<version>` and `<package>@canary-<commit>`. Moving a GitHub release to any other tag, such as `retired/v1.2.0`, takes it out of every lookup without deleting it; that is how a release blocking a record is set aside.

**Reservation**:
A record that occupies a canary version so a later commit cannot reuse that number, even when npm does not have it yet. Reservations belong to one package: another package's records never take its numbers.

**Tested versions**:
The stable versions of named workspace packages that the caller's checks tested together at a stable record's source commit, stored verbatim on that record. The engine validates and stores them but never interprets them. Canary records carry none; canary siblings pair by their shared source commit.

**Checked commit**:
The exact main-branch commit that already passed the repository's merge checks. Publication must use this commit, not a later tip.

**Source commit**:
The commit stamped into the packed package. It must match the intent.

**Planned base**:
The next stable version Changesets would cut. Canary versions are numbered from this prefix. Planning reads Changesets against a remote-tracking base branch (`origin/<branch>`), not a local branch name, so a detached checkout still plans the same commit.

**Archive**:
The package tarball that npm will receive.
_Avoid_: bundle, the on-disk artifacts directory

**Recorded archive**:
The package archive stored on a release record. The engine re-verifies its packed manifest and integrity against the intent before every publication or retry; no separate report or receipt travels with it.

**Verified release**:
An intent plus the archive's integrity.

**Retry**:
Finish a prepared record from its recorded archive. It does not pack again. The checkout tip may have moved. An incomplete record (no uploaded archive) is not a retry; that commit's original prepare must be rerun.

**Superseded**:
A canary that must not be promoted. A later published canary on a descendant commit supersedes it. A published stable whose commit is a descendant of the recorded canary also supersedes it, even when that stable version is below the canary's planned base.

**Canary decision**:
The outcome of the canary rule for a checked commit: either the canary version to cut, or a skip naming what supersedes the commit (a published canary, a published stable, or a canary already on a newer planned base). Reservations count as taken versions when choosing the number.
_Avoid_: eligibility, allocation, plan

**Release PR**:
The single Version Packages pull request whose merge commit is the stable release. It may bump some of a repository's packages and leave others alone; on its merge commit a bumped package cuts a stable and an unchanged sibling cuts a canary.

**Publication lock**:
Publication is serial and does not cancel a run already in the queue. Arrival order is not commit order, so commit-order checks still apply.

**Package**:
The published npm package one release call publishes. A repository with several public packages releases them with one call each, in sequence, and each package has its own records, reservations, archives and retries.
_Avoid_: workspace, repository

**Packed identity**:
The packed archive carries the package name, version, source commit, and channel. Writing those fields only in the source tree is not enough. Source commit and channel live in the packed `elmeraRelease` field.
