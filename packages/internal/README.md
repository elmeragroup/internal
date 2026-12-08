# @elmeragroup/internal

Shared engineering helpers for the Elmera Group.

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

The `canary` channel receives checked main-branch changes automatically. Stable versions are released
when a maintainer merges the version PR. After the first stable release, install stable with
`pnpm add -D @elmeragroup/internal@latest`, or pin an exact version for repeatable builds.

Requires Node >=24.13.0 <25 on macOS arm64/x64 or Linux x64/arm64 (glibc or musl). The bundled
compiler, [tsrs](https://github.com/oxc-project/tsrs), follows TypeScript 7.1; where its native binary
is not installed, generation fails with a `BackendError` naming the missing binary. tsrs also ships
Windows x64 and arm64 binaries, but Windows is not supported: extraction path identity is not Windows-aware yet.
Generate during the build, then import the JSON from rendering code.

The generator defaults to `includeExternalTypes: ["@base-ui/react"]` and `allowedWarningCodes: ["unsupported-type-fallback"]`. Override either option as needed. Accepted warnings are returned in `diagnostics`. The default rejects `undocumented-dependency-prop`, which names a selected dependency prop with no JSDoc description: redeclare the prop with JSDoc to publish it, or allow the code to keep it forwarded.

Use `mode: "check"` to detect stale artifacts without writing. See [api-artifacts](https://github.com/elmeragroup/internal/tree/main/packages/api-artifacts) for options and output details.

## Entry points

`@elmeragroup/internal/api-artifacts` exports the same function, defaults, errors, and types as the root.
Use `@elmeragroup/internal/api-artifacts/model` for artifact types. Its runtime module is empty. Diagnostic declarations reference the extractor’s Effect-based warning types.
The low-level Effect interface is available from `@elmeragroup/internal/api-extractor`.

Configure the plugins explicitly in Oxlint:

```json
{
  "jsPlugins": [
    { "name": "elmera", "specifier": "@elmeragroup/internal/oxlint" },
    { "name": "anti-slop", "specifier": "@elmeragroup/internal/oxlint/anti-slop" },
    { "name": "tests", "specifier": "@elmeragroup/internal/oxlint/tests" }
  ],
  "rules": {
    "elmera/no-tailwind-dark-variant": "error",
    "elmera/require-disable-reason": "error",
    "anti-slop/no-reflect-get": "error"
  },
  "overrides": [
    {
      "files": ["**/*.{test,spec}{,-d}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
      "rules": {
        "tests/no-class-assertions": "error",
        "tests/no-fixed-delay": "error",
        "tests/no-geometry-assertions": "error",
        "tests/no-source-reading-tests": "error",
        "tests/no-test-retry": "error",
        "tests/no-wall-clock": "error"
      }
    },
    {
      "files": ["**/vitest.config.*", "**/playwright.config.*"],
      "rules": { "tests/no-test-retry": "error" }
    }
  ]
}
```

`no-tailwind-dark-variant` reports the `dark:` variant in any position, including before arbitrary values (`dark:[color:red]`), important or negative utilities and stacked variants; `dark:` text inside an arbitrary value is not reported.

`enforce-variant-standard` requires a structural connection between a `tv()` recipe with axes and the component's props: `VariantProps` must be imported from `tailwind-variants` and applied to `typeof <recipe>` in an exported props type or a function parameter annotation.

`require-disable-reason` requires `--` and a reason of at least eight non-space characters on every
`oxlint-disable` and `eslint-disable` comment. Its options can narrow a path further:
`{ "directives": ["disable-next-line"], "rules": "one" }` accepts only next-line disables that name
exactly one rule.

`@elmeragroup/internal/oxlint/tests` holds test-shape rules: the shapes that make a test flake or pin
the implementation. Each rule follows values through bindings, imports, members, spreads and local
helpers, and reports a shape only when it can show it, so a value it cannot resolve is never a
violation. The [rule package README](https://github.com/elmeragroup/internal/tree/main/packages/oxlint-test-rules)
lists what each rule reports, what it allows and its options.

| Rule                      | Reports                                                                           |
| ------------------------- | --------------------------------------------------------------------------------- |
| `no-test-retry`           | `retry`, `repeats` or `retries` on a test, suite, `vi.setConfig` or a test config |
| `no-wall-clock`           | an elapsed real-clock time that is subtracted or asserted                         |
| `no-fixed-delay`          | a non-zero timer, `sleep`, `delay` or `page.waitForTimeout` outside a fake clock  |
| `no-source-reading-tests` | reading a code module's text, or a `?raw` import of one                           |
| `no-class-assertions`     | an assertion on a class the test did not supply                                   |
| `no-geometry-assertions`  | a measured layout length compared with a pixel number                             |

All three entries export a default plugin. They do not load TypeScript or Effect.

## Release

`@elmeragroup/internal/release` exports checked-commit publication, recorded-archive retry, and
release-PR checks. Importing the entry does not publish, write the filesystem, or read credentials.
GitHub token and repository (`GH_TOKEN`, `GITHUB_REPOSITORY`) and the checkout layout are validated
when an operation that needs them runs. `resolveReleasePackage` may read `package.json` when called.

```ts
import {
  checkReleasePr,
  formatRecordTag,
  parseRecordTag,
  releaseCheckedCommit,
  retryRelease,
  resolveReleasePackage,
  type PackAndVerify,
  type ReleaseOutcome,
  type TestedVersions,
} from "@elmeragroup/internal/release";
```

The operations return Effect:

```ts
checkReleasePr(packages: ReleasePackage | readonly ReleasePackage[]): Effect<void, ReleaseError>
releaseCheckedCommit(
  pkg: ReleasePackage,
  adapter: PackAndVerify,
  commit: string,
  options?: { tested?: TestedVersions }
): Effect<ReleaseOutcome, ReleaseError>
retryRelease(pkg: ReleasePackage, recordTag: string): Effect<ReleaseOutcome, ReleaseError>
```

`checkReleasePr` does not need GitHub credentials. `releaseCheckedCommit` takes a pack-and-verify
adapter; Git, GitHub, and npm use production defaults inside the engine, reading `GH_TOKEN` and
`GITHUB_REPOSITORY` when an operation runs. The transport seam used by tests stays internal to the
private release package.

Each call releases one package. A repository with several public packages calls
`releaseCheckedCommit` once per package and passes all of them to one `checkReleasePr` call, which
lets the release PR leave some packages unbumped. Records are tagged `<package>@v<version>` and
`<package>@canary-<full commit SHA>`, and canary numbers are reserved per package. Records made
before these tags keep `v<version>` and `canary-<full commit SHA>` and stay retryable.
`parseRecordTag` reads either form, for tools such as release announcements, and `formatRecordTag`
writes the scoped form from a `RecordKey` (`{ packageName, channel: "stable", version }` or
`{ packageName, channel: "canary", commit }`), throwing on a malformed field. `tested` records, on a
stable record only, the stable versions of sibling packages the caller's checks tested together,
such as `{ "@elmeragroup/fuse": "1.2.0", "@elmeragroup/fuse-effect": "0.3.0" }`.

Both publishing operations succeed with a `ReleaseOutcome`. `{ _tag: "Published", packageName, tag,
intent }` means this call finished the release; `tag` is the record tag as the record lives, legacy
or scoped. `{ _tag: "Skipped", packageName, reason, ... }` means it published nothing. `reason` is
`canary-superseded` or `stable-superseded` when a newer published release covers the commit,
`regressed-base` when the planned base is older than a published or reserved canary, and
`already-released` when the record is finished and npm already holds its archive.
`stable-superseded` also covers a published stable at or above the canary's base, with or without
commit metadata. A skip from planning carries `commit` and `record: undefined`; any other skip
carries `record`, the tag and intent of the record it read, whose intent names the commit, and a
superseded record is always a canary.

A caller that announces each `Published` outcome may miss an announcement but does not repeat one
on public npm. When the engine cannot tell which call did the work, it reports `Skipped`: a
completion whose GitHub reply was lost fails the call and the next call returns `already-released`,
and an upload of a finished record whose npm reply was lost returns `already-released`. When a
GitHub answer leaves out a record's `draft` field, the engine reads the release by id and fails,
naming the tag, when that answer leaves it out too, so it never guesses and never reports a second
`Published`. The engine uploads a finished record again when npm does not show its version, and
only a registry that accepts a second upload of the same version then reports `Published` a second
time. Public npm refuses that upload, even for an unpublished version
([npm unpublish policy](https://docs.npmjs.com/policies/unpublish/)). If the first upload is not
visible yet, the engine finds the same bytes and returns `already-released`; if the version was
unpublished, the call fails.

```ts
type PackAndVerify = {
  pack: (intent: ReleaseIntent) => Uint8Array;
};
```

The adapter stamps packed identity, builds, packs, verifies, and returns the package archive bytes.
The engine records those bytes and re-verifies them against the intent before publication or retry.
Callers pass checkout root, package directory, and package name; the module does not derive the
repository from its own path.

The package is ESM-only. Installation includes the pinned compiler and Effect runtime, while
consumer bundlers can remove unused exports. Browser-safe helpers must have separate entries;
the root is reserved for artifact generation.

<a id="effect-version"></a>

## Match the pinned `effect` version

`@elmeragroup/internal/api-extractor` and `@elmeragroup/internal/release` export Effect values,
layers, schemas and services typed by the package's own `effect` dependency, which is pinned to an
exact version. Code that composes them with its own `effect`, such as providing a layer, running an
effect or decoding with a schema, must depend on that same exact version. With two versions
installed, each copy declares its own types, and type-checking fails where values from the two
copies meet. Read the pin with `npm view @elmeragroup/internal@<version> dependencies.effect` and
set your `effect` to it whenever you upgrade this package. Importing only the plain data types,
such as `ExtractionResult`, or calling the plain functions, such as `assertReleaseVersion`, does not
require the match. The artifact entries (`@elmeragroup/internal`, `/api-artifacts` and
`/api-artifacts/model`) expose Promises and plain data, and the lint entries do not load Effect, so
they impose no `effect` version. The rule binds the code that calls these entries, not a TypeScript
project they analyze.
