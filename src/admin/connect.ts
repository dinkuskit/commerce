import type { Block, BlockResponse } from "@emdash-cms/blocks";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { cancelConnect, connectState, refreshCheckoutSettings, startConnect, type ConnectState } from "../features/checkout/kernel/index.js";
import { adminAuthorized, navigation } from "../shared/admin-blocks.js";
import { isCommerceSelfHostedId } from "../shared/plugin-identity.js";
import { button, fresh, header, input, note, submit } from "./common.js";

const AGAIN = "DinkusKit.com no longer knows this store key. Press Connect again.";
/** What the owner does first, and then the button that fetches the settings again. */
const thenGet = (first: string) => first + ", then press Get checkout settings.";
const REFUSED: Record<string, string> = {
  commerce_not_set_up: thenGet("Choose shipping and test or live in Set up Commerce on DinkusKit.com"),
  payments_not_connected: thenGet("Connect Payments"),
  payments_not_set_up: thenGet("Finish setting up Payments"),
  invalid_store_key: AGAIN, site_mismatch: AGAIN,
};
const ACTIONS = ["connect", "connect.check", "connect.cancel", "connect.refresh"];

/** The DinkusKit section of Settings: Connect, the owner's Approve link, and the checkout settings fetch. */
const NAMES: Record<string, string> = { commerce: "Commerce", payments: "Payments", ship: "Ship" };
/** The connected line: the business and the DinkusKit plugins on this store when DinkusKit.com said, else the Store ID alone. */
const connectedLine = (siteId: string, shared?: { business: string; plugins: string[] }) => {
  const names = shared?.plugins.map(p => NAMES[p]) ?? [];
  return names.length ? `Connected to ${shared!.business.trim()} on DinkusKit, store ${siteId}. DinkusKit plugins on this store: ${names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names.at(-1) : names[0]}. To disconnect one, open Your stores at DinkusKit.com.`
    : `Connected to DinkusKit.com, store ${siteId}.`;
};
export function connectBlocks(state: ConnectState, admin: boolean, failure?: string, shared?: { business: string; plugins: string[] }, selfHosted = false): Block[] {
  const banner = (title: string, description: string, variant: "default" | "error" = "default"): Block => ({ type: "banner", variant, title, description });
  const actions = (...elements: object[]): Block[] => admin ? [{ type: "actions", elements } as Block] : [note("An Administrator connects Commerce on this page.")];
  const title = selfHosted ? "Commerce (self-hosted)" : "DinkusKit";
  const signInForm = (initial?: string): Block => ({ type: "form", block_id: fresh("connect-"), fields: [input("signInOrigin", "Sign-in origin", initial)], submit: submit("Connect", "connect") });
  const signInActions = (initial?: string): Block[] => admin ? [signInForm(initial)] : [note("An Administrator connects Commerce on this page.")];
  if (state.state === "pending") return [header(title), selfHosted
    ? banner("Approve at your sign-in origin", "The business owner opens this link, signs in and presses Approve. Anyone helping can send the owner the same link.")
    : banner("Approve at DinkusKit.com", "The business owner opens this link, signs in and presses Approve. Anyone helping can send the owner the same link."),
    ...(state.checked ? [note("Not approved yet.")] : []),
    ...actions({ type: "link", label: selfHosted ? "Approve at your sign-in origin" : "Approve at DinkusKit.com", target: { kind: "external", url: state.uri }, appearance: "primary" },
      button("Check", "connect.check"), button("Cancel", "connect.cancel"))];
  if (state.state === "connected") return [header(title), note(selfHosted && state.signInOrigin
    ? `Connected to ${state.signInOrigin}, store ${state.siteId}. Pinned sign-in origin: ${state.signInOrigin}.`
    : connectedLine(state.siteId, shared)),
    ...(failure ? [banner("Checkout settings not updated", failure, "error")] : []),
    ...(selfHosted ? [...actions(button("Get checkout settings", "connect.refresh")), ...signInActions(state.signInOrigin)]
      : [...actions(button("Get checkout settings", "connect.refresh"), button("Connect again", "connect"))])];
  return [header(title), state.failure || failure ? banner(selfHosted ? "Connect Commerce (self-hosted)" : "Connect Commerce", state.failure ?? failure!, "error")
    : banner(selfHosted ? "Connect Commerce (self-hosted)" : "Connect Commerce", selfHosted
      ? "Enter your HTTPS sign-in origin once, then press Connect. The business owner approves there. Commerce pins that origin; the store key goes only there."
      : "Connect this store to DinkusKit.com first, then Payments and Ship. The business owner approves at DinkusKit.com."),
  ...(selfHosted ? signInActions() : actions({ ...button("Connect", "connect"), style: "primary" }))];
}

export const connectInteraction = (input: unknown) => ((input as { type?: unknown })?.type === "block_action" || (input as { type?: unknown })?.type === "form_submit") && ACTIONS.includes((input as { action_id: string }).action_id);
const refused = (code: string | null) => code === null ? undefined : REFUSED[code] ?? "DinkusKit.com could not give checkout settings right now. Try again in a moment.";

/** Connect's buttons. Only an Administrator connects; the answer is the DinkusKit section alone, so a Connect stays within the sandbox's calls. */
export async function connectAdmin(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const admin = adminAuthorized(route), raw = route.input as { action_id: string; values?: Record<string, unknown> };
  const action = raw.action_id, signIn = raw.values && typeof raw.values === "object" ? raw.values.signInOrigin : undefined;
  const self = isCommerceSelfHostedId(ctx.plugin?.id);
  let state: ConnectState, failure: string | undefined;
  try {
    state = !admin ? await connectState(ctx) : action === "connect" ? await startConnect(ctx, self ? signIn : undefined)
      : action === "connect.cancel" ? await cancelConnect(ctx) : await connectState(ctx, action === "connect.check");
    // A finished Connect fetches the checkout settings at once, as Get checkout settings does.
    if (admin && state.state === "connected" && action !== "connect.cancel") failure = refused(await refreshCheckoutSettings(ctx, state));
  } catch {
    state = { state: "disconnected", failure: "Connect could not finish. Try again in a moment." };
  }
  return { blocks: [header("Commerce settings"), navigation(), ...connectBlocks(state, admin, failure, undefined, self)],
    ...(state.state === "connected" && !failure && action !== "connect.cancel" ? { toast: { type: "success", message: "Checkout settings are up to date" } } : {}) };
}

/** The owner's return after Approve finished Connect: the checkout settings are fetched at once, as after Check. */
export async function finishedConnect(ctx: PluginContext, state: ConnectState & { state: "connected" }, admin: boolean): Promise<BlockResponse> {
  const failure = refused(await refreshCheckoutSettings(ctx, state).catch(() => "unavailable"));
  return { blocks: [header("Commerce settings"), navigation(), ...connectBlocks(state, admin, failure, undefined, isCommerceSelfHostedId(ctx.plugin?.id))],
    ...(failure ? {} : { toast: { type: "success", message: "Checkout settings are up to date" } }) };
}
