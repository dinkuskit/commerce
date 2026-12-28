import { rememberReads } from "../features/catalog/kernel/index.js";
import type { Block, BlockResponse } from "@emdash-cms/blocks";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import type { StorageCollection } from "emdash";
import {
  CatalogError, invalidCatalogInput, createProductForPage, changeCatalogItemSku, loadCatalogProduct, editProduct,
  pageProduct, productNotFound, PRODUCT_PAGES_COLLECTION, type ProductPages,
  saveCatalogProductPrices, loadCatalogItemManualAvailability, loadCatalogItemMedia, saveCatalogItemMedia,
  admitV1CatalogPriceSaveInput, isManagedCatalogRecord, CATALOG_GALLERY_LIMIT,
  setCatalogWeights,
  addCatalogVariantOption, updateCatalogVariantLabels, normalizeIdentifierPatch,
  type CatalogStorageRecord, type CatalogPriceRecord, type CatalogManualAvailabilityRecord,
  type CatalogProductPriceForm, type CatalogProductListItem, type CatalogMediaRecord, type CatalogMediaStorage,
} from "../features/catalog/kernel/index.js";
import { loadProductFeedEligibility, setProductFeedEligibility, type ProductFeedChannel, type ProductFeedEligibilityRecord } from "../features/feeds/kernel/index.js";
import { alert, button, failed, fresh, header, input, message, note, object, radio, refused, submit, text, toastMessage, toggle } from "./common.js";
import { REGISTRY_BUILD } from "../shared/registry-build.js";
import { actionsBlock, formBlock } from "../shared/admin-blocks.js";
import { utcTimestamp } from "../shared/clock.js";
import { library, preview, target } from "./media.js";

const STOCK_OPTIONS = [
  { label: "In stock", value: "in-stock" },
  { label: "Out of stock", value: "out-of-stock" },
  { label: "On backorder", value: "on-backorder" },
];
// The catalog's unique index is named for the install's own collection: native installs keep catalogItems.
export const unique = (ctx: PluginContext) => ({ collection: "catalogItems" in ctx.storage ? "catalogItems" : "catalog_items", pluginId: ctx.plugin?.id });
export function storage(ctx: PluginContext) {
  return {
    catalog: ctx.storage["catalog_items"] as StorageCollection<CatalogStorageRecord>,
    prices: ctx.storage["catalog_prices"] as StorageCollection<CatalogPriceRecord>,
    availability: ctx.storage["catalog_manual_availability"] as StorageCollection<CatalogManualAvailabilityRecord>,
    media: ctx.storage["catalog_media"] as CatalogMediaStorage,
    pages: ctx.storage[PRODUCT_PAGES_COLLECTION] as ProductPages,
  };
}
export function feedEligibility(ctx: PluginContext) {
  return ctx.storage["product_feed_eligibility"] as StorageCollection<ProductFeedEligibilityRecord> | undefined;
}
type ProductFields = {
  regular: CatalogProductPriceForm["regular"];
  sale: CatalogProductPriceForm["sale"];
  sku?: string;
  manageStock: boolean | null;
  stockStatus: CatalogProductPriceForm["stockStatus"];
  shipBy?: string;
  feedChannels?: readonly ProductFeedChannel[];
};
type Form = Extract<Block, { type: "form" }>;
const panelForm = (fields: Form["fields"], label: string, action: string): Form =>
  formBlock(fresh("p"), fields, submit(label, action));
function manageStockNotice(managed: boolean | null): Block {
  // The Registry build never manages a product (registry-headroom-20261031), so it has the one text.
  return note("Manage stock — Coming soon" + (!REGISTRY_BUILD && managed ? ". This product stays managed." : ""));
}
const FEEDS = [["google-merchant", "Google Merchant"], ["meta-catalog", "Meta catalog"]] as const;
const feedFields = (channels?: readonly ProductFeedChannel[]): Form["fields"] => channels ?
  FEEDS.map(([channel, label]) => toggle("feed:" + channel, label, channels.includes(channel))) : [];
