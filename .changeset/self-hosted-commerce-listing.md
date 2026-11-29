---
"@dinkuskit/commerce": minor
---

Commerce (self-hosted) ships from the same source as standard Commerce in one build. The new **DinkusKit Commerce (self-hosted)** Registry listing (`dinkus-commerce-self-hosted`) declares `network:request:unrestricted` so it can reach the owner's own pass service, Payments Worker and Ship Worker addresses. At Connect the owner enters their HTTPS sign-in origin once; Commerce validates it strictly (HTTPS, no credentials, path, query or fragment, fail closed) and pins it in the encrypted connection setting. On the self-hosted listing the store key goes only to that pinned origin — never to an address read from fetched checkout settings. The standard listing keeps its exact four fixed `allowedHosts` and sends the store key only to `https://dinkuskit.com`. Both backend bundles stay under the 128 KB Registry limit, and moving between listings is a new install.
