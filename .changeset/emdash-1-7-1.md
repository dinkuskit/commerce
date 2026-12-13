---
"@dinkuskit/commerce": patch
---

Build and test against EmDash 1.7.1. The runtime peer and the recorded EmDash compatibility move to exact `emdash` 1.7.1, with `@emdash-cms/auth` and `@emdash-cms/blocks` 1.7.1, `@emdash-cms/plugin-cli` 0.13.9, and `@emdash-cms/sandbox-workerd` 0.9.10 (`@emdash-cms/plugin-types` stays 0.6.1). Nothing in Commerce runtime code changes: the Registry bundle (`dist/sandbox/plugin.mjs`) is byte-for-byte identical to the 1.6.0 build (129,963 bytes, 1,109 below the 131,072-byte cap). Test harnesses that stub `virtual:emdash/*` now export `devServer = false` for EmDash 1.7's `virtual:emdash/build` import. The reference article notes the build runs on 1.5.0, 1.6.0, and 1.7.1, and moving a store from 1.6 to 1.7.1 needs nothing from Commerce.
