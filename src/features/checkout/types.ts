import type { StorageCollection } from "emdash";
import type { PaidOrderReceiver, PaidOrderStatus } from "../../handoffs/paid-order.js";
import type { FinancialEventEvidence } from "./host-proof.js";
import type { CatalogFulfillment, Money } from "../catalog/kernel/index.js";
import type { InventoryProviderBinding } from "../inventory-provider/kernel/index.js";
import type { StorefrontAvailabilityResolverStorage, ResolveStorefrontAvailabilityExecution } from "../storefront-availability/kernel/index.js";
import type {
  CheckoutContactRequirementsLoader,
  CheckoutContactSnapshot,
  NormalizedCheckoutContact,
} from "../checkout-contact/index.js";

export const CHECKOUT_FEATURE_ID = "dinkus.checkout";
export interface CartLine { catalogItemId: string; quantity: number }
/**
 * One add-on's answer, which the store's own code asked for and hands to the add-ons door (commerce-addons-door-20261124):
 * per checkout line, in Commerce's line order, the item and unit price (minor units) it saw and the amount it takes off;
 * `ship: "free"` waives shipping. `from` is the add-on's plugin id, `ref` its own reference and `codes` what the shopper typed (for Tax, its Orders note).
 * A tax answer (dinkuskit/tax ledger shared-addons-door) also names the address it priced, `to` (see `taxAddress`),
 * shipping's rate `shipRate` and every line's `rate`, each in millionths ("97500" is 9.75%).
 */
export interface AddonAnswer {
  from: string; ref?: string; codes?: readonly string[]; ship?: "free"; to?: string; shipRate?: string;
  lines: readonly { item: string; price: string; qty: number; off: string; rate?: string }[];
}
/** What an order keeps of each answer: who answered, its reference and the codes. */
export type AddonUse = Pick<AddonAnswer, "from" | "ref" | "codes">;
/** options: the frozen choices as the order page shows them ("Size: M"), one line; absent without options. */
export interface CheckoutLine extends CartLine { name: string; unitPrice: Money; options?: string }
export const CHECKOUT_VARIANT_SELECTION_SCHEMA =
  "dinkuskit.commerce.checkout-variant-selection/v1" as const;
export interface CheckoutVariantSelectionSnapshot {
  schema: typeof CHECKOUT_VARIANT_SELECTION_SCHEMA;
  productId: string;
  catalogItemId: string;
  selections: readonly {
    optionId: string;
    optionLabel: string;
    valueId: string;
    valueLabel: string;
  }[];
  fulfillment: CatalogFulfillment;
}
export const CHECKOUT_PRICING_SCHEMA = "dinkuskit.commerce.checkout-pricing/v1" as const;
export const CHECKOUT_READINESS_SCHEMA = "dinkuskit.commerce.checkout-readiness/v1" as const;

export type CheckoutReadinessResponse =
  | {
      schema: typeof CHECKOUT_READINESS_SCHEMA;
      status: "supported";
      mode: PaymentMode;
    }
  | {
      schema: typeof CHECKOUT_READINESS_SCHEMA;
      status: "unavailable";
    };

export interface CheckoutPricingLine {
  catalogItemId: string;
  quantity: number;
  unitPrice: Money;
  lineSubtotal: Money;
  discount: Money;
  netAmount: Money;
  /** The line's sales tax, on its amount after discounts; present only when a tax answer priced the checkout. */
  tax?: Money;
}
export interface CheckoutPricingSnapshot {
  schema: typeof CHECKOUT_PRICING_SCHEMA;
  merchandiseSubtotal: Money;
  couponDiscount: Money;
  netMerchandise: Money;
  shipping: {
    configurationId: string;
    revision: number;
    mode: "free" | "flat";
    charge: Money;
  };
  /** All sales tax, the lines' and shipping's; present only when a tax answer priced the checkout. */
  tax?: Money;
  finalTotal: Money;
  lines: readonly CheckoutPricingLine[];
}
export interface StockRequirement { skuId: string; quantity: number; allowBackorders: boolean }
export interface StockRequest {
  operationId: string;
  binding: InventoryProviderBinding;
  requirements: StockRequirement[];
}
/**
 * Success may name the tickets this reserve already minted, one per stock line.
 * A string "reserved" is the previous adapter and carries no ids.
 * Rejection and an unknown outcome stay strings.
 */
export type CheckoutReserveResult =
  | "reserved"
  | "rejected"
  | "unknown"
  | { readonly outcome: "reserved"; readonly ticketIds: readonly string[] };
