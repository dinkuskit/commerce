import { actionsBlock, bannerBlock, fields, formBlock, header, note } from '../../../shared/admin-blocks.js';
import type { Block, BlockResponse } from '@emdash-cms/blocks/server';
import type { PaidOrder } from '../../../handoffs/paid-order.js';
import { MAX_TRACKING_UPDATES, billingMatchesDelivery, billingOf, deliveryOf, orderContact, stopped, type OrderRecord } from '../store.js';
import { lineOptions } from '../../../shared/line-text.js';
import { isValidUsPostalCode, type CheckoutDeliveryAddress } from '../../checkout-contact/index.js';
import { REGISTRY_BUILD } from '../../../shared/registry-build.js';
import type { Money } from '../../catalog/kernel/index.js';
import { normalizeMoney } from '../../catalog/kernel/index.js';

/** Read-only projection. The authenticated controller owns loading and authorization. */
export type OrdersInspection = { status: 'available'; orders: readonly OrderRecord[] } | { status: 'unavailable' };
function amount(value: Money | bigint): string {
  const minor = typeof value === 'bigint' ? value : BigInt(normalizeMoney(value).minor);
  return '$' + (minor / 100n).toLocaleString('en-US') + '.' + String(minor % 100n).padStart(2, '0');
}
/** Order times read in UTC until stores record a time zone. */
function when(at: string): string {
  return new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';
}
/** An address as the lines on a parcel, one wrapping section each. */
function lines(a: CheckoutDeliveryAddress): Block[] {
  return [a.name, [a.line1, a.line2].filter(Boolean).join(', '), a.city + ', ' + [a.region, a.postalCode].filter(Boolean).join(' '), a.country]
    .map(text);
}
function text(value: string): Block {
  return { type: 'section', text: value };
}
/** The money's state in words once some of it went back or is disputed. */
function payment({ paidOrder: order, finance }: OrderRecord): string {
  if (finance && !['pending', 'authorized', 'paid'].includes(finance.state)) return finance.state[0]!.toUpperCase() + finance.state.slice(1).replace('_', ' ');
  if (order.paymentId) return 'Paid';
  return normalizeMoney(order.total).minor === '0' ? 'Nothing to pay' : 'Payment not recorded';
}
// Keep repeated Block Kit wire keys in one place: this view ships in the backend.
const btn = (label: string, action_id: string, extra?: Record<string, unknown>) => ({ type: 'button' as const, label, action_id, ...extra });
function action(label: string, action_id: string): Block {
  return actionsBlock(btn(label, action_id) as never);
}
function unavailable(title: string, description: string): Block {
  return bannerBlock('error', title, description);
}
/** People read the short number; orders kept before numbering show their ID until the page numbers them. Only live orders are real. */
function label(record: OrderRecord): string {
  return (record.number === undefined ? record.paidOrder.orderId : '#' + record.number) + (record.paidOrder.mode === 'live' ? '' : ' (TEST)');
}
/** Processing until the order ships; Completed means shipped, never delivered. */
function status(record: OrderRecord): string {
  return record.completed ? 'Completed' : 'Processing';
}
/** An owner form for one order, bound to the version it was opened at so a stale save changes nothing. */
function orderForm(
  record: OrderRecord, title: string, failure: string | undefined, refused: string,
  fields: [string, string, string?][], submit: string, verb: string,
  extraFields: Parameters<typeof formBlock>[1] = [], extraBlocks: Block[] = [],
): BlockResponse {
  const id = encodeURIComponent(record.paidOrder.orderId);
  return { blocks: [header('Orders'), action('Back to order', 'orders.open:' + id), header(title + ' ' + label(record)),
    ...(failure ? [unavailable(refused, failure)] : []), ...extraBlocks,
    formBlock('order-' + verb + '-' + crypto.randomUUID(),
      [...fields.map(([action_id, label, initial_value]) => ({ type: 'text_input' as const, action_id, label, initial_value })), ...extraFields],
      { label: submit, action_id: 'orders.' + verb + ':' + (record.revision ?? 1) + ':' + id })] };
}
const ADDRESS_LABELS = { name: 'Name', line1: 'Address line 1', line2: 'Address line 2', city: 'City', region: 'State or region', postalCode: 'ZIP or postal code', country: 'Country code' };
/** The owner's address correction form, filled with the current address. */
export function addressForm(record: OrderRecord, failure?: string, typed?: Record<string, unknown>): BlockResponse {
  const a = (typed ?? deliveryOf(record)) as Record<string, unknown>;
  const badUsZip = failure && typeof a.country === 'string' && a.country.trim().toUpperCase() === 'US' &&
    !isValidUsPostalCode(typeof a.postalCode === 'string' ? a.postalCode : undefined);
  return orderForm(record, 'Correct the address for', badUsZip ? 'Use a 5-digit ZIP or ZIP+4 for US delivery.' : failure, 'Address not saved',
    Object.entries(ADDRESS_LABELS).map(([key, name]) => [key, name, String(a[key] ?? '')]), 'Save address', 'save');
}
/** Completing by hand: carrier and tracking number are optional. */
export function completeForm(record: OrderRecord, failure?: string, typed?: Record<string, unknown>): BlockResponse {
  const recomplete = record.notified !== undefined, atCap = (record.trackSeq ?? 0) >= MAX_TRACKING_UPDATES;
  return orderForm(record, 'Complete', failure, 'Order not completed', [['carrier', 'Carrier (optional)', String(typed?.carrier ?? '')],
    ['tracking', 'Tracking number (optional)', String(typed?.tracking ?? '')]], 'Complete order', 'complete',
    recomplete && !atCap ? [{ type: 'toggle', action_id: 'notifyCustomer', label: 'Email updated tracking to customer',
      description: 'Only sent if tracking has changed', initial_value: typeof typed?.notifyCustomer === 'boolean' ? typed.notifyCustomer : true }] : [],
    recomplete && atCap ? [note('Tracking update limit (5) reached; no tracking email will be sent.')] : []);
}
const notRecorded = 'Not recorded';
/** The Tax plugin's add-on name (dinkuskit/tax); its codes are notes such as "by-ZIP,-check-address", shown on the Sales tax row. */
const TAX = 'dinkus-tax';
const back = action('Back to orders', 'orders.list');
/** Selection is the exact canonical order ID, never a row offset or payment ID. */
export function ordersView(input: OrdersInspection, selectedOrderId?: string): BlockResponse {
  const blocks: Block[] = [header('Orders')];
  if (selectedOrderId !== undefined) blocks.push(back);
  if (input.status === 'unavailable') return { blocks: [...blocks, unavailable('Orders unavailable', 'Order records could not be loaded. Try again.')] };
  try {
    if (selectedOrderId === undefined) {
      if (!input.orders.length) blocks.push({ type: 'section', text: 'No orders recorded yet.' });
      for (const record of input.orders) blocks.push(
        fields('Order', label(record), 'Total', amount(record.paidOrder.total), 'Payment', payment(record), 'Status', status(record)),
        action('Inspect ' + label(record), 'orders.open:' + encodeURIComponent(record.paidOrder.orderId)),
        { type: 'divider' },
      );
      return { blocks };
    }
    const matches = input.orders.filter(record => record.paidOrder.orderId === selectedOrderId);
    if (matches.length !== 1) return { blocks: [...blocks, unavailable('Order unavailable', 'The selected order could not be identified.')] };
    const record = matches[0], order = record.paidOrder, done = record.completed, contact = orderContact(order), billing = billingOf(record), ship = deliveryOf(record);
    const id = encodeURIComponent(order.orderId), version = (record.revision ?? 1) + ':' + id, pricing = order.pricing;
    // The codes shoppers typed (0), or Tax's notes (1): 0 and 1 compare loosely with false and true, a few bytes under the cap.
    const codes = (tax: unknown) => (order.addons ?? []).flatMap(addon => addon.from == TAX == tax && addon.codes || []);
    // Who and where first (like WooCommerce's order screen), then what to pack and the action that finishes it.
    const shipToColumn: Block[] = [header('Ship to'), ...(ship ? lines(ship) : [text('No ship-to address')]),
      ...(record.delivery ? [note('Corrected after checkout')] : []),
      // A Completed order's address is locked; moving it back to Processing unlocks it.
      ...(ship && !done ? [action('Correct address', 'orders.address:' + id)] : [])];
    const count = order.lines.reduce((sum, line) => sum + line.quantity, 0);
    blocks.push(header('Order ' + label(record)), note([order.paidAt ? 'Paid ' + when(order.paidAt) : 'Paid', status(record)].join(' · ')),
    ...(order.mode === 'live' ? [] : [bannerBlock('alert', 'Test order', 'No money moved. Postage is never bought for a test order.')]),
    ...(order.paidAfterEnd ? [bannerBlock('alert', 'Paid after checkout ended', 'Check you can still fill it, or refund it by hand.')] : []),
    ...(record.finance?.review.length ? [bannerBlock('error', 'Check this payment', 'Look at it with your payment provider before you ship: ' + record.finance.review.join(', ').toLowerCase().replace(/_/g, ' ') + '.')] : []),
    // Two columns, not three: EmDash's columns never stack, and three crush addresses on a phone.
    { type: 'columns', columns: [shipToColumn,
      [header('Customer'), text(contact?.email ?? 'No email'), text(contact?.phone ?? 'No phone'),
        // Orders paid before billing was recorded have none.
        header('Bill to'), ...(billingMatchesDelivery(record) ? [text('Same as ship-to')] : billing ? lines(billing) : [text(notRecorded)])]] },
    { type: 'divider' },
    done
      ? { type: 'section', text: ['Shipped ' + when(done.at), done.carrier, done.tracking].filter(Boolean).join(' · '),
        accessory: btn('Move back to Processing', 'orders.reopen:' + version, {
          confirm: { title: 'Move back to Processing?', text: 'Its carrier, tracking number and completion time are cleared.', confirm: 'Move back', deny: 'Cancel' } }) }
      : { type: 'section', text: count + (count === 1 ? ' item' : ' items') +
          (stopped(record) ? ' · Payment ' + payment(record).toLowerCase() : ' ready to ship'),
        accessory: btn('Complete order', 'orders.finish:' + id, { style: 'primary' }) });
    // Pack asks Inventory to pack the tickets reserve minted; it never marks the order packed here.
    // Reserve mints tickets only through an Inventory provider, which the Registry build never has.
    if (!REGISTRY_BUILD && order.ticketIds?.length) blocks.push(action('Pack', 'orders.pack:' + id));
    const cols = (pairs: [string, string][]) => pairs.map(([key, label]) => ({ key, label }));
    blocks.push({ type: 'table', page_action_id: 'orders.items', columns: cols([['item', 'Item'], ['options', 'Options'], ['price', 'Price'], ['quantity', 'Qty'], ['total', 'Total']]),
      rows: order.lines.map(l => ({ item: l.name, price: amount(l.unitPrice), quantity: '× ' + l.quantity,
        options: lineOptions(order, l.catalogItemId), total: amount(BigInt(normalizeMoney(l.unitPrice).minor) * BigInt(l.quantity)) })) } as Block,
    { type: 'table', page_action_id: 'orders.items', columns: cols([['name', payment(record)], ['value', 'Amount']]),
      rows: [...pricing ? [['Items subtotal', amount(pricing.merchandiseSubtotal)],
        ...+pricing.couponDiscount.minor ? [[('Discount ' + codes(0).join(', ')).trim(), '−' + amount(pricing.couponDiscount)]] : [],
        ['Shipping', amount(pricing.shipping.charge)], ...pricing.tax ? [[['Sales tax', ...codes(1)].join(' · ').replace(/-/g, ' '), amount(pricing.tax)]] : []] : [],
        ['Order total', amount(order.total)], ...record.finance?.refunded ? [['Refunded', '−' + amount(BigInt(record.finance.refunded))]] : []].map(([name, value]) => ({ name, value })) } as Block,
    { type: 'accordion', label: 'Order record', blocks: [
      ['Order ID', order.orderId], ['Version', record.revision ?? 1], ['Receipt', order.receiptId],
      ['Checkout attempt', order.attemptId], ['Provider payment', order.paymentId ?? notRecorded],
      ...order.lines.map(l => [l.name, l.catalogItemId]),
    ].map(([k, v]) => text(k + ': ' + v)) } as Block);
    return { blocks };
  } catch {
    return { blocks: [header('Orders'), back, unavailable('Orders unavailable', 'Recorded amounts could not be displayed safely.')] };
  }
}
