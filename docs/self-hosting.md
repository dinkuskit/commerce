# Self-hosting Commerce

Commerce (self-hosted) is for store owners who host their own pass service, Payments Worker and Ship Worker and still want the same catalog, cart, checkout and orders in EmDash.

## Which listing to install

- Install **DinkusKit Commerce** (`dinkus-commerce`) when those services run at DinkusKit.com. It allows only `dinkuskit.com`, `payments.dinkuskit.com`, `ship.dinkuskit.com` and `catalog.dinkuskit.com`, and the store key goes only to `https://dinkuskit.com`.
- Install **DinkusKit Commerce (self-hosted)** (`dinkus-commerce-self-hosted`) when you host them yourself. It declares `network:request:unrestricted` with no fixed allowlist, so it can reach your own addresses.

Both listings are built from the same source in one build. Moving between them is a new install: uninstall one, install the other, then press Connect again so Commerce makes its own store and key at the chosen sign-in origin.

## Connect

1. Install the self-hosted listing from the EmDash Registry (Registry sandbox support required).
2. Open **Store > Commerce settings**. Under **Connect Commerce (self-hosted)**, enter your HTTPS sign-in origin once — for example `https://sign-in.example.com` — and press **Connect**. Commerce accepts only an HTTPS origin with no credentials, path, query or fragment, and pins it in its encrypted connection setting with the Store ID and store key.
3. The business owner opens the link Commerce shows, signs in at your sign-in origin and presses **Approve**. Commerce then fetches its checkout settings from that same pinned origin, when you press **Get checkout settings** and again on every background check.
4. The store key is only ever sent to the pinned sign-in origin. Commerce never sends it to a Payments or Ship address read from fetched checkout settings.

## After Connect

- Choose shipping and TEST or live mode in your own **Set up Commerce** surface, the same as the standard listing does at DinkusKit.com.
- Get checkout settings, run a test order and confirm it in Commerce's **Orders** screen before considering a live launch.

## Registry limits

One build produces both listings. Each backend bundle must fit under the 128 KB Registry limit; `npm run build` prints each bundle's byte size and headroom, and fails the build if either exceeds the cap.