/** Durable whole-basket operation. Never substitute a local stock ledger. */
export interface CheckoutInventoryPort {
  /** Same operation/request forever; terminal rejection has no holds and cannot later succeed. */
  reserve(request: StockRequest): Promise<CheckoutReserveResult>;
  /** Idempotent terminal fence, including an in-flight reserve. No subsequent reacquisition. */
  release(request: StockRequest): Promise<"released" | "unknown">;
}
export const CURRENT_PAYMENT_WINDOW_MIN_SECONDS = 1800;
export const CURRENT_PAYMENT_WINDOW_MAX_SECONDS = 1860;
export const LEGACY_EXACT_PAYMENT_WINDOW_SECONDS = 1800;
export const PAYMENTS_CREATE_RETRY_BOUND_HOURS = 23;
export const PAYMENTS_SAFE_PROVIDER_DELAY_SECONDS = 60;
/** Minimum remaining coupon lineage window before starting a discounted checkout (1860s max window + 300s reconciliation margin). */
export const COUPON_MIN_REMAINING_SECONDS = 2160;
export const LEGACY_ACCEPT_HOSTED_TOKEN_SECONDS = 900;
export const LEGACY_ACCEPT_HOSTED_DRAIN_MARGIN = 300;

export const CURRENT_PAYMENT_WINDOW = {
  minSeconds: CURRENT_PAYMENT_WINDOW_MIN_SECONDS,
  maxSeconds: CURRENT_PAYMENT_WINDOW_MAX_SECONDS,
} as const;

export type CurrentPaymentWindow = {
  readonly minSeconds: typeof CURRENT_PAYMENT_WINDOW_MIN_SECONDS;
  readonly maxSeconds: typeof CURRENT_PAYMENT_WINDOW_MAX_SECONDS;
};

export type PaymentWindowPolicyKind =
  | "current-bounded-1800-1860"
  | "legacy-exact-1800";

export interface PaymentWindowBounds {
  readonly kind: PaymentWindowPolicyKind;
  readonly minSeconds: number;
  readonly maxSeconds: number;
}

interface PaymentRequestBase {
  attemptId: string;
  /** Immutable server-side merchant/provider binding; never resolve to a replacement account. */
  bindingRef: string;
  lines: CheckoutLine[];
  total: Money;
  paymentMethods: readonly ["card"];
  pricing?: CheckoutPricingSnapshot;
}

/** Current Commerce construction. New attempts use only this shape. */
export interface CurrentPaymentRequest extends PaymentRequestBase {
  paymentWindow: CurrentPaymentWindow;
  paymentWindowSeconds?: never;
}

/**
 * Frozen historical originals only. Replay exactly; never rewrite to
 * `paymentWindow` on retry or restart.
 */
export interface LegacyExact1800PaymentRequest extends PaymentRequestBase {
  paymentWindowSeconds: typeof LEGACY_EXACT_PAYMENT_WINDOW_SECONDS;
  paymentWindow?: never;
  pricing?: never;
}

export type PaymentRequest = CurrentPaymentRequest | LegacyExact1800PaymentRequest;

export type PaymentRequestHandoff =
  | { kind: "current-bounded-1800-1860"; request: CurrentPaymentRequest }
  | { kind: "legacy-exact-1800"; request: LegacyExact1800PaymentRequest };
export interface PaymentSession {
  sessionId: string;
  redirectUrl: string;
  createdAt: number;
  expiresAt: number;
}
/** Test payments move no money. Live comes only from a store and Payments both set to live. */
export type PaymentMode = "test" | "live";
export type PaymentOutcome =
  | { outcome: "unknown" }
  | { outcome: "open"; attemptId: string; total: Money; session: PaymentSession }
  | { outcome: "paid"; attemptId: string; total: Money; session: PaymentSession; paymentId: string }
  | { outcome: "expired-unpaid"; attemptId: string; total: Money; session: PaymentSession }
  | { outcome: "not-created"; attemptId: string };
