# Vision

DinkusKit Commerce makes an agent-built EmDash store genuinely operable by a
human. Owners control catalog, pricing, checkout, and recovery in admin;
agents use the same explicit contracts.

## What Commerce owns

- Products, variants, SKUs, prices, and manual or managed sellability.
- Versioned guest-first carts, checkout pricing math, paid orders, and receipts.
- Email-keyed order lookup and recovery, with no shopper account system.
- Cart attributes and paid order truth for downstream events and instant unlocks.
- WebMCP and UCP agentic shopping on the same contracts as human shoppers.

## Open by design

Any plugin—first-party or third-party—can extend Commerce without lock-in.

- **Processor-agnostic payments:** Checkout works with Stripe, Authorize.Net,
  or agentic rails; Payments handles calls and webhooks, never totals.
- **Add-ons door (inline):** Coupons, tax, and custom add-ons answer during
  checkout; Commerce validates line items and computes all final totals.
- **Order outbox (async):** External integrations subscribe to paid and shipped
  order events without custom store wiring.
- **Provider ports:** Storefront stock connects to one explicit inventory
  provider per store rather than a hidden internal ledger.

## Out of scope

- Physical stock balances, locations, transfers, and adjustments (Inventory).
- Carrier shipping labels and rates (Ship), manufacturing/MRP, and brand design.
- Self-hosted Node deployment, legacy history imports, and production store data.

## Guardrails

- **One build:** A single sandboxed Registry plugin with Block Kit admin; host
  apps import exported feature libraries.
- **Fail closed within platform limits:** Designed for Cloudflare Workers Free
  and the Registry sandbox; stale versions and unavailable providers refuse
  rather than guessing totals or stock.
- **Human authority stays clear:** Agent actions are visible and recoverable in admin.
