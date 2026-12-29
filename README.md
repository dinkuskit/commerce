# DinkusKit Commerce

Turn a product page in [EmDash](https://github.com/emdash-cms/emdash) into
something a shopper can buy. Set prices and availability beside the page,
then follow paid orders through fulfillment in the same admin.

Install **DinkusKit Commerce** (`dinkus-commerce`) from the EmDash Registry.
The plugin runs in your store’s Worker and needs no network access or
DinkusKit.com account. Your site supplies the storefront. Starting fresh?
The [Template Store](https://github.com/dinkuskit/template-store) includes
product pages, a cart and checkout.

## Create a draft product

1. As an Editor or Administrator, open **Content → Products**. Create a
   page called *Stoneware mug*. Save the title first so Commerce can use it
   for the product name and SKU.
2. In **Dinkus Commerce**, set **Regular** to $18, choose **In stock** and
   save the product details.
3. Look for **Draft** beside the product name. Add a photo in **Product
   image & gallery** and check the weight in **Shipping** for a physical item.

The draft stays off the shop until you publish its page. A product
without a price stays off sale. Entering $0 makes it free.

## What checkout needs

Commerce calculates totals and records orders. For card payments, your
store’s server connects [Payments](https://github.com/dinkuskit/payments)
to Commerce. The template uses [Host](https://github.com/dinkuskit/host)
for that connection. [Check a test order](https://dinkuskit.com/docs/store-owners/test-order)
before accepting live payments.

## Status

The Registry build uses manual availability. Installing Inventory alone
doesn’t enable managed stock or checkout reservations.

[Ship](https://github.com/dinkuskit/ship) is optional. To record a shipment
by hand, open the paid order in **Orders** and select **Complete order**.
[Coupons](https://github.com/dinkuskit/coupons) is still in development.

Upgrading from the retired native plugin? Its data won’t migrate automatically.
Read the [installation notes](https://github.com/dinkuskit/commerce/blob/main/docs/guide.md#sandbox-distribution) first.

## For developers

From a source checkout, replace the example URL with your store’s address
to read its public catalog.

```bash
bin/dinkus-commerce.mjs --url https://shop.example catalog list --json
```

Repository guides follow `main`. For an installed release, select its
matching `vX.Y.Z` tag on GitHub.

[Commerce guide](https://dinkuskit.com/docs/reference/commerce) ·
[Checkout integration](https://github.com/dinkuskit/commerce/blob/main/docs/contracts/host-seam.md) ·
[Local verification](https://github.com/dinkuskit/commerce/blob/main/docs/guide.md#local-verification) ·
[Single-host browser diagnostics](https://github.com/dinkuskit/commerce/blob/main/docs/guide.md#single-host-browser-diagnostics) ·
[CLI](https://github.com/dinkuskit/commerce/blob/main/docs/CLI-SPEC.md) · [Releases](https://github.com/dinkuskit/commerce/blob/main/CHANGELOG.md)