/** A card the owner opens with a press, as on Shopify's product form; everything inside is an ordinary block (catalog-panel-cards-20261031). */
// Stable semantic identities prevent a validation banner from moving one card's
// client-side open state onto the next card. Labels and prices may change.
const card = (id: string, label: string, blocks: Block[], open = false): Block => ({ type: "accordion", block_id: id, label, blocks, default_open: open });
/** Forms on the panel, the ones inside cards included. */
const forms = (blocks: Block[]): Form[] => blocks.flatMap(b => b.type === "form" ? [b] : b.type === "accordion" ? forms(b.blocks) : []);
/** Regular, Sale, SKU, stock status and the feed channels save together in one press (feeds-facts-consistency-060). */
function productForm(id: string, v: ProductFields, action = "save:" + id): Block {
  return panelForm([
    input("regular", "Regular", v.regular), input("sale", "Sale", v.sale),
    ...v.sku !== undefined ? [input("sku", "SKU", v.sku)] : [],
    ...v.manageStock === false ? [radio("stockStatus", "Stock status", STOCK_OPTIONS, v.stockStatus ?? undefined),
      { type: "date_input" as const, action_id: "shipBy", label: "Expected ship date" + ((v.shipBy || "z") < utcTimestamp().slice(0, 10) ? " (passed: pick a new one)" : ""),
        initial_value: v.shipBy, condition: { field: "stockStatus", eq: "on-backorder" } }] : [],
    ...feedFields(v.feedChannels),
  ], "Save", action);
}
const IDENTIFIERS = [["gtin", "GTIN"], ["mpn", "MPN"], ["brand", "Brand"]] as const;
const FULFILLMENT = [{ label: "Physical", value: "physical" }, { label: "Digital", value: "digital" }];
const label = (m: { selections: readonly { valueLabel: string }[] }) => m.selections.map(s => s.valueLabel).join(" / ");
const statusGrid = (selected: CatalogProductListItem, unpriced: boolean): Block => ({ type: "fields", fields: [
  { label: "Status", value: selected.offSale ? "Draft: publish to sell it" : unpriced ? "Published: off the shop" : "On sale" },
  { label: "SKU", value: selected.sku }, { label: "Name (page title)", value: selected.name },
] });
function shippingCard(selected: CatalogProductListItem, open: boolean): Block[] {
  const items = selected.variantProduct?.options.length
    ? selected.variantProduct.members.map(m => [m, "Weight (oz): " + label(m)] as const)
    : [[selected, "Weight (oz)"] as const];
  const fields = items.filter(([item]) => item.fulfillment === "physical").map(([item, l]) => input("w:" + item.catalogItemId, l, item.weightOz === undefined ? "" : String(item.weightOz)));
  return fields.length ? [card("shipping:" + selected.catalogItemId, "Shipping", [panelForm(fields, "Save weight", "weight:" + JSON.stringify([selected.catalogItemId, selected.revision]))], open)] : [];
}
const variantAction = (...parts: [operation: string, productId: string, ...args: unknown[]]): string => "variant:" + JSON.stringify(parts);

