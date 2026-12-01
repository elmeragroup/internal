---
"@elmeragroup/internal": patch
---

`@elmeragroup/internal/release` lets a package's first stable release take `latest` from the `0.0.0-stage` placeholder npm puts there when the name is created through staged publishing, instead of failing with "Canary publication requires x.y.z-canary.N".