/** Payments owns transport/authenticity and durable processor idempotency, not orders. */
export interface CheckoutPaymentPort {
  /** Explicit version support; absent ports accept only frozen merchandise-only requests. */
  readonly pricingSchema?: typeof CHECKOUT_PRICING_SCHEMA;
  /**
   * Persist the original claim/request/deadline/idempotency key before provider
   * contact. Replay that exact tuple; never reset deadline, alter parameters,
   * send a new key, or lookup-create.
   */
  ensureSession(request: PaymentRequest): Promise<PaymentOutcome>;
  /** Authoritative lookup. Events are hints only. not-created is a terminal creation fence. */
  lookup(request: PaymentRequest): Promise<PaymentOutcome>;
}
/**
 * A store's own facts on a cart, such as an account to credit (commerce-cart-attributes-order-paid-20261123): at most 10,
 * each key 1 to 40 of a-z 0-9 _ . - and never starting `dinkus_` or `_`, each value text of at most 255 characters, the
 * whole bag at most 1,000 bytes as JSON, so the paid news fits the courier beside the largest address and add-ons. Frozen onto the attempt at checkout start and copied onto its order; never sent to Payments.
 */
export type CartAttributes = Readonly<Record<string, string>>;
interface CommerceOrderBase {
  /** The cart's attributes as checkout start froze them. */
  attributes?: CartAttributes;
  orderId: string;
  receiptId: string;
  attemptId: string;
  lines: CheckoutLine[];
  total: Money;
  pricing?: CheckoutPricingSnapshot;
  variantSelections?: readonly CheckoutVariantSelectionSnapshot[];
  /** Inventory hold ids from reserve. Absent when the adapter returned a string. */
  ticketIds?: readonly string[];
  contactSnapshot?: CheckoutContactSnapshot;
  /** When Checkout recorded the payment. Absent on orders paid before it was recorded. */
  paidAt?: string;
  /** Only "live" is a real order; test or absent is a test order. */
  mode?: PaymentMode;
  /** Payments confirmed the payment after Commerce had let the checkout go as ended and unpaid. */
  paidAfterEnd?: true;
  addons?: readonly AddonUse[];
}
export type CommerceOrder =
  | (CommerceOrderBase & { paymentId: string })
  | (CommerceOrderBase & { paymentId?: never });
export type FinancialState = "pending" | "authorized" | "paid" | "partially_refunded" | "refunded" | "voided" | "disputed" | "dispute_lost";
/** What an attempt's money adds up to, in minor units: taken, given back, and lost to disputes. `review` holds the codes an owner has to look at; empty is the normal case. */
export interface FinancialSummary { state: FinancialState; captured: number; refunded: number; lost: number; review: string[] }
/** One proven operation as it was recorded. `review` says why it does not match the lock; such an operation never counts. */
export type FinancialEffect = FinancialEventEvidence & { review?: string };
export interface CheckoutHostCapabilities {
  paymentsCancel: boolean;
  pinnedHolds: boolean;
  boundForms: boolean;
  acceptUi: boolean;
}
export type CheckoutInstrument = "stripe" | "accept_ui" | "accept_hosted";
export type CheckoutLifecyclePhase =
  | "editable"
  | "preparing"
  | "open"
  | "in_flight"
  | "cancelling"
  | "releasing"
  | "released"
  | "paid";
export type CheckoutPermittedAction =
  | "edit_cart"
  | "start_checkout"
  | "continue_payment"
  | "cancel_checkout"
  | "view_status"
  | "view_order";
