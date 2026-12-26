---
"@dinkuskit/commerce": patch
---

Fix published types and packaging: `@dinkuskit/commerce/sandbox` now ships a clean `SandboxedPlugin` declaration, `@emdash-cms/blocks` is declared as a peer for the public admin types, and dead `.d.ts.map` files no longer ship. `package.json` exports gain explicit `types` conditions for `./sandbox` and `./descriptor`, plus `homepage`, `bugs` and `keywords`. `courier/outbox` answers 404 `UNKNOWN_TOPIC` for prototype-chain topics, and `email:beforeSend` tolerates a missing message.
