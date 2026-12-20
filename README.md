# Elmera internal

Shared engineering tools for the Elmera Group.

## Usage

Requires Node >=26.15.1 <27.

```sh
pnpm add -D @elmeragroup/internal@canary
```

```ts
import { generateApiArtifacts } from "@elmeragroup/internal";

const { components } = await generateApiArtifacts({
  projectRoot: process.cwd(),
  tsconfigPath: "tsconfig.json",
  components: [
    {
      slug: "button",
      entryFile: "src/button.ts",
      exportNames: ["Button"],
      outputFile: "docs/button/api.json",
    },
  ],
});
```

Generate artifacts during the build, then import the JSON from your docs pages. Use `mode: "check"` to detect stale artifacts without writing files. See [api-artifacts](packages/api-artifacts/README.md) for options and output details.

## Packages

- [internal](packages/internal): shared consumer entry point and Elmera defaults.
- [api-artifacts](packages/api-artifacts): component API generation and drift checking.
- [api-extractor](packages/api-extractor): TypeScript API extraction and diagnostics.
- [release](packages/release): private publication identity, configuration, versioning, policy, and Effect operations.
- `packages/oxlint-plugin`: private Elmera lint rules.
- `packages/oxlint-anti-slop`: private code-quality rules.
- [oxlint-test-rules](packages/oxlint-test-rules): private test-shape rules.
- `tooling/typescript`: private workspace TypeScript configuration.

Only `@elmeragroup/internal` is published, with one Changesets version. The extractor,
artifact generator, lint implementations, and release domain remain private workspace packages with their own tests.
Packaging and publishing support stable `x.y.z` and canary `x.y.z-canary.N` versions.

The package has explicit ESM entries:

| Import                                      | Purpose                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| `@elmeragroup/internal`                     | Artifact generation with Elmera defaults, errors, and types               |
| `@elmeragroup/internal/api-artifacts`       | The same generator, errors, and types as the root                         |
| `@elmeragroup/internal/api-artifacts/model` | Artifact types with an empty runtime module                               |
| `@elmeragroup/internal/api-extractor`       | Low-level Effect extraction, models, schemas, and errors                  |
| `@elmeragroup/internal/oxlint`              | Elmera Oxlint plugin default export                                       |
| `@elmeragroup/internal/oxlint/anti-slop`    | Anti-slop Oxlint plugin default export                                    |
| `@elmeragroup/internal/oxlint/tests`        | Test-shape Oxlint plugin default export                                   |
| `@elmeragroup/internal/release`             | Checked-commit publication, recorded-archive retry, and release-PR checks |

