import {
  PRODUCT_FEED_CHANNELS,
  type AgentCatalogFeed,
  type AgentCatalogProductEntry,
  type GoogleMerchantFeedOptions,
  type ProductAiProjection,
  type ProductFeedBuildOptions,
  type ProductFeedFacts,
  type ProductFeedPage,
  type ProductFeedChannel,
  type StorefrontAgentFeedOptions,
  type StorefrontShippingQuoteInput,
} from "./types.js";
import { formatMinorUnitsAsDecimal } from "../structured-data/index.js";
import { isCalendarDay } from "../../shared/calendar-day.js";

const DEFAULT_PAGE_SIZE = 100;
// Channel caps on secondary images: Google takes 10 additional_image_link
// elements, Meta 20 comma-separated URLs in one additional_image_link column.
const GOOGLE_ADDITIONAL_IMAGES = 10;
const META_ADDITIONAL_IMAGES = 20;
const MAX_PAGE_SIZE = 500;

function isDate(value: unknown): value is Date {
  try {
    // Date's internal brand works across realms and ignores properties added by callers.
    Date.prototype.getTime.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Characters XML 1.0 cannot hold even as a reference: C0 controls other than tab, line feed and carriage return,
 * U+FFFE, U+FFFF and unpaired surrogates (with the u flag a surrogate pair is one character, so only a lone one
 * matches). One in a product's text would make Google reject the whole feed, so both feeds drop them.
 */
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF\uD800-\uDFFF]/gu;

function escapeXml(value: string): string {
  return value.replace(NOT_XML, "").replace(/[<>&'"]/g, (character) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    "'": "&apos;",
    '"': "&quot;",
  })[character]!);
}

function csv(value: string): string {
  return `"${value.replace(NOT_XML, "").replace(/"/g, '""')}"`;
}

type FeedRow = Pick<ProductFeedFacts, "content" | "shipping"> & {
  product: Pick<ProductFeedFacts["product"], "id" | "price" | "availability" | "brand" | "gtin" | "mpn">;
  groupId?: string;
  groupTitle?: string;
  attributes?: ReadonlyMap<string, string>;
  variantOptions?: readonly { name: string; value: string }[];
};

const VARIANT_ATTRIBUTES = ["color", "size", "material", "pattern", "age_group", "gender"] as const;

function price(product: FeedRow): string {
  const money = product.product.price;
  return money ? `${formatMinorUnitsAsDecimal(money)} ${money.currency}` : "";
}

// Each channel's value for the same status JSON-LD maps (backorder → BackOrder).
const AVAILABILITY_VALUES: Record<ProductFeedChannel, { inStock: string; backorder: string; outOfStock: string }> = {
  "google-merchant": { inStock: "in stock", backorder: "backorder", outOfStock: "out of stock" },
  "meta-catalog": { inStock: "in stock", backorder: "available for order", outOfStock: "out of stock" },
};

/**
 * A backorder's expected ship date (YYYY-MM-DD) while it is still ahead and at most a year away, which
 * is Google's limit; a passed or far date counts as none (google-backorder-ship-date-20261124). The
 * storefront uses the same rule to show the date on the product page.
 */
export function backorderShipDate(availability: { status: string; shipBy?: string }, now = new Date()): string | undefined {
  const today = now.toISOString().slice(0, 10), date = availability.shipBy;
  if (availability.status !== "available-on-backorder" || !isCalendarDay(date)) return undefined;
  return date > today && date <= `${Number(today.slice(0, 4)) + 1}${today.slice(4)}` ? date : undefined;
}

function availability(product: FeedRow, channel: ProductFeedChannel): string {
  const values = AVAILABILITY_VALUES[channel];
  switch (product.product.availability.status) {
    case "in-stock":
      return values.inStock;
    case "available-on-backorder":
      return values.backorder;
    default:
      return values.outOfStock;
  }
}