export interface CheckoutPinnedHolds { couponRef?: string; stockRef?: string }
export interface CheckoutReleaseCheckpoints { coupon?: boolean; stock?: boolean }
export interface CheckoutOperationState { key: string; generation: number; leaseAt: number }
export interface CheckoutPaymentWinner { attemptId: string; orderId: string; captureOpId: string; capturedAt: string }
export interface PaidTwiceNotice {
  winnerAttemptId: string;
  winnerOrderId: string;
  duplicateAttemptId: string;
  providerOpId: string;
  amountMinor: number;
}
export interface CheckoutCouponLineageEntry { deadlineAt: number }
export interface CheckoutCancelReceipt {
  orderId: string;
  attemptId: string;
  lockVersion: number;
  generation: number;
  idempotencyKey: string;
  cartVersion: string | null;
  phase: CheckoutAttempt["phase"];
  pendingReleases: readonly ("coupon" | "stock")[];
}
export interface GuestCheckoutErrorDetail {
  attemptId?: string | null;
  cartVersion?: string | null;
  earliestVerificationAt?: number;
  retryGuidance?: string;
  retryAfterSeconds?: number;
}
export interface CheckoutAttempt {
  attemptId: string;
  cart: CartLine[];
  /** The saved cart's attributes when this attempt started. */
  attributes?: CartAttributes;
  /** Reviewed-cart fingerprint frozen with this attempt so active-attempt replay can verify the caller reviewed it. */
  reviewToken?: string;
  payment: PaymentRequest;
  stock?: StockRequest;
  phase: "reserving" | "paying" | "cancelling" | "releasing" | "released" | "paid";
  session?: PaymentSession;
  order?: CommerceOrder;
  /** Copied onto the order when payment completes. Not an order number in Inventory. */
  ticketIds?: readonly string[];
  variantSelections?: readonly CheckoutVariantSelectionSnapshot[];
  contactSnapshot?: CheckoutContactSnapshot;
  /** The store's mode when this attempt started. Payments is asked about it only while the store is in that mode, and its order records it. Absent means test. */
  paymentMode?: PaymentMode;
  /** Durable canonical reason for releasing; host support or elapsed time is never a reason. */
  paymentReleaseReason?: "never-started" | "not-created" | "expired-unpaid" | "refunded" | "cancelled-unpaid";
  /** The add-ons whose answers priced this checkout (commerce-addons-door-20261124), copied onto its order. */
  addons?: readonly AddonUse[];
  /** Every proven payment operation, keyed by its type, provider ID and amount, and what they add up to (financial.ts). */
  finance?: FinancialSummary & { effects: Readonly<Record<string, FinancialEffect>>; paidTwiceNotices?: readonly PaidTwiceNotice[] };
  startKey?: string;
  instrument?: CheckoutInstrument;
  inFlight?: true;
  hold?: string;
  holdUntil?: number;
  cancelReq?: true;
  fenced?: true;
  banned?: true;
  op?: CheckoutOperationState;
  pinnedHolds?: CheckoutPinnedHolds;
  released?: CheckoutReleaseCheckpoints;
  endedAt?: number;
}
/** One durable aggregate per trusted cart. Preserve past attempts and paid receipts. */
/**
 * The shopper's cart lives beside its checkout attempts (commerce-server-cart-20261113). `cartExpires` is
 * Unix seconds as a string, 30 days after the last change, indexed so the background check can find old carts.
 */
export interface CheckoutRecord {
  attempts: CheckoutAttempt[]; cart?: { lines: CartLine[]; key?: string }; cartExpires?: string;
  /** The store's own facts on this cart. A cart write that names none keeps them; `{}` clears them. */
  attributes?: CartAttributes;
  /** Immutable cart-level payment winner claimed by CAS on first accepted valid capture. */
  paymentWinner?: CheckoutPaymentWinner;
  /** Fixed non-sliding coupon lineage deadlines per code epoch. */
  couponLineage?: Readonly<Record<string, CheckoutCouponLineageEntry>>;
  /**
   * The left cart (store-emails-plugin-20261122): when to look (Unix seconds, indexed) and the shopper's tick. Once left,
   * `leftKey` (`<time> <cartId>`, indexed) orders the courier's `cart.left` news, `leftLink` is the cart link made for it and
   * `leftAttempt` the checkout that link was made for, whose email and items the news names.
   * `emailed` was set by 0.9.0 betas that sent the email themselves; like `leftKey`, it keeps a cart from being left twice.
   */
  remindAt?: string; news?: true; emailed?: true; leftKey?: string; leftLink?: string; leftAttempt?: string;
  /** `<time> <cartId>`, indexed: this cart's order or its money changed and Orders has yet to hear of it (financial.ts, orchestrate.ts). */
  outboxKey?: string;
}
export interface CheckoutPaymentAssociation {
  recordKind: "checkout-payment-association";
  attemptId: string;
  cartId: string;
  bindingRef: string;
}
export interface CheckoutPaymentAssociationPort {
  claim(record: CheckoutPaymentAssociation): Promise<boolean>;
  get(attemptId: string): Promise<CheckoutPaymentAssociation | null>;
}
export interface CheckoutStore {
  read(cartId: string): Promise<{ version: string; record: CheckoutRecord } | null>;
  /** Atomic insert (null version) or compare-and-set across processes. */
  compareAndSet(cartId: string, version: string | null, record: CheckoutRecord): Promise<boolean>;
  /** Conditional delete by the revision from read. Present when the storage owner can remove a row. */
  compareAndDelete?(cartId: string, version: string): Promise<boolean>;
}
export interface CheckoutExecution {
  store: CheckoutStore;
  catalog: StorefrontAvailabilityResolverStorage;
  availability: ResolveStorefrontAvailabilityExecution;
  resolveInventory(binding: InventoryProviderBinding): Promise<CheckoutInventoryPort | null>;
  paymentBindingRef: string;
  /** Frozen on each new attempt. The Payments port refuses a binding in any other mode. Absent means test. */
  paymentMode?: PaymentMode;
  resolvePayments(bindingRef: string): Promise<CheckoutPaymentPort | null>;
  /** Optional durable index, claimed before any external payment call. */
  paymentAssociations?: CheckoutPaymentAssociationPort;
  createAttemptId?: () => string;
  now?: () => number;
  loadCheckoutContactRequirements?: CheckoutContactRequirementsLoader;
  pricing?: TrustedCheckoutPricing;
  /** Orders' receiving side of the paid-order handoff, bound by the entry. */
  paidOrders?: PaidOrderReceiver;
}

