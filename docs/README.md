# Documentation

- [CHARTER.md](CHARTER.md) records the current public product and clean-room
  repository decisions.
- [contracts/host-seam.md](contracts/host-seam.md) is how the store's own code
  links checkout to Payments, and
  [contracts/commerce-handoffs.md](contracts/commerce-handoffs.md) how it carries
  orders to Ship.
- [implementation/guest-checkout-public.md](implementation/guest-checkout-public.md)
  is the Template Store issue 20 handoff for mounted guest checkout.
- [implementation/checkout-payment-window.md](implementation/checkout-payment-window.md)
  is the current public 1800..1860 payment-window contract and Payments handoff.
- [implementation/product-media.md](implementation/product-media.md)
  is the product image, gallery, placeholder, size-preset and alt-text
  contract over EmDash's Media Library.
- [RELEASING.md](RELEASING.md) describes the beta and stable release flow.
- [REVIEW_RAIL.md](REVIEW_RAIL.md) describes the fail-closed ClawSweeper
  command boundary.
- [CLI-SPEC.md](CLI-SPEC.md) is the draft `dinkus-commerce` command-line
  client specification.

Documentation must remain generic and public-safe. Private operating rationale,
tenant specifics, and production configuration belong outside this repository.
