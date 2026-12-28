import type { Block, BlockResponse } from "@emdash-cms/blocks";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import type { StorageCollection } from "emdash";
import {
  loadOutOfStockListing, setOutOfStockListing, loadStorefrontPlaceholderImage, setStorefrontPlaceholderImage,
  type StorefrontOutOfStockListingRecord, type StorefrontPlaceholderImageStorage,
} from "../features/storefront-availability/kernel/index.js";
import { merchantStoreSettingsBlocks } from "../features/store-settings/kernel/index.js";
import { actionsBlock, adminAuthorized, formBlock, navigation } from "../shared/admin-blocks.js";
import { loadShippingRate, saveShippingRate } from "../features/checkout/kernel/index.js";
import { formatClerkDollar } from "../features/catalog/kernel/index.js";
import { alert, bool, button, failed, fresh, header, input as field, message, note, object, refused, submit, text, toastMessage } from "./common.js";
import { library, preview, target } from "./media.js";

function placeholderStorage(ctx: PluginContext) {
  return ctx.storage["storefront_placeholder_image"] as StorefrontPlaceholderImageStorage;
}
function listingStorage(ctx: PluginContext) {
  return ctx.storage["storefront_out_of_stock_listing"] as StorageCollection<StorefrontOutOfStockListingRecord>;
}
async function placeholderBlocks(ctx: PluginContext): Promise<Block[]> {
  const placeholder = (await loadStorefrontPlaceholderImage(placeholderStorage(ctx))).image;
  return [
    header("Placeholder image"), note("Shown for products without an image."),
    await preview(ctx, placeholder, "Placeholder image"),
    actionsBlock(
      button(placeholder ? "Change placeholder" : "Choose placeholder", "media.pick", { t: "placeholder", id: "" }),
      ...(placeholder ? [button("Remove placeholder", "media.clear", { t: "placeholder", id: "" })] : []),
    ),
  ];
}
function settingsResponse(hideOutOfStock: boolean, catalog: boolean, failure?: string): BlockResponse {
  return { blocks: [
    header("Commerce settings"), navigation(), header("Catalog"),
    ...(failure ? [alert(failure), note("Save not confirmed; choice kept.")] : []),
    formBlock(fresh("catalog-settings-"), [
      { type: "toggle", action_id: "hideOutOfStock", label: "Hide out-of-stock products", initial_value: hideOutOfStock },
      // Off empties the store's catalog feed, so the cross-store catalog drops it (agent-catalog-toggle-home-20261113).
      { type: "toggle", action_id: "catalog", label: "List my products in the DinkusKit catalog", initial_value: catalog },
    ], submit("Save", "settings.save")),
  ] };
}
const SHIPPING_FORM = "shipping-rate:";
type ShippingDraft = { failure: string; values: Record<string, unknown> };
/** The store's one shipping rate, saved in Commerce's own settings. The form names the revision it was drawn at, so a stale one saves nothing. */
async function shippingBlocks(ctx: PluginContext, draft?: ShippingDraft): Promise<Block[]> {
  const { rate, revision } = await loadShippingRate(ctx.settings), dollars = (amount?: Parameters<typeof formatClerkDollar>[0]) => amount ? formatClerkDollar(amount) : "";
  const shown = draft?.values ?? { name: rate?.name, amount: rate ? dollars(rate.amount) || "0" : "", freeOver: dollars(rate?.freeOver) };
  const typed = (key: string) => typeof shown[key] === "string" ? shown[key] : "";
  return [
    header("Shipping rate"),
    note(rate ? `${rate.name}: ${rate.amount ? "$" + dollars(rate.amount) : "free"}${rate.freeOver ? `, free over $${dollars(rate.freeOver)}` : ""}.`
      : "Not set. Shoppers cannot check out products you ship until you save a rate."),
    ...(draft ? [alert(draft.failure)] : []),
    formBlock(SHIPPING_FORM + revision, [
      field("name", "Name", typed("name")),
      field("amount", "Flat rate in US dollars (0 ships free)", typed("amount")),
      field("freeOver", "Free over this amount in US dollars (optional)", typed("freeOver")),
    ], submit("Save shipping rate", "shipping.save")),
  ];
}
export async function settings(ctx: PluginContext, route: SandboxedRouteContext, toast?: string, merchant?: BlockResponse, shipping?: ShippingDraft): Promise<BlockResponse> {
  const listing = await loadOutOfStockListing(listingStorage(ctx));
  const response = settingsResponse(listing.hideOutOfStock, !listing.offCatalog);
  return { blocks: [...response.blocks, ...await shippingBlocks(ctx, shipping), ...await placeholderBlocks(ctx),
    ...(merchant ?? await merchantStoreSettingsBlocks({ ...route, input: { type: "page_load", page: "/settings" } }, ctx)).blocks],
    ...(toast ? { toast: toastMessage("success", toast) } : {}) };
}

export async function settingsAdmin(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const input = route.input as Record<string, unknown>, act = input.action_id, type = input.type;
  let values: Record<string, unknown> = {};
  try {
    if (type === "page_load" || type === "block_action" && act === "settings") return await settings(ctx, route);
    if (type === "block_action") {
      const v = object(input.value), t = target(v);
      if (t.t !== "placeholder") throw new Error("Unknown interaction");
      if (act === "media.pick") return await library(ctx, t, typeof v.c === "string" && v.c.length <= 1024 ? v.c : undefined);
      const mediaId = act === "media.use" ? text(v.m) : null;
      await setStorefrontPlaceholderImage(placeholderStorage(ctx), { image: mediaId });
      return await settings(ctx, route, mediaId ? "Placeholder saved" : "Placeholder removed");
    }
    if (type === "form_submit") {
      values = object(input.values);
      if (act === "shipping.save") {
        if (!adminAuthorized(route, 40)) throw new Error("Unauthorized");
        const block = text(input.block_id), shown = block.slice(SHIPPING_FORM.length);
        if (!block.startsWith(SHIPPING_FORM)) throw new Error("Invalid form");
        await saveShippingRate(ctx.settings, { name: text(values.name), amount: text(values.amount), freeOver: text(values.freeOver) }, shown === "null" ? null : shown);
        return await settings(ctx, route, "Shipping rate saved");
      }
      await setOutOfStockListing(listingStorage(ctx), { hideOutOfStock: bool(values.hideOutOfStock), ..."catalog" in values && { offCatalog: !bool(values.catalog) } });
      return await settings(ctx, route, "Settings saved");
    }
    throw new Error("Unknown interaction");
  } catch (error) {
    const failure = message(error);
    if (act === "shipping.save") {
      try { return refused(failure, (await settings(ctx, route, undefined, undefined, { failure, values })).blocks); }
      catch { return failed(failure); }
    }
    if (type === "block_action" && act !== "settings") {
      try { return refused(failure, [alert(failure), ...(await settings(ctx, route)).blocks]); }
      catch { /* fallback */ }
    }
    if (type === "form_submit" && typeof values.hideOutOfStock === "boolean")
      return refused(failure, settingsResponse(values.hideOutOfStock, values.catalog !== false, failure).blocks);
    return failed(failure);
  }
}