function variantsCard(id: string, selected: CatalogProductListItem, focus?: string): Block {
  const vp = selected.variantProduct;
  if (!vp?.options.length) return card("variants:" + id, "Variants · none", [
    note("The product is the first variant."),
    formBlock("a" + id, [input("optionLabel", "Option name", "Size"), { type: "text_input", action_id: "values", label: "Option values", placeholder: "Small, Large" }],
      submit("Add options", variantAction("add", id, crypto.randomUUID()))),
  ], focus === "add");
  return card("variants:" + id, "Variants · " + vp.members.length, [
    ...vp.members.map((m, i) => card("variant:" + m.catalogItemId, label(m) + (m.regular ? " · $" + m.regular : ""), [
      manageStockNotice(m.manageStock),
      productForm(m.catalogItemId, { ...m, regular: m.regular ?? "", sale: m.sale ?? "" }, variantAction("price", id, m.catalogItemId, m.priceRevision, m.sku)),
    ], focus === m.catalogItemId || !i && !vp.members.some(x => x.catalogItemId === focus))),
    card("options:" + id, "Edit options", [panelForm([
      ...vp.options.flatMap((o, i) => [input(i ? "option:" + o.optionId : "optionLabel", "Option: " + o.label, o.label),
        ...o.values.map(v => input("label:" + JSON.stringify([o.optionId, v.valueId]), "Value: " + v.label, v.label))]),
      ...vp.members.map(m => radio("fulfillment:" + m.catalogItemId, label(m) + " fulfillment", FULFILLMENT, m.fulfillment)),
    ], "Save options", variantAction("details", id, vp.revision))], focus === "details"),
    ...vp.options.length < 3 ? [card("add-option:" + id, "Add another option", [formBlock(fresh("o"), [
      input("optionLabel", "Option name", ["Color", "Material"][vp.options.length - 1]), input("values", "Option values"),
      ...vp.members.map(m => input("member:" + m.catalogItemId, "Value for " + label(m))),
    ], submit("Add option", variantAction("option", id, vp.revision)))], focus === "option")] : [],
    ...vp.members.length < 50 ? [card("add-variant:" + id, "Add a variant", [formBlock(fresh("m"), [
      ...vp.options.map(o => input("value:" + o.optionId, o.label)), input("sku", "SKU"),
      radio("fulfillment", "Fulfillment", FULFILLMENT, selected.fulfillment),
    ], submit("Add variant", variantAction("member", id, vp.revision, crypto.randomUUID())))], focus === "member")] : [],
  ], true);
}
/** The Product image & gallery panel (catalog-media-panel-20261027): Commerce's picture and gallery for this product. */
async function mediaView(ctx: PluginContext, id: string, toast?: string): Promise<BlockResponse> {
  const store = storage(ctx), selected = await loadCatalogProduct(store, id) ?? productNotFound();
  const name = selected.name, media = await loadCatalogItemMedia(store.media, id), act = (l: string, a: string, v?: unknown) => button(l, a, v);
  const blocks: Block[] = [header("Product image"), await preview(ctx, media.image, name), actionsBlock(
    act(media.image ? "Change image" : "Choose image", "media.pick", { t: "image", id }),
    ...media.image ? [act("Remove image", "media.clear", { t: "image", id })] : [], act("Refresh", "media.refresh"),
  ), note(`Gallery (${media.gallery.length} of ${CATALOG_GALLERY_LIMIT})`)];
  for (const [i, entry] of media.gallery.entries()) {
    blocks.push(await preview(ctx, entry, `${name} gallery image ${i + 1}`), actionsBlock(
      ...i ? [act(`Move image ${i + 1} up`, "media.up", { id, index: i, m: entry.mediaId })] : [],
      act(`Remove image ${i + 1}`, "media.remove", { id, index: i, m: entry.mediaId }),
    ));
  }
  if (media.gallery.length < CATALOG_GALLERY_LIMIT) blocks.push(actionsBlock(act("Add to gallery", "media.pick", { t: "gallery", id })));
  return { blocks, ...toast && { toast: toastMessage("success", toast) } };
}
type PriceForm = CatalogProductPriceForm & { feedChannels?: readonly ProductFeedChannel[]; sku?: string };
async function product(ctx: PluginContext, id: string, form?: PriceForm, toast?: string, focus?: string): Promise<BlockResponse> {
  const store = storage(ctx), selected = await loadCatalogProduct(store, id) ?? productNotFound();
  const dormant = await loadCatalogItemManualAvailability(store.availability, id, store.catalog);
  const status = dormant.status === "available-on-backorder" ? "on-backorder" : dormant.status;
  const feeds = feedEligibility(ctx), feedChannels = feeds ? await loadProductFeedEligibility(feeds, id, store.catalog) : undefined;
  const simple = !selected.variantProduct?.options.length, unpriced = simple ? !selected.regular : !selected.variantProduct!.members.some(m => m.regular);
  const values = { regular: selected.regular ?? "", sale: selected.sale ?? "", manageStock: selected.manageStock, stockStatus: selected.stockStatus, feedChannels, ...form };
  return { blocks: [
    statusGrid(selected, unpriced), ...unpriced ? [note(NO_PRICE)] : [], ...form?.message ? [alert(form.message)] : [],
    ...simple ? [header("Pricing & stock"), manageStockNotice(values.manageStock),
      productForm(id, { ...values, sku: form?.sku ?? selected.sku, stockStatus: values.stockStatus ?? status, shipBy: form?.shipBy ?? selected.shipBy }, "save:" + JSON.stringify([id, selected.revision]))] : [],
    variantsCard(id, selected, focus),
    ...!simple && feedChannels ? [card("feeds:" + id, "Feeds", [panelForm(feedFields(feedChannels), "Save feeds", variantAction("feeds", id, selected.revision))], focus === "feeds")] : [],
    ...shippingCard(selected, focus === "weight"),
    card("identifiers:" + id, "Identifiers", [panelForm(IDENTIFIERS.map(([k, l]) => input(k, l, selected[k] ?? "")), "Save identifiers", "ids:" + id)], focus === "ids"),
  ], ...toast && { toast: toastMessage(toast === NO_PRICE ? "info" : "success", toast) } };
}
async function saveGallery(ctx: PluginContext, id: string, edit: (gallery: string[]) => string[], toast: string): Promise<BlockResponse> {
  const store = storage(ctx);
  const current = await loadCatalogItemMedia(store.media, id);
  await saveCatalogItemMedia(store, { catalogItemId: id, gallery: edit(current.gallery.map((entry) => entry.mediaId)) });
  return mediaView(ctx, id, toast);
}
/** A value id from its label, made unique among the option's other values. */
function valueIdFor(label: string, fallback: string, taken: readonly { valueId: string }[]): string {
  const base = label.replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-|-$/g, "") || fallback;
  let id = base;
  for (let n = 2; taken.some(v => v.valueId === id); n++) id = base + "-" + n;
  return id;
}
/** Option values as typed, comma-separated: trimmed, distinct, two or more. */
function valueLabels(raw: unknown): string[] {
  const labels: string[] = [];
  for (const s of text(raw).split(",")) { const l = s.trim(); if (l && !labels.some(x => x.toLowerCase() === l.toLowerCase())) labels.push(l); }
  if (labels.length < 2) invalidCatalogInput("Give two or more values.");
  return labels;
}
/** A new variant's SKU: the product's SKU, cut on a segment boundary so the value's id fits after it and never its own SKU; the owner can change it after. */
const variantSku = (base: string, valueId: string, cut = 63): string => {
  const sku = (base.slice(0, cut - valueId.length).replace(/-+$/, "") + "-" + valueId).toUpperCase();
  return sku === base ? variantSku(base, valueId, 62) : sku;
};
// A stale page must never act on a different image than its label named.
function galleryIndex(value: unknown, mediaId: string, gallery: string[]): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) >= gallery.length) throw new Error("Invalid image");
  if (gallery[value as number] !== mediaId) invalidCatalogInput("The gallery changed. Reload.");
  return value as number;
}
/** What the panel says of a product with no Regular price, and what a Save that leaves Regular empty answers. */
const NO_PRICE = "Add a Regular price to sell it";
const command = (action: string) => /^sell:[\w-]{8,64}$/.test(action) ? action.slice(5) : crypto.randomUUID();
/** An action id's tail: a JSON list, or the bare product id an older panel sent. */
const tail = (rest: string): [string, string?] => rest.startsWith("[") ? JSON.parse(rest) : [rest];
/**
 * A page with no product opens on its price, stock and shipping form; its Save makes the product
 * (catalog-first-save-creates-20261031). The form carries its create command, so a retry after a partial
 * failure resumes the same product, and a refused Save keeps what was typed. A page read with no title asks for the
 * product's name here: with revisions, EmDash holds a saved title back from content:read until the page is published.
 */
