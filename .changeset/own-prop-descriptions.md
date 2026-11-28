---
"@elmeragroup/internal": patch
---

`generateApiArtifacts` describes a declared prop with the project's own JSDoc when the part's props type intersects an inherited, documented declaration with a documented member of the same name, such as `ComponentProps<"button"> & { /** … */ "aria-label": string }` or a Base UI props type with its own `id`. The row's `description` no longer opens with the inherited text (fuse#687). JSDoc a project interface member inherits through `extends` does not count as the project's. The inherited JSDoc still describes the row when the project's declarations carry none. Regenerated artifacts can change for such props; regenerate committed artifacts or `check` mode reports drift.