function channelRows(products: readonly ProductFeedFacts[], channel: ProductFeedChannel): FeedRow[] {
  return products.flatMap((row): FeedRow[] => {
    if (!row.eligibility.includes(channel) || !row.product.availability.listable ||
        !row.content.canonicalUrl.length || !row.content.title.length) return [];
    const variants = row.product.variants;
    // Older storefront adapters retain selections but omit the option definitions.
    const hasChoices = variants && (variants.options.length > 0 || variants.members.some((member) => member.selections.length > 0));
    if (!hasChoices) return row.product.price ? [row] : [];
    // A family is not a purchasable offer, even if a caller supplied a root/from price.
    return variants.members.flatMap((member): FeedRow[] => {
      if (!member.availability.listable || !member.price) return [];
      const canonicalUrl = row.content.variantUrls?.[member.catalogItemId] ?? row.content.canonicalUrl;
      if (!canonicalUrl.length) return [];
      const selections = member.selections.map((s) => `${s.optionLabel}: ${s.valueLabel}`).join(", ");
      const attributes = new Map(member.selections.map((s) => [s.optionLabel.trim().toLowerCase().replace(/\s+/g, "_"), s.valueLabel]));
      return [{
        product: { id: member.catalogItemId, price: member.price, availability: member.availability,
          ...(row.product.brand ? { brand: row.product.brand } : {}) },
        // Public members have no GTIN/MPN; never copy the default member's identifiers.
        content: { ...row.content, canonicalUrl, title: selections ? `${row.content.title} — ${selections}` : row.content.title },
        ...(row.shipping ? { shipping: row.shipping } : {}),
        groupId: variants.productId, groupTitle: row.content.title, attributes,
        variantOptions: member.selections.map((s) => ({ name: s.optionLabel, value: s.valueLabel })),
      }];
    });
  });
}

export function pageProductFeedRows(
  products: readonly ProductFeedFacts[],
  options: ProductFeedBuildOptions = {},
): ProductFeedPage {
  const cursor = options.cursor ?? 0, size = options.pageSize ?? DEFAULT_PAGE_SIZE;
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new RangeError("invalid feed cursor");
  // A page size that is not a whole number (NaN from a bad query string, say) would hand back the same cursor.
  if (!Number.isSafeInteger(size)) throw new RangeError("invalid feed page size");
  const pageSize = Math.min(Math.max(size, 1), MAX_PAGE_SIZE);
  const rows = products.slice(cursor, cursor + pageSize);
  return {
    rows,
    ...(cursor + rows.length < products.length ? { nextCursor: cursor + rows.length } : {}),
  };
}

// Google takes a category id or a path, not both; the id comes from Shopify's own map.
const googleCategory = (row: FeedRow) => row.content.standardCategory?.googleId?.trim() ?? "";
const productType = (row: FeedRow) => row.content.productType?.trim() ?? "";

