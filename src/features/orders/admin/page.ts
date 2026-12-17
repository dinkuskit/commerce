import { actionsBlock, adminAuthorized, bannerBlock, pagination } from '../../../shared/admin-blocks.js';
import { utcTimestamp } from '../../../shared/clock.js';
import type { Block, BlockResponse } from '@emdash-cms/blocks/server';
import type { PluginContext, SandboxedRouteContext } from 'emdash/plugin';
import type { PaidOrder } from '../../../handoffs/paid-order.js';
import { completeOrder, correctDelivery, createPaidOrderReceiver, deliveryOf, checkOrder, numberOrders, pageOrders, walkOrders, ORDER_NUMBERS_COLLECTION, ORDERS_COLLECTION, reopenOrder, type OrderNumbers, type OrderRecord, type OrdersCollection } from '../store.js';
import { addressForm, completeForm, ordersView } from './view.js';
import { orderPackBody, type InventoryPackPort } from '../pack.js';
import { REGISTRY_BUILD } from '../../../shared/registry-build.js';

/** Host-wired services. Without a pack port, Pack reports Not packed and writes nothing. */
export interface OrdersServices {
  pack?: InventoryPackPort;
  /** Checkout's paid orders, so Orders can bring in copies it is missing. */
  paidOrders?: () => Promise<readonly PaidOrder[]>;
  /** The store's shipping countries, which a corrected address must go to. */
  shippingCountries?: () => Promise<readonly string[]>;
  /** Brings Orders and Ship up to date; absent when the store has no Ship service. */
  ship?: () => Promise<void>;
  /** Ship's label page for one order; undefined when the store has no Ship service. */
  labelPage?: (orderId: string) => Promise<string | undefined>;
}

export function ordersInteraction(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  const value = input as Record<string, unknown>;
  return value.page === '/orders' || (typeof value.action_id === 'string' && value.action_id.startsWith('orders.'));
}

// What each owner change reports once saved, or when the order moved on since the owner opened it.
const OUTCOMES: Record<string, [string, string, string, string]> = {
  save: ['Address saved', 'Orders uses the corrected address from now on.', 'Address not saved', 'Check the address and try again.'],
  complete: ['Order completed', 'The order shows Completed. Ship, when connected, emails the shopper.', 'Order not completed', 'Check the order and try again.'],
  reopen: ['Moved back to Processing', 'You can correct the address or complete the order again.', 'Order not changed', 'Check the order and try again.'],
};

/** Asks Checkout for its paid orders and keeps a copy of each one Orders lacks. */
async function bringIn(collection: OrdersCollection, services: OrdersServices, numbers?: OrderNumbers): Promise<Block[]> {
  const receiver = createPaidOrderReceiver(collection, numbers);
  let stored = 0, conflicts = 0, failed = 0;
  for (const order of await services.paidOrders!()) {
    // An order Orders cannot keep right now is counted and reported; it never hides the rest or reads as "No missing orders".
    const outcome = await receiver.receive(order).catch(() => { failed++; });
    if (outcome === 'stored') stored++;
    if (outcome === 'conflict') conflicts++;
  }
  return [
    bannerBlock('default', stored ? 'Brought in ' + stored + ' missing order' + (stored === 1 ? '' : 's') : 'No missing orders'),
    ...(conflicts ? [bannerBlock('error', conflicts + ' order' + (conflicts === 1 ? ' differs' : 's differ') + ' from Checkout', 'Orders kept its first copy.')] : []),
    ...(failed ? [bannerBlock('error', failed + ' order' + (failed === 1 ? '' : 's') + ' not brought in', 'Try again.')] : []),
  ];
}