export interface TrustedShippingConfiguration {
  configurationId: string;
  revision: number;
  mode: "free" | "flat";
  amount?: Money;
  /** Flat only: an order whose goods come to at least this ships free (checkout-free-shipping-over-20261027). */
  freeOver?: Money;
}

export interface TrustedCheckoutPricing {
  resolveShippingConfiguration: () => Promise<TrustedShippingConfiguration | null>;
  paymentPricingSchema?: typeof CHECKOUT_PRICING_SCHEMA;
}

export const GUEST_CHECKOUT_PROJECTION_SCHEMA =
  "dinkuskit.commerce.guest-checkout-projection/v1" as const;
export const GUEST_CAPABILITY_HEADER = "x-commerce-guest-capability";
export const GUEST_ORIGIN_HEADER = "origin";
export const GUEST_SEC_FETCH_SITE_HEADER = "sec-fetch-site";
export const GUEST_CHECKOUT_DECLARED_HEADERS = [
  GUEST_CAPABILITY_HEADER,
  GUEST_ORIGIN_HEADER,
  GUEST_SEC_FETCH_SITE_HEADER,
] as const;
export const CHECKOUT_GUEST_CAPABILITY_COLLECTION = "checkoutGuestCapabilities";
export const CHECKOUT_GUEST_CAPABILITY_SANDBOX_COLLECTION = "checkout_guest_capabilities";
export const CHECKOUT_SANDBOX_COLLECTION = "checkout_carts";

export type GuestCheckoutState =
  | "pending"
  | "paid"
  | "recoverable-failure"
  | "released-retry";

export type GuestCheckoutErrorCode =
  | "ALREADY_PAID"
  | "ATTEMPT_MISMATCH"
  | "CANCEL_IN_PROGRESS"
  | "CAPABILITY_DENIED"
  | "CHECKOUT_FROZEN"
  | "CHECKOUT_NOT_FOUND"
  | "CONTENTION"
  | "COUPON_WINDOW_TOO_SHORT"
  | "INVALID_CART"
  | "INVENTORY_UNAVAILABLE"
  | "ORIGIN_DENIED"
  | "PAYMENT_HELD"
  | "PAYMENT_IN_FLIGHT"
  | "PAYMENTS_UNAVAILABLE"
  | "PRODUCT_UNAVAILABLE"
  | "PROVIDER_UNAVAILABLE"
  | "RETRY_REQUIRED"
  | "REVIEWED_CART_MISMATCH"
  | "UNAVAILABLE";

export interface GuestCheckoutLine {
  catalogItemId: string;
  name: string;
  quantity: number;
  unitPrice: Money;
}

/** Shopper amounts only; owner configuration and redemption identities stay server-side. */
export interface GuestCheckoutPricingSummary {
  merchandiseSubtotal: Money;
  couponDiscount: Money;
  netMerchandise: Money;
  shipping: { mode: "free" | "flat"; charge: Money };
  /** Absent when no tax answer priced the order. */
  tax?: Money;
  finalTotal: Money;
}

export interface GuestCheckoutOrderSummary {
  variantSelections?: readonly CheckoutVariantSelectionSnapshot[];
  orderId: string;
  receiptId: string;
  lines: GuestCheckoutLine[];
  total: Money;
  /** The order's email, phone and addresses, for the thank-you page of the browser holding the cart key. */
  contact?: NormalizedCheckoutContact;
  pricing?: GuestCheckoutPricingSummary;
  /** Whether this paid order is a test order (`true` unless recorded in live mode). */
  test: boolean;
  /** Orders' current short number (`null` until numbered), status, carrier and tracking, read for the cart key's holder only (commerce-guest-order-status-20261115). */
  number?: PaidOrderStatus["number"];
  status?: PaidOrderStatus["status"];
  completed?: PaidOrderStatus["completed"];
}

