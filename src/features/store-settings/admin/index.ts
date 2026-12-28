import { isRecord } from "../../../shared/record.js";
import { actionsBlock, formBlock, header, note } from "../../../shared/admin-blocks.js";
import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";

import { assertCurrentMerchantStoreSettings, loadMerchantStoreSettings, saveMerchantStoreSettings } from "../operations.js";
import { merchantStoreSettingsAuthorized } from "../authorization.js";
import { invalidStoreSettings, StoreSettingsError, type MerchantStoreSettings } from "../types.js";
import { DEFAULT_SETTINGS } from "../normalize.js";

const ACTION = "merchant-store-settings.save";
const BLOCK_PREFIX = "merchant-store-settings:";

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) invalidStoreSettings("invalid admin interaction");
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 4096) invalidStoreSettings(`${field} is invalid`);
  return value;
}

function list(value: unknown, field: string): string[] {
  const source = text(value, field);
  return source.split(/[,\s]+/).map((entry) => entry.trim()).filter(Boolean);
}

function revisionFrom(input: Record<string, unknown>): string | null {
  const blockId = typeof input.block_id === "string" ? input.block_id : "";
  if (!blockId.startsWith(BLOCK_PREFIX)) invalidStoreSettings("missing settings revision");
  const encoded = blockId.slice(BLOCK_PREFIX.length);
  return encoded === "null" ? null : encoded;
}

function valuesFor(settings: MerchantStoreSettings): Record<string, unknown> {
  return {
    storeCountry: settings.storeCountry ?? "",
    shippingCountries: settings.shippingCountries.join(", "),
    requirePhoneNumber: settings.requirePhoneNumber,
  };
}

export function merchantStoreSettingsInteraction(input: unknown): boolean {
  if (!isRecord(input)) return false;
  const action = (input as Record<string, unknown>).action_id;
  return action === ACTION || action === "merchant-store-settings";
}

function response(settings: MerchantStoreSettings, revision: string | null, notice?: { title: string; variant: "default" | "error" }, draft?: Record<string, unknown>): BlockResponse {
  const v = draft ?? valuesFor(settings);
  return { blocks: [
    header("Merchant store settings"),
    note("Checkout refuses a physical delivery outside your shipping destinations."),
    note(settings.storeCountry === null ? "Choose your store country first; blank destinations then default to it." : "A blank list means no enabled destinations."),
    ...notice ? [{ type: "banner" as const, title: notice.title, variant: notice.variant }] : [],
    formBlock(`${BLOCK_PREFIX}${revision ?? "null"}`, [
      { type: "text_input", action_id: "storeCountry", label: "Store country (ISO alpha-2 code)", placeholder: "e.g. CA", initial_value: String(v.storeCountry ?? "") },
      { type: "text_input", action_id: "shippingCountries", label: "Allowed physical shipping destinations (comma-separated codes)", initial_value: String(v.shippingCountries ?? "") },
      { type: "toggle", action_id: "requirePhoneNumber", label: "Require a phone number", description: "Require customers to include a phone number at checkout.", initial_value: v.requirePhoneNumber === true },
    ], { label: "Save merchant settings", action_id: ACTION }),
  ] };
}

export async function merchantStoreSettingsBlocks(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  if (!merchantStoreSettingsAuthorized(route)) throw new StoreSettingsError("UNAUTHORIZED", "Merchant store settings require an authenticated editor admin");
  const input = object(route.input);
  if (input.type === "page_load" || input.action_id === "merchant-store-settings") {
    const loaded = await loadMerchantStoreSettings(ctx.settings);
    return response(loaded.settings, loaded.revision);
  }
  if (input.type !== "form_submit" || input.action_id !== ACTION) invalidStoreSettings("unknown merchant settings interaction");
  const draft = object(input.values), revision = revisionFrom(input);
  const errNotice = (e: StoreSettingsError) => ({ title: e.message, variant: "error" as const });
  let current;
  try { current = await loadMerchantStoreSettings(ctx.settings); }
  catch (error) {
    if (!(error instanceof StoreSettingsError)) throw error;
    return response(DEFAULT_SETTINGS, revision, errNotice(error), draft);
  }
  try {
    assertCurrentMerchantStoreSettings(current.revision === revision);
    const countryValue = text(draft.storeCountry, "storeCountry").trim(), first = current.settings.storeCountry === null;
    if (!countryValue && !first) invalidStoreSettings("Store country is required");
    const shipping = list(draft.shippingCountries, "shippingCountries");
    const saved = await saveMerchantStoreSettings(ctx.settings, {
      ...countryValue && { storeCountry: countryValue }, ...(!first || shipping.length) && { shippingCountries: shipping },
      requirePhoneNumber: draft.requirePhoneNumber, expectedRevision: revision,
    });
    return response(saved.settings, saved.revision, { title: "Merchant settings saved", variant: "default" });
  } catch (error) {
    if (!(error instanceof StoreSettingsError)) throw error;
    const failed = response(current.settings, revision, errNotice(error), draft);
    if (error.code === "CONFLICT") failed.blocks.push(actionsBlock({ type: "button", label: "Reload saved settings", action_id: "merchant-store-settings" }));
    return failed;
  }
}
