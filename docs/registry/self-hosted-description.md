DinkusKit Commerce (self-hosted) brings product, price and order management into EmDash, connecting to services you host.

Manage products beside their pages in your CMS, set regular and sale prices, and inspect orders from the store admin. This listing asks for unrestricted network access so it can reach your own pass service, Payments Worker and Ship Worker addresses.

You supply the storefront. Installing Commerce does not create a finished shop or its customer-facing pages. Start with unmanaged products: the current Registry build does not provide managed inventory.

## What Commerce (self-hosted) connects to

This listing asks for `network:request:unrestricted` and makes no fixed host allowlist. Installing it makes no outside calls. At Connect, enter your own HTTPS sign-in origin once; Commerce validates and pins it. Your store key is only ever sent to that pinned origin — never to an address taken from fetched checkout settings.

- **Your pinned sign-in origin**: connecting your store, and the short-lived passes Commerce uses for the other two.
- **Your Payments Worker address** (from your fetched checkout settings): opening a payment page and confirming the payment.
- **Your Ship Worker address** (from your fetched checkout settings): sending paid orders to Ship and bringing back tracking.

If your services run at DinkusKit.com instead, install the standard DinkusKit Commerce listing; moving between the two listings is a new install.

[Explore Commerce](https://dinkuskit.com/docs/reference/commerce) · [See the demo store](https://playground.dinkuskit.com)

The screenshots show a local demo with synthetic products, not a live merchant store.