export interface GuestCheckoutProjection {
  variantSelections?: readonly CheckoutVariantSelectionSnapshot[];
  schema: typeof GUEST_CHECKOUT_PROJECTION_SCHEMA;
  state: GuestCheckoutState;
  lifecyclePhase: CheckoutLifecyclePhase;
  attemptId: string | null;
  lines: GuestCheckoutLine[];
  total: Money | null;
  frozenTotal: Money | null;
  liveEstimateTotal: Money | null;
  permittedActions: readonly CheckoutPermittedAction[];
  pricing?: GuestCheckoutPricingSummary;
  redirectUrl: string | null;
  paymentExpiresAt?: number | null;
  earliestVerificationAt?: number | null;
  order: GuestCheckoutOrderSummary | null;
  retryAfter: string | null;
  unavailable: ({ code: GuestCheckoutErrorCode; message: string }) | null;
}

export interface GuestCapabilityPresentation {
  capabilityId: string;
  capability: string;
  retention: "json-body";
  header: typeof GUEST_CAPABILITY_HEADER;
}

export interface GuestCapabilityRecord {
  recordKind: "guest-checkout-capability";
  capabilityId: string;
  cartId: string;
  verifier: string;
  siteBinding: string;
  createdAt: string;
  /** Unix seconds as a string, indexed: the background check deletes the key after this unless its cart still lives. */
  expiresAt?: string;
  /**
   * Set on the cart email's key: the emailed address's stop key and the checkout the email was about. That key
   * lasts only while its cart lives and still holds that checkout, so a cart made again under the same id never
   * revives it.
   */
  emailHash?: string; emailAttempt?: string;
}

export interface GuestCheckoutHostOptions {
  /**
   * Host-owned trusted public site origin. Used when runtime `ctx.site.url`
   * is empty. A present public, malformed, or conflicting runtime URL cannot
   * be masked. Not read from Host, query, or body.
   */
  siteUrl?: string;
  topLevelSiteUrl?: string;
  checkoutSiteUrl?: string;
  paymentBindingRef?: string;
  paymentMode?: PaymentMode;
  capabilities?: CheckoutHostCapabilities;
  resolvePayments?: CheckoutExecution["resolvePayments"];
  paymentAssociations?: CheckoutPaymentAssociationPort;
  resolveInventory?: CheckoutExecution["resolveInventory"];
  resolveAvailabilityProvider?: ResolveStorefrontAvailabilityExecution["resolveProvider"];
  createCapabilitySecret?: () => string;
  createCartId?: () => string;
  createCapabilityId?: () => string;
  createAttemptId?: () => string;
  now?: () => number;
  loadCheckoutContactRequirements?: CheckoutContactRequirementsLoader;
  pricing?: TrustedCheckoutPricing;
}

export interface GuestCheckoutRuntime {
  carts: Pick<StorageCollection<CheckoutRecord>, "getVersioned" | "compareAndSet">;
  capabilities: Pick<
    StorageCollection<GuestCapabilityRecord>,
    "compareAndSet" | "get" | "getVersioned"
  >;
  catalog: StorefrontAvailabilityResolverStorage;
  /** Canonical trusted site origin after host resolution, when available. */
  siteUrl?: string;
  constructorSiteUrl?: string;
  runtimeSiteUrl?: string;
  topLevelSiteUrl?: string;
  checkoutSiteUrl?: string;
  paymentAssociations?: CheckoutPaymentAssociationPort;
  pricing?: TrustedCheckoutPricing;
  /** Bound by the entry from Orders; the host cannot supply it. */
  paidOrders?: PaidOrderReceiver;
  host: GuestCheckoutHostOptions;
}

export type GuestCheckoutResult =
  | {
      ok: true;
      capabilityId: string;
      capability?: GuestCapabilityPresentation;
      contactRequirements?: { requirePhoneNumber: boolean };
      checkout: GuestCheckoutProjection;
      cart?: { lines: CartLine[]; attributes?: CartAttributes; version: string | null; expiresAt: number };
      reviewToken?: string;
      /** Only the add-ons door answers this, to the store's own code: what Payments needs to open a session. */
      lock?: import("./host-services.js").CheckoutLock;
      cancel?: CheckoutCancelReceipt;
    }
  | {
      ok: false;
      error: { code: GuestCheckoutErrorCode; message: string } & GuestCheckoutErrorDetail;
    };
