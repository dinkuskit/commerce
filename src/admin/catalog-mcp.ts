import type { RouteHandler, SandboxedPlugin, SandboxedRouteContext } from "emdash/plugin";
import { readPublicCatalog, readPublicCatalogItem, type PublicCatalogProduct } from "../features/catalog/storefront/index.js";
import { isHex32, sha256Hex, verifyHmac } from "../shared/secret.js";
import { catalogRoot, formatClerkDollar, saveCatalogProductPrices } from "../features/catalog/kernel/index.js";
import { wholeEpochSeconds } from "../shared/clock.js";
import { storage } from "./products.js";
import { hasText, isRecord, sortedKeys } from "../shared/record.js";
import { refuseRoute } from "../shared/refuse.js";

// The Registry CLI accepts JSON Schema directly (toPluginJsonSchema), though the 1.8.0
// author type only names Zod. Keep Zod out of Commerce's prebundled worker.
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });
const array = (items: unknown) => ({ type: "array", items });
const nullable = (schema: unknown) => ({ anyOf: [schema, { type: "null" }] });
const text = { type: "string", minLength: 1, maxLength: 1024 }, bool = { type: "boolean" };
const cursor = { ...text, maxLength: 2048 };
const details = {
  id: text, price: nullable(object({ currency: { type: "string", maxLength: 8 }, minor: { type: "string", pattern: "^[0-9]{1,18}$" } })),
  onSale: bool, availability: { type: "string", maxLength: 64 }, sellable: bool,
};
const product = { ...details, name: text, sku: text };
const choice = object({ ...details, sku: nullable(text), options: array(object({ option: text, value: text })),
  fulfillment: { type: "string", enum: ["physical", "digital"] } });

const minor = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const prices = { id: text, currency: { type: "string", const: "USD" }, regularMinor: minor, saleMinor: nullable(minor) };
export const catalogMcp = { tools: {
  dinkus_catalog_list: {
    route: "list", description: "List shop products. Pass nextCursor as cursor until null. Read only.",
    input: object({ cursor }, []), output: object({ products: array(object(product)), nextCursor: nullable(cursor) }),
  },
  dinkus_catalog_show: {
    route: "show", description: "Show a shop product and choices by id from dinkus_catalog_list. Read only.",
    input: object({ id: text }), output: object({ ...product, choices: array(choice) }),
  },
  dinkus_catalog_update_price: {
    route: "update-price", destructive: true,
    description: "Admin: replace USD prices in cents (null sale ends it). Requires separate signed approval and the approved catalog revision.",
    input: object({ ...prices, expectedRevision: { ...text, pattern: "^catalog:.+" }, expires: minor, idempotencyKey: { type: "string", pattern: "^[0-9a-f]{32}$" },
      approval: { type: "string", pattern: "^[0-9a-f]{64}$" } }),
    output: object(prices),
  },
} } as unknown as SandboxedPlugin["mcp"];

function forbidden(): never { refuseRoute("FORBIDDEN", "Not authorized", 403); }
function invalid(): never { refuseRoute("INVALID_INPUT", "Invalid catalog request", 400); }
function readInput({ user, input }: SandboxedRouteContext) {
  if (!hasText(user?.id) || (user?.role !== 40 && user?.role !== 50)) forbidden();
  if (!isRecord(input)) invalid();
  return input;
}

// The same allowlist as the host tools. Never dispatch a caller-selected catalog API operation.
function summary({ price, onSale, availability: { status, sellable } }: Pick<PublicCatalogProduct, "price" | "onSale" | "availability"> | NonNullable<PublicCatalogProduct["variants"]>["members"][number]) {
  return { price: price ? { currency: price.currency, minor: price.minor } : null, onSale: onSale === true, availability: status, sellable };
}
const toProduct = (p: PublicCatalogProduct) => ({ id: p.id, name: p.name, sku: p.sku, ...summary(p) });

export const listCatalog: RouteHandler = async (route, ctx) => {
  const input = readInput(route);
  if (Object.keys(input).length && (sortedKeys(input) !== "cursor" || !hasText(input.cursor) || input.cursor.length > 2048)) invalid();
  const page = await readPublicCatalog(ctx, input.cursor as string | undefined);
  return { products: page.products.map(toProduct), nextCursor: page.cursor ?? null };
};
export const showCatalog: RouteHandler = async (route, ctx) => {
  const input = readInput(route);
  if (sortedKeys(input) !== "id" || !hasText(input.id) || input.id.length > 1024) invalid();
  const item = await readPublicCatalogItem(ctx, input.id);
  if (!item) refuseRoute("NOT_FOUND", "This store has no such product.", 404);
  return { ...toProduct(item), choices: item.variants?.members.map(m => ({
    id: m.catalogItemId, sku: m.sku ?? null, ...summary(m), fulfillment: m.fulfillment,
    options: m.selections.map(s => ({ option: s.optionLabel, value: s.valueLabel })),
  })) ?? [] };
};

const isMinor = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const dollars = (amount: number) => formatClerkDollar({ currency: "USD", minor: String(amount) });

// EmDash grants MCP access per plugin, not per tool. Even an Admin's read token
// needs a separate, short-lived approval of this exact operation. The signing
// key never travels via MCP and is independent of the payment proof key.
export const updatePrice: RouteHandler = async ({ input, user }, ctx) => {
  if (!hasText(user?.id) || user?.role !== 50) forbidden();
  if (!isRecord(input) || !isHex32(input.approval)) forbidden();
  const { id, currency, regularMinor, saleMinor, expectedRevision, expires, idempotencyKey, approval } = input;
  if (Object.keys(input).length !== 8 || typeof idempotencyKey !== "string" || !/^[0-9a-f]{32}$/.test(idempotencyKey) ||
      !hasText(id) || id !== id.trim() || id.length > 1024 ||
      currency !== "USD" || !isMinor(regularMinor) || (saleMinor !== null && (!isMinor(saleMinor) || saleMinor >= regularMinor)) ||
      typeof expectedRevision !== "string" || !/^catalog:.+/.test(expectedRevision) || expectedRevision.length > 1024) invalid();
  const now = wholeEpochSeconds();
  if (!isMinor(expires) || expires <= now || expires > now + 300) forbidden();
  if (!hasText(ctx.site?.url)) forbidden();
  const key = await ctx.settings.get("catalog_price_key");
  if (!isHex32(key)) forbidden();
  const message = ["dinkus_catalog_update_price", ctx.site.url, user.id, id, currency, regularMinor, saleMinor, expectedRevision, expires, idempotencyKey];
  if (!await verifyHmac(key, approval, JSON.stringify(message))) forbidden();
  // Use the same checked save as the product panel. Only catalog: revisions
  // reach the product-root CAS; never accept the legacy price-row fallback.
  const store = storage(ctx), digest = await sha256Hex(approval);
  try {
    const result = await saveCatalogProductPrices({ ...store, priceReceipt: { key: idempotencyKey, digest } }, { catalogItemId: id, expectedRevision,
      regular: dollars(regularMinor), sale: saleMinor === null ? "" : dollars(saleMinor) });
    if (!result.saved) invalid();
  } catch (error) {
    // Includes concurrent identical calls: only the winner wrote. A later edit is
    // never undone; return the original command result, not the current price.
    if ((error as { code?: string })?.code !== "COMMAND_CONFLICT") throw error;
    const { root } = await catalogRoot(store.catalog, id);
    if (root.catalogData?.priceReceipts?.[idempotencyKey] !== digest)
      refuseRoute("COMMAND_CONFLICT", "Product changed; reload before saving", 409);
  }
  return { id, currency, regularMinor, saleMinor };
};
