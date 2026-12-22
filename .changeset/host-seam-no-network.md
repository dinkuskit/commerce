---
"@dinkuskit/commerce": minor
---

Commerce no longer asks for network access and calls no outside service. **Connect**, the hosted Payments relay and the hosted Ship sync are gone, with their `dinkuskit.com`, `payments.dinkuskit.com` and `ship.dinkuskit.com` hosts.

- **Payments:** the store's own code names the payment account (`checkout/host`), gets each checkout's frozen request as `lock` from `checkout/addons/start`, and attaches the payment page (`checkout/session`). None of these can mark an order paid. Without a proof key and an account, checkout is unavailable. See `docs/contracts/host-seam.md`.
- **Shipping rate:** set it in **Commerce settings** (free, or flat with an optional free-over amount). Upgraded stores must save one before shoppers can check out products that ship.
- **Ship:** the store's own code reads waiting orders from the private `fulfillment` route and settles labels there. An address fix or a reopened order goes to Ship again, and a label completes only the exact order version it was bought for. Ship no longer gets the shopper's email, so Store emails sends the only shipping email. The Orders page no longer links to a hosted label page.
- **Upgrading:** cancel the old Commerce key under Your stores at DinkusKit.com, and settle checkouts still open on the old payment page first.
- **Library:** `createTrustedTestPaymentPort`, `createTrustedTestPaymentsCheckoutHost`, `reconcilePaymentWakes`, `reconcileGuestPaymentWakes`, `createInstalledCheckoutWakeHook`, `resolveRegistryCheckoutServices`, `resolveRegistryShip`, `syncShip`, `shipLabelPage`, the Connect functions and their types are removed.