function unlinked(untitled: boolean, values: Record<string, unknown> = {}, command: string = crypto.randomUUID()): BlockResponse {
  const v = (key: string, fallback = "") => typeof values[key] === "string" ? values[key] as string : fallback;
  return { blocks: [
    note("Save makes the product as a Draft."),
    note("Save product details here before publishing this page."),
    ...(untitled ? [note("Name the product here. Publishing uses the page title.")] : []),
    formBlock(fresh("s"), [
      ...(untitled ? [input("name", "Product name", v("name"))] : []),
      input("regular", "Regular", v("regular")),
      input("sale", "Sale", v("sale")),
      input("sku", "SKU", v("sku")),
      radio("stockStatus", "Stock status", STOCK_OPTIONS, v("stockStatus", "in-stock")),
      toggle("physical", "Physical", values.physical !== false),
      { type: "text_input", action_id: "weightOz", label: "Weight (oz)", initial_value: v("weightOz"), condition: { field: "physical", eq: true } },
    ], submit("Save", "sell:" + command)),
  ] };
}
/** A SKU from the page title, made unique with a tail from its create command so a retry asks for the same SKU. */
const skuFrom = (title: string, command: string) => (title.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40) + "-" + command.slice(0, 4)).toUpperCase().replace(/^-+/, "");
const nameFrom = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 160) : "";
/** The page's title as content:read has it, or nothing; Commerce never asks for the editor's unsaved changes. */
const pageTitle = async (ctx: PluginContext, entryId: string) => nameFrom((await ctx.content?.get("products", entryId))?.data.title);
/** Makes this page's product from the form; Commerce keeps the link, the page has no field for it (catalog-page-link-in-commerce-20261029). */
async function sell(ctx: PluginContext, entryId: string, pageName: string, values: Record<string, unknown>, command: string): Promise<BlockResponse> {
  // New products start as a Draft: off the shop until this page is published.
  // The page's title names it; the form's own name counts only while the page has none.
  const title = pageName || nameFrom(values.name);
  if (!title) invalidCatalogInput("Enter a product name.");
  const sku = text(values.sku ?? "").trim(), physical = values.physical !== false;
  // A price is written only when the form carries one (an older panel's Save sent only a SKU); the kernel checks the values.
  const made = await createProductForPage(storage(ctx), { entryId, commandId: "page:" + command, name: title, sku: sku || skuFrom(title, command),
    fulfillment: physical ? "physical" : "digital", regular: values.regular, sale: values.sale, stockStatus: values.stockStatus, weightOz: physical ? values.weightOz : undefined }, unique(ctx));
  const price = made.price;
  if (price && !price.saved) return { ...await product(ctx, made.catalogItemId, { ...price, ...(sku ? { sku } : {}) }),
    toast: toastMessage("error", price.message ?? NO_PRICE) };
  return product(ctx, made.catalogItemId, undefined, "Draft made. Publish the page to sell it.");
}
/** The product a page sells, when Commerce still has it. */
const linkedProduct = async (ctx: PluginContext, entryId: string) => {
  const linked = await pageProduct(storage(ctx).pages, entryId);
  return linked && await loadCatalogProduct(storage(ctx), linked) ? linked : null;
};
/** The product page a panel was opened on, or nothing for a call from anywhere else. */
const panelEntry = (route: SandboxedRouteContext) => route.ui?.surface === "content-editor-panel" ? route.ui.entry.id : "";
/** The Dinkus Commerce panel on a product page: that page's price, sale, SKU, variants, stock, weight and identifiers. */
export async function productPanel(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  ctx = { ...ctx, storage: rememberReads(ctx.storage).storage as typeof ctx.storage };
  const entryId = panelEntry(route);
  if (!entryId) return failed("Invalid panel");
  const input = route.input as Record<string, unknown>;
  // Until the page is read, a form that asked for a name keeps asking, so a failed read never drops what was typed.
  let untitled = nameFrom((input.values as Record<string, unknown> | undefined)?.name) !== "";
  try {
    const action = String(input.action_id ?? "");
    if (action.startsWith("sell")) {
      const title = await pageTitle(ctx, entryId);
      untitled = !title;
      return await sell(ctx, entryId, title, object(input.values ?? {}), command(action));
    }
    if (input.type === "panel_load") {
      const linked = await linkedProduct(ctx, entryId);
      return linked ? await product(ctx, linked) : unlinked(!await pageTitle(ctx, entryId));
    }
  } catch (error) {
    // A refused Save keeps what was typed, its create command and the button so the owner can retry.
    return refused(message(error), [alert(message(error)), ...unlinked(untitled, (input.values ?? {}) as Record<string, unknown>, command(String(input.action_id ?? ""))).blocks]);
  }
  return productEdit(route, ctx);
}
/** The Product image & gallery panel on a product page; its picks and changes go through productEdit like the main panel's. */
export async function productMediaPanel(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const entryId = panelEntry(route);
  if (!entryId) return failed("Invalid panel");
  try {
    const input = object(route.input);
    if (input.type !== "panel_load" && !(input.type === "block_action" && input.action_id === "media.refresh")) return productEdit(route, ctx);
    const linked = await linkedProduct(ctx, entryId);
    return linked ? await mediaView(ctx, linked) : { blocks: [note("Save the product in the Dinkus Commerce panel first."), actionsBlock(button("Refresh", "media.refresh"))] };
  } catch (error) {
    return failed(message(error));
  }
}
function prefixedFields<T>(values: Record<string, unknown>, prefix: string, read: (key: string, value: unknown) => T): T[] {
  return Object.entries(values).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => read(key.slice(prefix.length), value));
}

