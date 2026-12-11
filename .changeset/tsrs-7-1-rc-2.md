---
"@elmeragroup/internal": patch
---

The TypeScript 7.1 release candidate that tsrs `7.1.0-rc.2` ports changes some extractor and artifact output. A class's member order is deterministic for a given compiler: members of a merged project interface's `extends` types first, then the compiler checker's member list, which changed in this release candidate:

- Static members are ordered by declaration position (microsoft/TypeScript#65093) instead of the class's own statics first. A static declared in a base class before the derived class's own statics now precedes them in the `methods` and `properties` of `@elmeragroup/internal/api-extractor`'s class model.
- The inherited instance members of a deeper hierarchy can change places. For `class C extends B` with `class B extends A`, the instance fields of `C` are now listed own first, then `B`'s, then `A`'s (`[c, b, a]`), where they were `[c, a, b]`.
- The extraction warnings raised while visiting those members follow the same order, so they can change places in `generateApiArtifacts().diagnostics`.
- The bundled TypeScript library declarations changed. For example, `Atomics.pause` no longer takes an argument, so a component prop typed `Parameters<typeof Atomics.pause>` is now serialized as `[]` instead of `[n?: number | undefined]`. Regenerate artifacts after upgrading: `check` mode rejects artifacts written by an earlier version whose output changed.

Refresh the pinned runtime dependency `@oxlint/plugins` to `1.96.0`. It remains external in the bundled entries, so consumers of the next stable receive the new pin. No public API changes.
