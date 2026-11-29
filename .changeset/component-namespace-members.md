---
"@elmeragroup/internal": patch
---

The extractor now describes a component namespace that also carries hooks or plain values, such as Base UI's `Toast` with `useToastManager`, as an object instead of `any`: component members stay components and every other member is an ordinary property, typed the same whatever the case of its name. The namespace honours `shouldResolveObject`, `shouldInclude` and the dependency selection like any object, keeps its index signature, and may write a component as an object-literal method. Its parts gain their dependency rows in API artifacts. A namespace with no component member keeps the fallback and no longer reports warnings from the members it rejected.
