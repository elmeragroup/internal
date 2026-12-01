---
"@elmeragroup/internal": patch
---

Update the pinned compiler dependency to tsrs `7.1.0-beta.tsrs5`. Its version now names the TypeScript release it ports; it still ports the TypeScript 7.1 beta. Supported platforms are unchanged: macOS arm64/x64 and Linux x64/arm64 (glibc and musl). Generated artifacts are unchanged on the reference fixtures.

Refresh the other pinned runtime dependencies: `effect` to `4.1.7`, `@oxlint/plugins` to `1.95.0` and `undici` to `8.14.0`. All remain external in the bundled entries, so consumers of the next stable receive the new pins. No public API or serialized output changes.