tsrs, Effect, and `@oxlint/plugins` are pinned runtime dependencies. Installing the package
includes the compiler: [tsrs](https://github.com/oxc-project/tsrs), a Rust port of the TypeScript 7
compiler with TypeScript 7.1 semantics. It is supported on macOS arm64/x64 and Linux x64/arm64
(glibc and musl); where no native binary is installed, artifact generation fails with a
`BackendError`. tsrs also ships Windows x64 and arm64 binaries, but Windows is not supported: extraction path
identity is not Windows-aware yet.
Importing lint entries does not load the compiler or Effect. Consumer bundlers
can remove unused exports. Future browser-safe helpers belong in separate entries; the root remains
the convenient artifact generator.

The release workflow authenticates both the npm publication and the `dist-tag` promotion through
trusted publishing, and the engine spawns npm with the workflow's environment
([ADR 0008](docs/adr/0008-npm-trusted-publishing-for-publish-and-promotion.md)).

## Development

Use `.node-version` and the pnpm version in `package.json`.

```sh
pnpm install
pnpm ci:checks
pnpm packages:pack
pnpm test:packed-consumer
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

`packages:pack` builds the package archive without publishing. `canary:pack` is a compatibility alias
for the same command. The consumer test installs the packed package in a temporary project and
checks extraction, defaults, drift detection, all public declarations, the three lint plugins, consumer tree-shaking, and packed UI-shaped release consumption without workspace links.
It runs every check against a private snapshot of the archive, so repacking after verification
requires re-running `pnpm test:packed-consumer` before preparing a release record.

The workspace compiles with the same tsrs pin: type-checks, builds, declaration emit, and the
extractor's evidence scripts. Type-aware linting uses it too. The lint scripts point Oxlint at the
linter built into tsrs with `OXLINT_TSGOLINT_PATH=node_modules/.bin/tsrs-lint`, so the workspace
does not install `oxlint-tsgolint`. Set that variable when you run `oxlint` directly. The
workspace's `.vscode/settings.json` sets `oxc.path.tsgolint` to the same launcher for the Oxc
VS Code extension. `pnpm lint` (`turbo run //#lint:oxlint //#lint:effect`) builds what the passes read, then runs the
stock pass and `lint:effect`, the Effect diagnostics of
[`@effect/tsgo`](https://github.com/Effect-TS/tsgo) through its Effect-patched Oxlint. That package
ships no musl build, so development needs macOS or glibc-based Linux; consumers of the published
package keep the platforms above.

## Releases

Only `@elmeragroup/internal` is published. [CONTRIBUTING.md](CONTRIBUTING.md#release-impact) says
when a pull request needs a changeset. Changesets determines the next stable version and changelog.

### Automatic canaries

Every successful **Merge** check run for a push to `main` calls **Publish Release** with the exact
checked commit. Ordinary commits publish canaries. A commit that merges the stable release PR
publishes stable instead. Pull requests and manually dispatched PR checks never publish.

The canary base is the next version planned by Changesets, or the next patch when there are no
pending changesets. Changesets resolves that plan against the `origin/main` base branch, so the
publisher checks out full history rather than a shallow copy. The publisher reads all npm versions
and this package's reserved GitHub release records, then increments the largest matching
`canary.N` suffix. A new
base starts at zero. For example, `0.1.2-canary.9` becomes `0.1.2-canary.10`; a new minor target
starts at `0.2.0-canary.0`. A planned base that regresses behind an existing canary version is
skipped and keeps that reservation, so a removed or downgraded changeset cannot block main.
Canary versions and source metadata are written only in the disposable release checkout.

Publication uses one shared queue with cancellation disabled. Already superseded commits are
skipped: a published canary or stable from a descendant commit, a stable at or above the planned
base, or an existing canary on a newer base. Each new package records its source commit, which
prevents delayed runs from replacing newer code on the `canary` tag. Fresh releases and retries
check all published canary commits, including uploads that have not advanced beyond `pending`,
before publishing or promoting. Existing packages without source metadata use increasing version
order for the initial migration. Registry errors stop publication; only an actual package-not-found
response is treated as an empty history.

### Choosing a stable release

After successful main checks, **Version Packages** creates or updates one `changeset-release/main`
PR with the version, changelog, and lockfile. It explicitly dispatches **Merge** checks on that branch
because PRs created with `GITHUB_TOKEN` do not trigger normal pull-request workflows.

Review the PR as [CONTRIBUTING.md](CONTRIBUTING.md#review-before-submitting) describes. Keep it up to
date with `main`, then squash merge it when you want to release, so GitHub identifies one release
commit.
The publisher verifies the merged PR, an increasing stable version, its changelog entry, and that
all pending changesets were consumed. It never publishes a missing stable version just because a
later ordinary commit reaches main.

The release commit runs the full main checks, then the publisher packs and verifies its stable
archive. A retry can publish an older stable, but it leaves `latest` alone if npm lists a newer
stable, even when the tag itself appears out of date. The first
stable replaces the `0.0.0-stage` placeholder npm puts on `latest` when staged publishing creates
a package name.

### Recorded archives and retries

Before npm publication, the workflow creates a draft GitHub release tied to the source commit and
uploads `release.tgz`, the verified package archive. Stable records use
`@elmeragroup/internal@v<version>` tags. Canary records use
`@elmeragroup/internal@canary-<full-commit-SHA>` tags. Records made before these per-package tags
keep their `v<version>` and `canary-<full-commit-SHA>` tags and stay usable for retries and
reservations. Automation never moves these tags or replaces an uploaded archive.
Do not edit healthy release-record bodies or titles, or delete their assets; they are used for retries
and version reservations, and a legacy record belongs to the package its title names. A damaged
record fails lookups of its own tag, and a damaged canary record also stops that package's canary
planning until it is repaired. The failure names the release to fix. Never delete a published
release or one that holds uploaded assets: download its archive, then repair its body or title, or,
when it blocks the other record tag of the same release, move it to a tag outside the record
namespace such as `retired/v1.2.0`. Only an owned draft with no uploaded assets may be deleted. The
release package README describes each repair.

The publisher re-verifies the recorded archive's packed manifest and integrity against the record's
intent, then uploads to npm under `pending`. It verifies the registry's archive integrity and source
commit, and only then updates `canary` or `latest`. Finally it makes the GitHub release visible.
`pending` is an internal staging tag, not a supported installation channel.

If publication or finalization fails after the archive was saved, add the `publish-release.yml`
trusted-publisher entry on npm ([Repository setup](#repository-setup)), then run **Publish Release**
manually from `main` and supply its record tag. The retry uses the original archive, even if main has advanced.
An existing npm version must match both the archive integrity and source commit. A mismatch fails;
it is never treated as a successful retry. The retry also finishes an interrupted channel update or
GitHub release finalization.

A retry publishes without provenance. npm signs provenance for `GITHUB_SHA`, and a dispatch runs at
the head of `main`, which can be later than the commit the recorded archive came from. The workflow
sets `NPM_CONFIG_PROVENANCE=false` for the retry command only.

If preparation failed before the archive was uploaded, rerun the original **Merge** workflow's failed
jobs. That rebuilds the original checked commit using its reserved version. The manual retry workflow
refuses an incomplete record. The rerun attaches a rebuilt archive only to a draft, and only
if npm has no such version or confirms the same bytes and commit. If a published record lost its
archive, restore the original `release.tgz` from a backup or npm before retrying. Retain the
record and original workflow run until recovery is complete. Lookup and manual retry leave incomplete records untouched. Preparation removes an empty
failed-upload placeholder only after revalidating the saved release intent. Failed preparations can
leave gaps in canary numbering.

### Repository setup

- The **publish** job authenticates to npm through trusted publishing and holds no npm token. It runs
  in the GitHub environment `npm`, which only `main` can deploy to. npm reads and writes use the
  public npm registry.
- On npm, add a trusted publisher to `@elmeragroup/internal` for repository `elmeragroup/internal`,
  workflow `merge.yml` and environment `npm`. For a `workflow_call`, npm validates the calling
  workflow's filename, so the entry names `merge.yml`, not the called `publish-release.yml`.
- A manual **Publish Release** retry validates as `publish-release.yml`. Add that entry, with the
  same repository and environment, only when a retry is needed.
- Check "Allow npm publish" and "Allow npm dist-tag" on each entry. The engine publishes under
  `pending` and then runs `npm dist-tag add`.
- An entry expires if it hasn't completed a successful publish within 2 days of its creation. An
  expired entry can't be used or edited, so delete it and create a new one. Add each entry shortly
  before the run that uses it.
- `npm dist-tag` authenticates over OIDC from npm 11.21.0
  ([npm/cli#10038](https://github.com/npm/cli/pull/10038)). The
  [publish workflow](.github/workflows/publish-release.yml) installs an exact npm before the engine
  runs, so both paths use one known npm whatever `.node-version` bundles. That global install skips
  pnpm's `minimumReleaseAge` check, so raise the pin only to a release older than the window in
  `pnpm-workspace.yaml`.
- Keep the package's publishing access at "Require two-factor authentication and disallow bypass
  2fa tokens". That setting stops every npm token from publishing the package and leaves trusted
  publishing working. Delete the `NPM_TOKEN` Actions secret after the first trusted publication.
- Build and publish share a job. The pack adapter removes the GitHub tokens and the OIDC request
  pair from the environment of its build and verification commands, but a same-user process can
  still read an ancestor process's environment and request an OIDC token. Closing that gap needs a
  publish job that never builds, which waits on a prepare-only engine operation.
- Allow GitHub Actions to create pull requests. The workflows request scoped content, PR, and workflow
  permissions for release records, the version PR, and explicit PR-check dispatch.
- For historical commits whose workflow files differ from current main, GitHub can require the
  `Workflows: write` permission to create release tags. Set the optional `RELEASE_GITHUB_TOKEN`
  secret to a repository-scoped token with Contents write, Pull requests read, and Workflows write
  for that case. Ordinary publication uses `GITHUB_TOKEN` when this secret is absent.
- Protect `main` with the required **checks** job, up-to-date branches, resolved review threads and
  squash-only merges, with squash commits defaulting to the PR title and body (`PR_TITLE` /
  `PR_BODY`). Restrict pushes to the `internal-maintainers` team, enforced for administrators.
  Leave **pr-title** advisory: the bot-created release PR runs no pull-request workflows, so
  requiring it would block every stable release. Do not auto-merge the release PR unless you
  deliberately want automatic stable releases.
- Keep release tag and asset write access limited to release automation and maintainers. All automated
  publication must use the shared **Publish Release** workflow. GitHub's queue retains at most 100
  pending jobs; a job rejected at that limit can be rerun from its original Merge run.

The existing legacy canary also occupies npm `latest`. Installing `@canary` continues to work. The
first approved stable release replaces that legacy `latest` value; ordinary canary merges leave it alone.

Local packing remains available through `pnpm canary:version`, `pnpm packages:pack`, and
`pnpm test:packed-consumer`. The old direct `canary:publish` command is removed so publication follows
the recorded-archive workflow.
