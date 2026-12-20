---
"@elmeragroup/internal": patch
---

`generateApiArtifacts` now fails with `ApiArtifactsError`, in both modes before writing, when an output is a symlink or would replace the same file as another output, the tsconfig, or the file a symlinked tsconfig points at, however its path spells that file. Outputs that differ only in letter case still work on a case-sensitive volume.

Selected dependency prop rows now carry `requires`, read from the part's accepted props union as project-declared rows are, and a value such as `__proto__` is kept as an ordinary key of `requires` instead of being dropped. Regenerate committed artifacts that select a dependency props union or use such a value, or `check` mode reports drift.

The release engine no longer attaches a rebuilt archive to a published record or one npm contradicts; attach a published record's original `release.tgz`, such as npm's tarball of that version, before retrying it. A stable retry no longer moves `latest` while the registry lists a newer stable.
