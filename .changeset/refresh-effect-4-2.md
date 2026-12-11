---
"@elmeragroup/internal": patch
---

Refresh the pinned runtime dependency `effect` to `4.2.1`. It remains external in the bundled entries, so consumers of the next stable receive the new pin. None of the 4.2.0 breaking changes or 4.2.1 fixes reach the APIs the bundled code uses, and no public API or serialized output changes. Code that composes Effect values, layers, schemas or services from `@elmeragroup/internal/api-extractor` or `@elmeragroup/internal/release` with its own `effect` must move that `effect` to exactly `4.2.1`, or type-checking fails where values from the two Effect copies meet. The package README's "Match the pinned `effect` version" section states who the rule applies to.