async function productEdit(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  let committed: { id: string; message: string } | undefined;
  let skuSaved = false;
  const saveProblem = (reason: string) => skuSaved ? "SKU saved. " + reason : reason;
  let input: Record<string, unknown> = {}, values: Record<string, unknown> = {};
  const val = (k: string) => text(values[k]), feeds = () => "feed:google-merchant" in values ? FEEDS.map(([c]) => c).filter(c => values["feed:" + c] === true) : undefined;
  const show = (id: string, toast: string | undefined, focus: string) => product(ctx, id, undefined, toast, focus);
  try {
    input = object(route.input);
    const action = text(input.action_id), store = storage(ctx), idx = unique(ctx);
    if (input.type === "block_action") {
      if (action === "open") return await product(ctx, text(input.value));
      if (action === "media.open") return await mediaView(ctx, text(input.value));
      const v = object(input.value);
      if (action === "media.pick") return await library(ctx, target(v), typeof v.c === "string" && v.c.length <= 1024 ? v.c : undefined);
      if (action === "media.use" || action === "media.clear") {
        const t = target(v), mediaId = action === "media.use" ? text(v.m) : null;
        if (t.t === "image") {
          await saveCatalogItemMedia(store, { catalogItemId: t.id, image: mediaId });
          return await mediaView(ctx, t.id, mediaId ? "Image saved" : "Image removed");
        }
        return await saveGallery(ctx, t.id, gallery => [...gallery, mediaId as string], "Added to gallery");
      }
      if (action === "media.remove" || action === "media.up") {
        const id = text(v.id), mediaId = text(v.m), rm = action === "media.remove";
        return await saveGallery(ctx, id, gallery => {
          const i = galleryIndex(v.index, mediaId, gallery);
          if (rm) return gallery.filter((_, pos) => pos !== i);
          if (i > 0) [gallery[i - 1], gallery[i]] = [gallery[i] as string, gallery[i - 1] as string];
          return gallery;
        }, rm ? "Image removed" : "Gallery reordered");
      }
    }
    if (input.type === "form_submit") {
      values = object(input.values);
      const fenceOf = (revision: unknown, sku?: string) => typeof revision === "string" ? { revision, sku } : undefined;
      const resku = async (id: string, current: string, fence?: { revision: string }) => {
        if (values.sku !== undefined && val("sku").trim().toUpperCase() !== current) {
          skuSaved = await changeCatalogItemSku(store.catalog, id, values.sku, idx, fence);
        }
      };
      if (action.startsWith("save:")) {
        const [id, revision] = tail(action.slice(5)), fence = fenceOf(revision), item = await store.catalog.get(id);
        const wasManaged = !REGISTRY_BUILD && isManagedCatalogRecord(item);
        const payload: Record<string, unknown> = { catalogItemId: id, regular: val("regular"), sale: val("sale"), ...Object.hasOwn(values, "manageStock") && { manageStock: values.manageStock } };
        if (!wasManaged && values.stockStatus !== undefined) payload.stockStatus = val("stockStatus"), payload.shipBy = values.shipBy;
        const channels = feeds();
        if (channels) payload.feedChannels = channels;
        await resku(id, (item as { sku?: string } | null)?.sku ?? "", fence);
        payload.expectedRevision = fence?.revision ?? revision;
        const saved = await saveCatalogProductPrices(store, admitV1CatalogPriceSaveInput(payload, wasManaged));
        if (saved.saved) committed = { id, message: saved.regular ? "Product saved" : NO_PRICE };
        const feedback = !saved.saved && skuSaved ? saveProblem(saved.message ?? NO_PRICE) : saved.message;
        return { ...await product(ctx, id, { ...saved, ...values.sku !== undefined && { sku: val("sku") }, message: feedback, ...!saved.saved && channels && { feedChannels: channels } }),
          toast: toastMessage(!saved.saved ? "error" : saved.regular ? "success" : "info", feedback ?? (saved.regular ? "Product saved" : NO_PRICE)) };
      }
      if (action.startsWith("ids:")) {
        const id = action.slice(4), typed = normalizeIdentifierPatch(Object.fromEntries(IDENTIFIERS.map(([key]) => [key, val(key)])));
        await editProduct(store.catalog, id, ({ gtin: _g, mpn: _m, brand: _b, ...item }) => ({ ...item, ...Object.fromEntries(Object.entries(typed).filter(([, value]) => value)) }));
        return await show(id, "Identifiers saved", "ids");
      }
      if (action.startsWith("weight:")) {
        const [id, expectedRevision] = tail(action.slice(7));
        await setCatalogWeights(store.catalog, id, prefixedFields(values, "w:", (k, v) => [k, v] as const), expectedRevision);
        committed = { id, message: "Weight saved" };
        return await show(id, "Weight saved", "weight");
      }
      if (action.startsWith("variant:")) {
        const [operation, id, ...args] = JSON.parse(action.slice(8)), selected = await loadCatalogProduct(store, id) ?? productNotFound();
        const vp = selected.variantProduct, optionId = () => valueIdFor(val("optionLabel").toLowerCase(), "option" + (vp?.options.length ?? 0), []);
        if (operation === "add") {
          const f = selected.fulfillment, taken: { valueId: string }[] = [];
          await addCatalogVariantOption(store, { productId: id, optionId: optionId(), optionLabel: val("optionLabel"), values: valueLabels(values.values).map((l, i) => {
            const valueId = valueIdFor(l.toLowerCase(), "v" + i, taken);
            taken.push({ valueId });
            return { valueId, label: l, member: i ? { commandId: args[0] + "-" + i, name: selected.name, sku: variantSku(selected.sku, valueId), fulfillment: f } : { catalogItemId: id, fulfillment: f } };
          }) }, idx);
        } else if (operation === "option") {
          const byLabel = new Map<string, { valueId: string; label: string }>();
          const ensure = (rawLabel: unknown) => {
            const l = text(rawLabel), k = l.toLowerCase();
            if (!byLabel.has(k)) byLabel.set(k, { valueId: valueIdFor(k, "v", [...byLabel.values()]), label: l });
            return byLabel.get(k)!.valueId;
          };
          for (const l of valueLabels(values.values)) ensure(l);
          const members = (vp?.members ?? []).map(m => ({ catalogItemId: m.catalogItemId, valueId: ensure(values["member:" + m.catalogItemId]), fulfillment: m.fulfillment }));
          await addCatalogVariantOption(store, {
            productId: id, expectedRevision: args[0], optionId: optionId(), optionLabel: val("optionLabel"),
            values: [...byLabel.values()], members,
          }, idx);
        } else if (operation === "member") {
          await addCatalogVariantOption(store, {
            productId: id, expectedRevision: args[0], commandId: args[1], name: selected.name, sku: val("sku"), fulfillment: values.fulfillment as never,
            selections: (vp?.options ?? []).map((o, i) => {
              const l = val("value:" + o.optionId), k = l.toLowerCase(), found = o.values.find(v => v.label.toLowerCase() === k || v.valueId === l);
              return found ? { optionId: o.optionId, valueId: found.valueId } : { optionId: o.optionId, valueId: valueIdFor(k, "v" + i, o.values), label: l };
            }),
          }, idx);
        } else if (operation === "price") {
          const member = vp?.members.find(m => m.catalogItemId === args[0]) ?? productNotFound();
          const shown = args[2] ?? member.sku, fence = fenceOf(args[1], shown);
          await resku(args[0], shown, fence);
          const saved = await saveCatalogProductPrices(store, { catalogItemId: args[0], expectedRevision: fence?.revision ?? args[1], regular: val("regular"), sale: val("sale"),
            ...!member.manageStock && values.stockStatus !== undefined && { stockStatus: val("stockStatus"), shipBy: values.shipBy as string } });
          if (!saved.saved) throw Object.assign(new CatalogError("INVALID_INPUT", saved.message ?? NO_PRICE), { fresh: true });
          committed = { id, message: saved.regular ? "Changes saved" : NO_PRICE };
          if (!saved.regular) return await show(id, NO_PRICE, args[0]);
        } else if (operation === "details") await updateCatalogVariantLabels(store, {
          productId: id, expectedRevision: args[0], ...values.optionLabel !== undefined && { optionLabel: val("optionLabel") },
          options: prefixedFields(values, "option:", (optionId, v) => ({ optionId, label: text(v) })),
          values: prefixedFields(values, "label:", (key, v) => {
            if (!key.startsWith("[")) return { valueId: key, label: text(v) };
            const [optionId, valueId] = JSON.parse(key);
            return { optionId, valueId, label: text(v) };
          }),
          members: prefixedFields(values, "fulfillment:", (catalogItemId, v) => ({ catalogItemId, fulfillment: v as never })),
        });
        else if (operation === "feeds") {
          await setProductFeedEligibility(feedEligibility(ctx)!, store.catalog, { catalogItemId: id, channels: feeds()! }, args[0]);
          committed = { id, message: "Changes saved" };
        }
        else throw new Error("Unknown action");
        return await show(id, "Changes saved", operation === "price" ? args[0] : operation);
      }
    }
    throw new Error("Unknown action");
  } catch (error) {
    if (committed) return { toast: toastMessage(committed.message === NO_PRICE ? "info" : "success", committed.message),
      blocks: [note("Saved. Reload the product."), actionsBlock(button("Reload product", "open", committed.id))] };
    const failure = saveProblem(message(error)), sent = String(input.action_id);
    if (error instanceof CatalogError && error.code === "SAVE_OUTCOME_UNKNOWN") return { toast: toastMessage("info", failure), blocks: [note(failure)] };
    if (input.type === "block_action" && /^media\.(use|clear|remove|up)$/.test(sent)) {
      const v = input.value as { id?: unknown } | null;
      try { const back = typeof v?.id === "string" && v.id ? await mediaView(ctx, v.id) : null; if (back) return refused(failure, [alert(failure), ...back.blocks]); } catch { /* fallback */ }
    }
    if (input.type === "form_submit" && typeof input.action_id === "string" && /^(variant|weight|save|ids):/.test(sent)) {
      try {
        const named = (a: string): string[] => a.startsWith("variant:") ? JSON.parse(a.slice(8)) : [a.split(":")[0], tail(a.replace(/^\w+:/, ""))[0]];
        const [op, target, member] = named(sent), back = await show(target, undefined, op === "price" ? member : op);
        for (const block of forms(back.blocks)) {
          const [o, , m] = named(block.submit.action_id);
          if (o !== op || op === "price" && m !== member) continue;
          if (!(error as { fresh?: true } | null)?.fresh) block.submit.action_id = sent;
          for (const field of block.fields) if (Object.hasOwn(values, field.action_id)) Object.assign(field, { initial_value: values[field.action_id] });
        }
        return refused(failure, [alert(failure), ...back.blocks]);
      } catch { /* fallback */ }
    }
    const { regular, sale, sku } = values;
    if (sent.startsWith("save:") && typeof regular === "string" && typeof sale === "string")
      return refused(failure, [alert(failure), productForm(sent.slice(5), { regular, sale, ...typeof sku === "string" && { sku }, manageStock: null, stockStatus: null, feedChannels: feeds() })]);
    return failed(failure);
  }
}
