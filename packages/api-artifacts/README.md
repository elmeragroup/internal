# API artifacts

Generate committed component API JSON with one call. Requires Node >=26.15.1 <27. This private workspace implements generation for `@elmeragroup/internal`. TypeScript is included as a runtime dependency of the published package.

```ts
import { generateApiArtifacts } from "@elmeragroup/internal/api-artifacts";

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

The public generator defaults to `includeExternalTypes: ["@base-ui/react"]` and
`allowedWarningCodes: ["unsupported-type-fallback"]`. Override these options as needed. The
default leaves `undocumented-dependency-prop` out, so a selected dependency prop without a JSDoc
description fails generation until the project redeclares it or allows the code.
The private workspace generator supplies no consumer defaults.

All relative paths resolve against `projectRoot`. Each output must be a distinct `.json` file.
Both modes reject outputs that are symlinks, share a file with another output or the tsconfig,
or pass through a directory symlink with a missing target. Directory links to existing directories
are allowed. The checks run before extraction and require no directory listings.

For new files, generation treats canonically equivalent Unicode names as duplicates. Names
differing only in case are allowed when the filesystem can be identified as case-sensitive.

The returned components include the generated parts, serialized `text`, absolute `outputFile`, and
a `changed` flag. `generatedBy` optionally supplies the artifact's `$generated` banner.

Use `mode: "check"` before any generation in CI. It throws `ApiArtifactsDriftError` listing missing or stale files without writing files or creating directories. The default `write` mode validates the complete inventory before writing, and leaves unchanged files untouched. Each changed file is replaced through a sibling temporary file; filesystem failures can leave earlier files in a batch updated, so batch rollback is not guaranteed. No files outside the explicit inventory are pruned.

Declared public props require JSDoc. A prop the project redeclares over an inherited, documented
one, such as `ComponentProps<"button"> & { "aria-label": string }` or a dependency props type with
its own `id`, takes its `description` from the JSDoc written on the project's declarations alone,
deduplicated and joined in declaration order. JSDoc a project interface member inherits through
`extends` does not count as written on it. Only when the project's declarations carry no JSDoc text
does the row use the compiler's documentation for the whole prop, inherited JSDoc included. As in
the compiler, only a declaration's last JSDoc block counts. Recipe-axis rows keep the compiler's
documentation for the whole prop. Recipe axes use the `*-variants` naming convention. Dependency props are included only when their provenance names a selected package, they have documentation, and the consuming component actually accepts them. Unaccepted warning codes fail generation, each reported as `<component>: <code>: <message>`. Accepted warnings remain in `diagnostics`.

When extraction carries no description for a selected dependency prop, the checker's JSDoc for
the accepted prop decides, such as when a props union documents the prop only in a later arm. That
fallback applies only when the selected package declares every declaration of the prop; a prop
that another package also declares is skipped without a row or a warning, whatever its type. Any
other selected prop with an unresolvable type fails generation whether or not it is documented.

A dependency prop that passes every other check but has no JSDoc description in either, such as
one with only a `@default` tag, gets no row and stays in `forwardedCount`. Generation reports it
once per part as an `undocumented-dependency-prop` warning with these fields:

- `code`: `"undocumented-dependency-prop"`
- `message`: a rendered explanation for display
- `filePath`: the absolute path of the part's authored implementation module, where a redeclaration
  belongs; the warning has no `line` or `column`
- `part`: the part's display name, such as `ToggleGroup.Root`
- `prop`: the prop name, such as `orientation`
- `packageName`: the selected dependency that declares the prop

To publish the prop, redeclare it in the project with its own JSDoc; that row is declared and
reports nothing. To keep it forwarded, add the code to `allowedWarningCodes`. Every warning in
`diagnostics`, from the extractor or from generation, carries `code`, `message` and an absolute
`filePath`; narrow on `code` before reading any other field, such as an extractor warning's `line`. Diagnostics list each component's extraction warnings first, then its
`undocumented-dependency-prop` warnings in part order and, within a part, by prop name.

A prop whose type is a finite union of two or more string literals carries `values`. The checker
expands aliases, drops `undefined` and `null`, removes duplicates and orders the literals by value.
A `ButtonSize | undefined` prop prints its alias in `type` and lists `["lg", "md", "sm"]` in
`values`. Booleans and other types omit the field.

When the part's props type is a union, such as `LabelButtonProps | IconButtonProps`, a value can
need props that other values do not. `requires` maps each such value to its alternatives. Each
alternative is the extra props of one arm that admits the value, less the props every arm
requires, and an object passes with every prop of any one alternative. Only minimal alternatives
stay, each once. Button's `size` lists `{ "icon": [["aria-label"]], … }`, and a value that one
arm admits with `aria-label` and another with `aria-labelledby` lists
`[["aria-label"], ["aria-labelledby"]]`. A prop whose values need nothing omits the field. A
selected dependency prop's row reads `requires` from the same accepted props union, so a union a
dependency declares documents its value requirements as a project-declared one does. A value such
as `__proto__` is an ordinary key of `requires`.

Each part's `sourcePath`, `rsc`, and prop `defaultValue` come from the authored implementation, not
from the public call-signature declaration. React `memo` and `forwardRef` wrappers, including nested
and aliased forms, are followed to that implementation. Checker-backed accepted props, required
flags, printed types, and forwarded counts stay authoritative. Unknown wrappers, cycles, and
declaration-only components the project itself declares fail generation with an explicit diagnostic
naming the component and reason; they do not publish React's type-declaration path or empty defaults.

A part must expose exactly one public call signature. One overload declaration plus its
implementation is one signature and is supported. Two or more overload declarations fail generation
with `<part>: <N> call signatures — API artifacts describe one public props contract; keep one public overload`,
because the flat props list cannot represent alternative required sets.

A facade that only forwards a dependency's value, through named or `export *` re-export chains, an
exported import binding, or an authored `export const X = DepX` alias, publishes a part with no
props. Its `sourcePath` and `rsc` come from the innermost authored module that forwards the value,
and `forwardedFrom` names the declaring dependency together with the packages that declare the
forwarded props. Selecting that dependency through `includeExternalTypes` does not add its
documented props to the facade; enrichment applies only to parts with a resolved implementation.

`forwardedFrom` names a prop declared in TypeScript's default library, such as the members of
`Intl.NumberFormatOptions`, as `typescript`. tsrs installs that library inside a per-platform
package such as `@tsrs/linux-x64-gnu`, and the artifact must be the same on every machine.

Each part's `rsc` value is classified from the recovered implementation module's directive prologue
in the parsed syntax. Only an exact authored `"use client"` or `'use client'` expression statement in
that prologue is `client`. `server` means that module has no client directive; it is not a transitive
React server/client module-graph analysis.

Import artifact types through `@elmeragroup/internal/api-artifacts/model`. Generate the JSON during the build, then import it from MDX or other rendering code.
