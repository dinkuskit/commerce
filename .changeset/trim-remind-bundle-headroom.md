---
"@dinkuskit/commerce": patch
---

Replace the embedded compressed HTML5/SVG/MathML parser table in `src/features/checkout/remind.ts` with a linear URL and link-attribute scanner so the Registry sandbox bundle stays well under the 128 KiB per-file limit while preserving same-origin stop-link checks, multi-cart alias limits, and concurrent opt-out/payment guards.