export async function ordersBlocks(route: SandboxedRouteContext, ctx: PluginContext, services: OrdersServices = {}): Promise<BlockResponse> {
  // Staff (Editors) work orders as well as the owner (commerce-orders-staff-access-001).
  if (!adminAuthorized(route, 40)) return { blocks: [bannerBlock('error', 'Orders require an Editor or Administrator')] };
  let selected: string | undefined;
  let pack = false, form: typeof addressForm | undefined;
  let offset = 0;
  try {
    const input = route.input as Record<string, unknown>;
    const collection = ctx.storage[ORDERS_COLLECTION] as OrdersCollection;
    const numbers = ctx.storage[ORDER_NUMBERS_COLLECTION] as OrderNumbers | undefined;
    let notices: Block[] = [];
    let kind = '', saved: Awaited<ReturnType<typeof correctDelivery>> | undefined;
    let typed: Record<string, unknown> | undefined;
    const action = typeof input.action_id === 'string' ? input.action_id : '';
    // Owner changes name the order version they were opened at: orders.<kind>:<version>:<order id>.
    const change = /^orders\.(save|complete|reopen):([1-9]\d{0,8}):(.+)$/.exec(action);
    if (input.type === 'page_load' && input.page === '/orders') {}
    else if (input.type === 'block_action' && action === 'orders.import' && services.paidOrders) notices = await bringIn(collection, services, numbers);
    else if (input.type === 'block_action' && (action.startsWith('orders.address:') || action.startsWith('orders.finish:'))) {
      form = action.startsWith('orders.address:') ? addressForm : completeForm;
      selected = decodeURIComponent(action.slice(action.indexOf(':') + 1));
      if (!selected || selected.length > 1024) throw new Error('Invalid order');
    } else if (change && input.type === (change[1] === 'reopen' ? 'block_action' : 'form_submit') && (change[1] !== 'save' || services.shippingCountries)) {
      [, kind] = change;
      selected = decodeURIComponent(change[3]);
      const revision = Number(change[2]);
      if (selected.length > 1024 || (kind !== 'reopen' && (!input.values || typeof input.values !== 'object'))) throw new Error('Invalid order');
      typed = input.values as Record<string, unknown>;
      if (kind === 'save') {
        const draft = Object.fromEntries(Object.entries(typed).filter(([key, value]) => value !== '' || (key !== 'line2' && key !== 'region')));
        saved = await correctDelivery(collection, selected, revision, draft, await services.shippingCountries!());
      } else saved = kind === 'complete' ? await completeOrder(collection, selected, revision, typed, utcTimestamp()) : await reopenOrder(collection, selected, revision);
      if (saved === 'invalid') form = kind === 'save' ? addressForm : completeForm;
    }
    else if (input.type === 'block_action' && input.action_id === 'orders.list') {
      if (input.value !== undefined) {
        if (!Number.isSafeInteger(input.value) || (input.value as number) < 0) throw new Error('Invalid page');
        offset = input.value as number;
      }
    } else if (input.type === 'block_action' && typeof input.action_id === 'string' && (input.action_id.startsWith('orders.open:') || input.action_id.startsWith('orders.pack:'))) {
      pack = input.action_id.startsWith('orders.pack:');
      selected = decodeURIComponent(input.action_id.slice(12));
      if (!selected || selected.length > 1024) throw new Error('Invalid order');
    } else throw new Error('Invalid interaction');
    // Labels bought in Ship complete their orders, and Ship gets each change, when the page opens and after a saved change.
    if (input.type === 'page_load' || saved === 'saved') await services.ship?.().catch(() => {});
    // One order is read by id. The list page is not rebuilt, and Ship is not asked again here: a saved change already synced above.
    // Orders kept before numbering have no paidKey, so this visit still numbers that fixed set, oldest payment first.
    // One kept with a paidKey and no number is numbered directly alongside that set, without reading a list page.
    if (selected !== undefined) {
      let data = await collection.get(selected);
      if (!data && services.paidOrders && !notices.length && !await collection.count()) {
        await bringIn(collection, services, numbers);
        data = await collection.get(selected);
      }
      if (numbers) {
        const kept = data && data.number === undefined && data.paidKey != null ? [checkOrder({ id: selected, data })] : [];
        await walkOrders(collection, record => { kept.push(record); }, { paidKey: null });
        if (await numberOrders(collection, numbers, kept).catch(() => 0)) data = await collection.get(selected);
      }
      const record = data ? checkOrder({ id: selected, data }) : undefined;
      // A Completed order offers neither form; its address is locked until it is moved back to Processing.
      if (form && record && !record.completed && (form === completeForm || (services.shippingCountries && deliveryOf(record)))) return form(record, saved && (form === addressForm
        ? 'Fill in every required field and use a country this store ships to.'
        : 'Carrier and tracking number must each be 64 characters or fewer.'), typed);
      const view = ordersView({ status: 'available', orders: record ? [record] : [] }, selected, await services.labelPage?.(selected).catch(() => undefined));
      const [done, doneText, refused, refusedText] = OUTCOMES[kind] ?? [];
      if (saved) view.blocks.splice(2, 0, saved === 'saved'
        ? bannerBlock('default', done, doneText)
        : bannerBlock('error', refused, 'This order changed since you opened it. ' + refusedText));
      // The Registry build shows no Pack button (see view.ts), so Pack is unavailable there.
      if (!pack) return view;
      if (REGISTRY_BUILD) throw new Error('Pack unavailable');
      const order = record?.paidOrder;
      const body = await orderPackBody(order?.ticketIds);
      if (!body) throw new Error('Pack unavailable');
      // Orders stores nothing either way; Inventory's ticket state is the record.
      const outcome = services.pack ? await services.pack.pack(body) : 'not_packed';
      view.blocks.push(outcome === 'packed'
        ? { type: 'banner', variant: 'default', title: 'Packed in Inventory', description: 'Inventory packed ' + (body.type === 'stock.pack' ? 'the ticket' : 'every ticket') + ' for this order. No label was bought and nothing is marked delivered.' }
        : { type: 'banner', variant: 'error', title: 'Not packed', description: services.pack
          ? 'Inventory did not confirm Pack. The order is not marked packed; check Inventory and retry.'
          : 'Inventory Pack is not connected for this store. The order is not marked packed.' });
      return view;
    }
    let { orders, total } = await pageOrders(collection, offset);
    // Orders paid before Orders kept its own copies come over the first time the page finds none.
    if (!total && services.paidOrders && !notices.length) {
      // The first visit brings orders in quietly, but says so when one differs or could not be kept.
      notices = (await bringIn(collection, services, numbers)).slice(1);
      ({ orders, total } = await pageOrders(collection, offset));
    } else if (notices.length) ({ orders, total } = await pageOrders(collection, offset));
    // Orders kept before numbering get their numbers here, oldest payment first across all of them, whichever page
    // is open. Every one was kept before paidKey existed, so the paidKey: null read finds them all (a fixed set
    // that never grows); orders on the page are included for hosts that keep orders without numbers. A busy
    // counter leaves them for the next visit.
    if (numbers) {
      const kept = [...orders];
      await walkOrders(collection, record => { kept.push(record); }, { paidKey: null });
      if (await numberOrders(collection, numbers, kept).catch(() => 0)) ({ orders, total } = await pageOrders(collection, offset));
    }
    const response = ordersView({ status: 'available', orders });
    response.blocks.splice(1, 0, ...notices);
    if (services.paidOrders) response.blocks.push(actionsBlock({ type: 'button', label: 'Bring in missing orders', action_id: 'orders.import' }));
    pagination(response.blocks, offset, total, 'orders.list');
    return response;
  } catch { return ordersView({ status: 'unavailable' }, selected); }
}