/** Build an RSS 2.0 document using public channel metadata supplied by the host. */
export function buildGoogleMerchantFeed(products: readonly ProductFeedFacts[], options: GoogleMerchantFeedOptions): string;
/** @deprecated Supply `{ channel, now? }` for the required RSS channel elements. */
export function buildGoogleMerchantFeed(products: readonly ProductFeedFacts[], now?: Date): string;
export function buildGoogleMerchantFeed(
  products: readonly ProductFeedFacts[],
  options: GoogleMerchantFeedOptions | Date = new Date(),
): string {
  let now: Date;
  let channel = "";
  if (isDate(options)) {
    now = options;
  } else {
    const { title, link, description } = options?.channel ?? {};
    const url = typeof link === "string" ? URL.parse(link) : null;
    if (typeof title !== "string" || !title.trim() || typeof description !== "string" || !description.trim() ||
        !url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new TypeError("Google Merchant RSS needs a title, a public HTTP(S) link, and a description");
    }
    if (title.search(NOT_XML) !== -1 || description.search(NOT_XML) !== -1) {
      throw new TypeError("Google Merchant RSS title and description must contain valid XML 1.0 characters");
    }
    now = options.now ?? new Date();
    channel = `<title>${escapeXml(title)}</title><link>${escapeXml(url.href)}</link><description>${escapeXml(description)}</description>`;
  }
  // Google requires availability_date on a backorder row, so one with no usable date is left out, as
  // WooCommerce refuses to sync it (feeds-facts-consistency-060, google-backorder-ship-date-20261124).
  const rows = channelRows(products, "google-merchant").filter((row) =>
    row.product.availability.status !== "available-on-backorder" || backorderShipDate(row.product.availability, now));
  const items = rows.map((product) => {
    const image = product.content.imageUrls?.[0], shipBy = backorderShipDate(product.product.availability, now);
    return [
      "<item>",
      `<g:id>${escapeXml(product.product.id)}</g:id>`,
      `<g:title>${escapeXml(product.content.title)}</g:title>`,
      product.groupId ? `<g:item_group_id>${escapeXml(product.groupId)}</g:item_group_id>` : "",
      product.groupTitle ? `<g:item_group_title>${escapeXml(product.groupTitle)}</g:item_group_title>` : "",
      ...(product.variantOptions ?? []).map((option) => `<g:variant_option><g:name>${escapeXml(option.name)}</g:name><g:value>${escapeXml(option.value)}</g:value></g:variant_option>`),
      ...VARIANT_ATTRIBUTES.flatMap((key) => product.attributes?.has(key)
        ? [`<g:${key}>${escapeXml(product.attributes.get(key)!)}</g:${key}>`] : []),
      product.content.description ? `<g:description>${escapeXml(product.content.description)}</g:description>` : "",
      `<g:link>${escapeXml(product.content.canonicalUrl)}</g:link>`,
      image ? `<g:image_link>${escapeXml(image)}</g:image_link>` : "",
      ...(product.content.imageUrls ?? []).slice(1, 1 + GOOGLE_ADDITIONAL_IMAGES)
        .map((url) => `<g:additional_image_link>${escapeXml(url)}</g:additional_image_link>`),
      `<g:price>${escapeXml(price(product))}</g:price>`,
      `<g:availability>${availability(product, "google-merchant")}</g:availability>`,
      shipBy ? `<g:availability_date>${shipBy}T00:00:00Z</g:availability_date>` : "",
      "<g:condition>new</g:condition>",
      product.product.gtin ? `<g:gtin>${escapeXml(product.product.gtin)}</g:gtin>` : "",
      product.product.mpn ? `<g:mpn>${escapeXml(product.product.mpn)}</g:mpn>` : "",
      product.product.brand ? `<g:brand>${escapeXml(product.product.brand)}</g:brand>` : "",
      // Google's no-identifier signal: neither a GTIN nor brand plus MPN is on file.
      product.product.gtin || (product.product.brand && product.product.mpn) ? "" : "<g:identifier_exists>no</g:identifier_exists>",
      product.shipping ? `<g:shipping>${escapeXml(product.shipping)}</g:shipping>` : "",
      googleCategory(product) ? `<g:google_product_category>${escapeXml(googleCategory(product))}</g:google_product_category>` : "",
      productType(product) ? `<g:product_type>${escapeXml(productType(product))}</g:product_type>` : "",
      "</item>",
    ].filter(Boolean).join("");
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel>${channel}${items}</channel></rss>`;
}

export function buildMetaCatalogFeed(products: readonly ProductFeedFacts[]): string {
  const projected = channelRows(products, "meta-catalog");
  const variantColumns = projected.some((row) => row.groupId) ? ["item_group_id", ...VARIANT_ATTRIBUTES] : [];
  // Meta recommends Google's category; both columns appear only when a row has a value, as the variant ones do.
  const categoryColumns = [
    ...(projected.some((row) => googleCategory(row)) ? ["google_product_category"] : []),
    ...(projected.some((row) => productType(row)) ? ["product_type"] : []),
  ];
  const columns = ["id", "retailer_id", "title", "description", "availability", "condition", "price", "link", "image_link", "additional_image_link", "brand", "gtin", "mpn", "shipping", ...categoryColumns, ...variantColumns];
  const rows = projected.map((product) => [
    product.product.id,
    product.product.id,
    product.content.title,
    product.content.description ?? "",
    availability(product, "meta-catalog"),
    "new",
    price(product),
    product.content.canonicalUrl,
    product.content.imageUrls?.[0] ?? "",
    (product.content.imageUrls ?? []).slice(1, 1 + META_ADDITIONAL_IMAGES).join(","),
    product.product.brand ?? "",
    product.product.gtin ?? "",
    product.product.mpn ?? "",
    product.shipping ?? "",
    ...categoryColumns.map((key) => key === "product_type" ? productType(product) : googleCategory(product)),
    ...variantColumns.map((key) => key === "item_group_id" ? product.groupId ?? "" : product.attributes?.get(key) ?? ""),
  ].map(csv).join(","));
  return [columns.map(csv).join(","), ...rows].join("\n") + "\n";
}

function normalizeAiProjection(projection: ProductAiProjection | undefined): ProductAiProjection | undefined {
  if (!projection) return undefined;
  const summary = projection.summary?.trim();
  const highlights = (projection.highlights ?? []).map((item) => item.trim()).filter(Boolean);
  const specsEntries = Object.entries(projection.specs ?? {})
    .map(([key, value]) => [key.trim(), String(value).trim()] as const)
    .filter(([key, value]) => key.length > 0 && value.length > 0);
  const shippingSummary = projection.shippingSummary?.trim();
  const returnPolicySummary = projection.returnPolicySummary?.trim();
  if (!summary && !highlights.length && !specsEntries.length && !shippingSummary && !returnPolicySummary) {
    return undefined;
  }
  return {
    ...(summary ? { summary } : {}),
    ...(highlights.length ? { highlights } : {}),
    ...(specsEntries.length ? { specs: Object.fromEntries(specsEntries) } : {}),
    ...(shippingSummary ? { shippingSummary } : {}),
    ...(returnPolicySummary ? { returnPolicySummary } : {}),
  };
}

function hasPricedListableMember(product: ProductFeedFacts): boolean {
  const members = product.product.variants?.members;
  if (!members?.length) return false;
  return members.some((member) => member.availability.listable && member.price !== null && member.price !== undefined);
}

function agentEligible(product: ProductFeedFacts): boolean {
  return (
    product.eligibility.length > 0 &&
    product.product.availability.listable &&
    (product.product.price !== undefined || hasPricedListableMember(product)) &&
    product.content.canonicalUrl.trim().length > 0 &&
    product.content.title.trim().length > 0
  );
}

function resolveProductFulfillment(product: ProductFeedFacts): "physical" | "digital" | undefined {
  if (product.product.fulfillment === "physical" || product.product.fulfillment === "digital") {
    return product.product.fulfillment;
  }
  const members = product.product.variants?.members ?? [];
  if (!members.length) return undefined;
  const values = new Set(members.map((member) => member.fulfillment));
  return values.size === 1 ? [...values][0] : undefined;
}

function shippingSummaryLine(shipping: StorefrontShippingQuoteInput | null | undefined): string {
  if (!shipping) return "Calculated at checkout in USD minor units (cents); digital-only orders pay 0 shipping.";
  if (shipping.mode === "free") return "Free shipping ($0.00 USD; 0 minor units).";
  const flat = shipping.amount ? `$${formatMinorUnitsAsDecimal(shipping.amount)} USD (${shipping.amount.minor} minor units)` : "flat rate";
  if (shipping.freeOver) {
    return `Flat ${flat}; free when discounted net merchandise (netMerchandise) is at least $${formatMinorUnitsAsDecimal(shipping.freeOver)} USD (>= ${shipping.freeOver.minor} minor units, inclusive, after coupon discounts). Digital-only orders pay 0 shipping.`;
  }
  return `Flat ${flat}. Digital-only orders pay 0 shipping.`;
}

export function buildAgentCatalogFeed(options: StorefrontAgentFeedOptions): AgentCatalogFeed {
  const origin = options.siteOrigin.replace(/\/+$/, "");
  const products: AgentCatalogProductEntry[] = options.products
    .filter(agentEligible)
    .map((row) => {
      const money = row.product.price;
      const aiProjection = normalizeAiProjection(row.content.aiProjection);
      const description = row.content.description?.trim();
      const fulfillment = resolveProductFulfillment(row);
      const category = row.content.standardCategory?.id.trim() && row.content.standardCategory.name.trim()
        ? row.content.standardCategory : undefined;
      const variantMembers = (row.product.variants?.members ?? [])
        .filter((member) => member.availability.listable && member.price !== null && member.price !== undefined)
        .map((member) => ({
          catalogItemId: member.catalogItemId,
          selections: member.selections,
          price: {
            currency: "USD" as const,
            minor: member.price!.minor,
            formatted: `$${formatMinorUnitsAsDecimal(member.price!)} USD`,
          },
          availability: {
            status: member.availability.status,
            sellable: member.availability.sellable,
          },
          fulfillment: member.fulfillment,
        }));
      return {
        id: row.product.id,
        sku: row.product.sku,
        title: row.content.title.trim(),
        canonicalUrl: row.content.canonicalUrl.trim(),
        ...(description ? { description } : {}),
        imageUrls: [...(row.content.imageUrls ?? [])],
        ...(money
          ? {
              price: {
                currency: "USD",
                minor: money.minor,
                formatted: `$${formatMinorUnitsAsDecimal(money)} USD`,
              },
            }
          : {}),
        availability: {
          status: row.product.availability.status,
          sellable: row.product.availability.sellable || variantMembers.some((member) => member.availability.sellable),
        },
        ...(fulfillment ? { fulfillment } : {}),
        ...(row.product.variants && variantMembers.length
          ? {
              variants: {
                productId: row.product.variants.productId,
                options: row.product.variants.options,
                members: variantMembers,
              },
            }
          : {}),
        ...(row.product.brand ? { brand: row.product.brand } : {}),
        ...(row.product.gtin ? { gtin: row.product.gtin } : {}),
        ...(row.product.mpn ? { mpn: row.product.mpn } : {}),
        ...(category ? { category: { taxonomy: category.taxonomy, version: category.version, id: category.id, name: category.name } } : {}),
        ...(aiProjection ? { aiProjection } : {}),
      };
    });

  return {
    schema: "dinkuskit.commerce.agent-catalog-feed/v1",
    storeName: options.storeName.trim(),
    siteOrigin: origin,
    ...(options.description?.trim() ? { description: options.description.trim() } : {}),
    virtualCardSizing: {
      currency: "USD",
      taxMinor: "0",
      taxPolicy: "uncollected-zero",
      shipping: options.shipping ?? null,
      formula: "subtotalMinor - couponDiscountMinor + shippingMinor + taxMinor(0) = totalMinor",
    },
    products,
    policies: [...(options.policies ?? [])],
  };
}

export function buildStorefrontLlmsTxt(options: StorefrontAgentFeedOptions): string {
  const feed = buildAgentCatalogFeed(options);
  const lines: string[] = [
    `# ${feed.storeName}`,
    "",
    `> ${feed.description ?? `${feed.storeName} storefront powered by DinkusKit Commerce on EmDash CMS.`}`,
    "",
    "## Storefront & Agent Discovery",
    `- [Full Catalog & Policy Corpus (llms-full.txt)](${feed.siteOrigin}/llms-full.txt): Complete product specs, AI projections, store policies, and checkout contract.`,
    `- [Shopping Agent & Virtual Card Guide (agents.md)](${feed.siteOrigin}/agents.md): Machine-readable guest checkout API and single-use virtual card sizing instructions.`,
    `- [Storefront Home](${feed.siteOrigin}/): Public HTML storefront.`,
    `- [Google Merchant Feed](${feed.siteOrigin}/feeds/google-merchant.xml): RSS 2.0 XML product feed.`,
    `- [Meta Catalog Feed](${feed.siteOrigin}/feeds/meta-catalog.csv): CSV product feed.`,
    "",
    `## Products (${feed.products.length})`,
  ];

  if (feed.products.length === 0) {
    lines.push("- No public products are currently listed.");
  } else {
    for (const item of feed.products) {
      const blurb = item.aiProjection?.summary ?? item.description ?? "";
      const summarySuffix = blurb ? ` — ${blurb}` : "";
      const priceLabel = item.price
        ? `${item.price.formatted} (${item.price.minor} minor units)`
        : item.variants?.members.length
          ? (() => {
              const lowest = item.variants.members.reduce((min, candidate) =>
                BigInt(candidate.price.minor) < BigInt(min.price.minor) ? candidate : min
              );
              return `from ${lowest.price.formatted} (${item.variants.members.length} variants)`;
            })()
          : "see options";
      const fulfillmentPart = item.fulfillment ? `, ${item.fulfillment}` : "";
      lines.push(
        `- [${item.title}](${item.canonicalUrl}): ${priceLabel}, ${item.availability.status}, SKU \`${item.sku}\`${fulfillmentPart}${summarySuffix}`,
      );
    }
  }

  if (feed.policies.length > 0) {
    lines.push("", "## Store Policies");
    for (const policy of feed.policies) {
      lines.push(`- [${policy.title}](${policy.url})`);
    }
  }

  lines.push(
    "",
    "## Checkout & Virtual Card Sizing",
    `- Currency: \`${feed.virtualCardSizing.currency}\` (integer minor units / cents)`,
    `- Tax: \`${feed.virtualCardSizing.taxMinor}\` minor units (\`taxPolicy: ${feed.virtualCardSizing.taxPolicy}\`)`,
    `- Shipping: ${shippingSummaryLine(feed.virtualCardSizing.shipping)}`,
    `- Formula: \`${feed.virtualCardSizing.formula}\``,
    "",
  );
  return lines.join("\n");
}

export function buildStorefrontLlmsFullTxt(options: StorefrontAgentFeedOptions): string {
  const feed = buildAgentCatalogFeed(options);
  const lines: string[] = [
    buildStorefrontLlmsTxt(options).trimEnd(),
    "",
    "---",
    "",
    "## Detailed Product Projections",
  ];

  for (const item of feed.products) {
    lines.push(
      "",
      `### ${item.title}`,
      `- Canonical URL: ${item.canonicalUrl}`,
      `- Product ID: \`${item.id}\``,
      `- SKU: \`${item.sku}\``,
    );
    if (item.price) {
      lines.push(`- Price: ${item.price.formatted} (\`minor: "${item.price.minor}"\`, \`currency: "${item.price.currency}"\`)`);
    }
    lines.push(`- Availability: \`${item.availability.status}\` (\`sellable: ${item.availability.sellable}\`)`);
    if (item.fulfillment) {
      lines.push(`- Fulfillment: \`${item.fulfillment}\``);
    }
    if (item.variants?.members.length) {
      lines.push(`- Variants (${item.variants.members.length}):`);
      for (const member of item.variants.members) {
        const sel = member.selections.map((s) => `${s.optionLabel}: ${s.valueLabel}`).join(", ");
        lines.push(
          `  - \`catalogItemId: "${member.catalogItemId}"\` (${sel || "default"}): ${member.price.formatted} (\`minor: "${member.price.minor}"\`), \`${member.availability.status}\`, \`sellable: ${member.availability.sellable}\`, \`fulfillment: "${member.fulfillment}"\``,
        );
      }
    }
    if (item.brand) lines.push(`- Brand: ${item.brand}`);
    if (item.category) lines.push(`- Category: ${item.category.name} (Shopify \`${item.category.id}\`)`);
    if (item.gtin) lines.push(`- GTIN: \`${item.gtin}\``);
    if (item.mpn) lines.push(`- MPN: \`${item.mpn}\``);
    if (item.aiProjection?.summary) {
      lines.push(`- Summary: ${item.aiProjection.summary}`);
    } else if (item.description) {
      lines.push(`- Description: ${item.description}`);
    }
    if (item.aiProjection?.highlights?.length) {
      lines.push(`- Highlights: ${item.aiProjection.highlights.join("; ")}`);
    }
    if (item.aiProjection?.specs && Object.keys(item.aiProjection.specs).length > 0) {
      const specsText = Object.entries(item.aiProjection.specs)
        .map(([key, value]) => `${key}: ${value}`)
        .join(", ");
      lines.push(`- Specs: ${specsText}`);
    }
    if (item.aiProjection?.shippingSummary) {
      lines.push(`- Shipping Note: ${item.aiProjection.shippingSummary}`);
    }
    if (item.aiProjection?.returnPolicySummary) {
      lines.push(`- Return Policy Note: ${item.aiProjection.returnPolicySummary}`);
    }
  }

  if (feed.policies.length > 0) {
    lines.push("", "---", "", "## Store Policies Corpus");
    for (const policy of feed.policies) {
      lines.push("", `### ${policy.title}`, `Canonical URL: ${policy.url}`);
      if (policy.body?.trim()) {
        lines.push("", policy.body.trim());
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

export function buildStorefrontAgentsMd(options: StorefrontAgentFeedOptions): string {
  const feed = buildAgentCatalogFeed(options);
  const pluginId = options.pluginId?.trim() || "r_gshdrqaldna3r7sn";
  const pluginBase = `${feed.siteOrigin}/_emdash/api/plugins/${pluginId}`;
  const domSelector = options.checkoutBreakdownSelector?.trim();
  const domLines = domSelector
    ? [
        "",
        "### Pre-Start Checkout DOM Estimate Attributes (`/checkout`)",
        `On the \`/checkout\` page, \`${domSelector}\` may expose pre-start **estimate** attributes in integer minor units alongside formatted USD strings (before Commerce applies coupons, free-shipping thresholds, or authoritative start pricing):`,
        "- `data-checkout-currency=\"USD\"`",
        "- `data-checkout-subtotal-minor=\"<estimated-subtotal-cents>\"`",
        "- `data-checkout-shipping-minor=\"<estimated-shipping-cents>\"`",
        "- `data-checkout-tax-minor=\"0\"`",
        "- `data-checkout-total-minor=\"<estimated-total-cents>\"`",
        "- Treat these DOM values as estimates, not card limits: a physical 5000-cent basket plus a 500-cent flat rate may show `5500` even when a 5000-cent free-shipping threshold applies at start. Use Commerce's frozen `data.checkout.pricing.finalTotal.minor` for the final card limit.",
      ]
    : [];
  return [
    `# Shopping Agent & Virtual Card Contract — ${feed.storeName}`,
    "",
    `> Canonical machine-readable operating guide for autonomous shopping agents, price comparison crawlers, and single-use virtual card issuers interacting with ${feed.storeName} (${feed.siteOrigin}).`,
    "",
    "## 1. Discovery & Structured Feeds",
    `- **Concise LLM Index**: \`GET ${feed.siteOrigin}/llms.txt\``,
    `- **Full Catalog & Policy Corpus**: \`GET ${feed.siteOrigin}/llms-full.txt\``,
    `- **Live Public Catalog JSON API**: \`GET ${pluginBase}/catalog/public\` (installed plugin runtime ID \`${pluginId}\`; paginate while \`data.cursor\` is present)`,
    `- **Single Item JSON API**: \`GET ${pluginBase}/catalog/public/item?itemId=<id>\` (or \`?pageId=<pageId>\`)`,
    `- **Google Merchant XML Feed**: \`GET ${feed.siteOrigin}/feeds/google-merchant.xml\``,
    `- **Meta Catalog CSV Feed**: \`GET ${feed.siteOrigin}/feeds/meta-catalog.csv\``,
    "",
    "## 2. Deterministic Virtual Card Sizing (`USD` Minor Units)",
    "Agents provisioning single-use virtual payment cards (Stripe Issuing, Privacy, Lithic, Ramp, or consumer agent wallets) must set the final card limit exclusively from Commerce's authoritative frozen `data.checkout.pricing.finalTotal.minor` returned by `POST .../checkout/guest/start`. Before start, catalog and shipping facts support estimates only:",
    `- **Currency**: \`${feed.virtualCardSizing.currency}\``,
    `- **Tax**: Always \`${feed.virtualCardSizing.taxMinor}\` minor units (\`tax: { currency: "USD", minor: "0" }\`). Tax is not added at payment session creation.`,
    `- **Shipping**: ${shippingSummaryLine(feed.virtualCardSizing.shipping)}`,
    `- **Exact Total Formula**: \`${feed.virtualCardSizing.formula}\``,
    ...domLines,
    "",
    "## 3. Guest Checkout API Protocol",
    "For every guest checkout call, verify HTTP status 200, the EmDash transport wrapper `success === true`, and Commerce's `data.ok === true` before reading `data`.",
    `1. **Prepare Capability**: \`POST ${pluginBase}/checkout/guest/prepare\` with an empty JSON body \`{}\` and same-origin \`Origin\` header (\`sec-fetch-site: same-origin\`). Retain the capability token string at \`data.capability.capability\` from the JSON response and send it on subsequent requests via the \`x-commerce-guest-capability\` header. Also inspect \`data.contactRequirements.requirePhoneNumber\` to determine whether \`contact.phone\` is required.`,
    `2. **Save the Cart**: \`POST ${pluginBase}/checkout/guest/cart\` with header \`x-commerce-guest-capability: <token>\`. An empty body \`{}\` reads the cart (\`data.cart\`: \`lines\`, \`version\`, \`expiresAt\`). To change it, send the whole cart with the version you read: \`{ "version": "<data.cart.version or null>", "lines": [{ catalogItemId, quantity }] }\` (for products with options, use the chosen sellable member's \`catalogItemId\` from \`variants.members\`, or \`{ productId, options: { "<option label>": "<value label>" }, quantity }\`), plus an optional idempotency \`key\`. \`CONTENTION\` means the cart changed since you read it: read it again and confirm with the shopper. Sold-out, unknown or unpriced items are refused with \`PRODUCT_UNAVAILABLE\`.`,
    `3. **Start Checkout & Freeze Pricing**: \`POST ${pluginBase}/checkout/guest/start\` with header \`x-commerce-guest-capability: <token>\`. Checkout starts from the saved cart, so send no \`lines\` (discount codes are typed on the store's own checkout page, not sent here). Send \`contact\`:`,
    "   - `email` (required)",
    "   - `phone` (required when `data.contactRequirements.requirePhoneNumber === true`)",
    "   - `billing`: required on every checkout (including digital-only orders) with `{ name, line1, line2?, city, region?, postalCode, country }` (`country` as 2-letter ISO code)",
    "   - `delivery`: required when a line has `fulfillment: \"physical\"`, with `{ name, line1, line2?, city, region?, postalCode, country }` in a shipping destination supported by the store (published in the storefront shipping policy; US delivery requires a valid 2-letter state or full state name in `region` and a 5-digit or ZIP+4 `postalCode`)",
    "   - The response `data.checkout.pricing` object contains:",
    "     - `merchandiseSubtotal: { currency: \"USD\", minor: \"...\" }`",
    "     - `couponDiscount: { currency: \"USD\", minor: \"...\" }`",
    "     - `netMerchandise: { currency: \"USD\", minor: \"...\" }`",
    "     - `shipping: { mode: \"free\" | \"flat\", charge: { currency: \"USD\", minor: \"...\" } }`",
    "     - `tax: { currency: \"USD\", minor: \"0\" }`",
    "     - `finalTotal: { currency: \"USD\", minor: \"...\" }`",
    "   - Size the virtual card to `data.checkout.pricing.finalTotal.minor` (in USD cents) and navigate to `data.checkout.redirectUrl` (when `data.checkout.state === \"pending\"` and `data.checkout.redirectUrl` is non-null; zero-total checkouts complete immediately with `data.checkout.state === \"paid\"`).",
    `4. **Poll Status / Receipt**: \`POST ${pluginBase}/checkout/guest/cart\` with header \`x-commerce-guest-capability: <token>\` and JSON body \`{}\`. A cart read also runs the payment check and returns \`data.checkout\`. Bound pending-status checks (at most 5 checks per attempt):`,
    "   - When `data.checkout.state === \"paid\"`, read `data.checkout.order` (`orderId`, `receiptId`, `lines`, `total`, `pricing`).",
    "   - When `data.checkout.state === \"recoverable-failure\"`, do not treat the attempt as released or issue a fresh purchase; preserve the active `attemptId` and existing `x-commerce-guest-capability`, stop tight polling, and recover the same attempt. An idempotent `checkout/guest/start` replay resumes that frozen purchase, not a newly priced attempt.",
    "   - When `data.checkout.state === \"released-retry\"` and `data.checkout.retryAfter === data.checkout.attemptId` (authoritative release fence), stop polling the released attempt; retain the existing `x-commerce-guest-capability` token and issue a successor `POST .../checkout/guest/start` before polling the new attempt.",
    "",
  ].join("\n");
}

export { PRODUCT_FEED_CHANNELS };
