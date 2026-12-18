---
"@elmeragroup/internal": minor
---

`@elmeragroup/internal` now requires Node `>=26.15.1 <27`, where it required `>=24.13.0 <25`. Node 24 is no longer supported: a consumer on Node 24 gets an unsupported-engine warning on install, or an error under `engine-strict`. The floor is 26.15.1 because every earlier 26.x release has the `JSON.parse` memory corruption fixed in that version (CVE-2026-143945). The bundled entries are built for the `node26` target. No public API changes.
