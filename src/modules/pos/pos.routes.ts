import { Router } from "express";
import { randomBytes } from "node:crypto";
import { Prisma, type PosOrderStatus } from "@prisma/client";
import { z } from "zod";

import { requireModule, requirePermission, hasPermission } from "../../middleware/tenantContext.js";
import { prisma } from "../../lib/prisma.js";
import { computeOrderFinancials } from "../../lib/orderTotals.js";
import { nextTransactionNo } from "../../lib/sequence.js";
import { resolveEffectiveLocation, employeeLocationId, employeeLocationIds } from "../../lib/location.js";
import { recordStockMovement, InsufficientStockError } from "../../lib/stockLedger.js";
import { recordMenuLedger, menuLedgerLinesFromItems } from "../../lib/menuLedger.js";
import { mergeDuplicateOrderLines } from "../../lib/orderLines.js";
import { computeStockRequirements, addonStockInclude, addonStockSelect, serviceStockSelect, serviceVariantStockSelect, variantStockInclude, variantStockSelect, type OrderItemForStock } from "../../lib/stockRequirements.js";
import { DispatchError, dispatchRequired, employeeName, orderDispatchInfo, sellsWithoutStock, supplyingStoreId, untrackedProductIds } from "../../lib/dispatch.js";
import { currentMemberDiscount } from "../../lib/membership.js";
import { resolveServiceLines, serviceLineSchema } from "../../lib/serviceSale.js";
import { autoRequestDispatch, dispatchSlipFor, refreshOpenRequest, repairWithdrawnDispatch } from "../../lib/dispatchAuto.js";
import { renderDispatchPrint } from "../../lib/dispatchPrint.js";
import { queueOrderTicket, renderOrderTicketPrint } from "../../lib/orderTicket.js";
import type { OrderTicket } from "../../lib/orderTicket.js";
import { deductStockForOrder, hasPendingAdditions, isUndeductedAddition, resolveStockLocationId, settleServedAdditions } from "../../lib/orderStock.js";
import { perSaleRequirements } from "../../lib/trackingMode.js";
import { checkedPaymentReference } from "../../lib/paymentReferences.js";
import { businessDayStart, businessDayWindowForDateOnly } from "../../lib/businessDay.js";
import { blankToUndefined, dateOnlyStamp, localStamp, parseLocalStamp } from "../../lib/dateFilters.js";
import { logActivity } from "../../lib/activity.js";
import { hidesSalesTotals } from "../../lib/salesTotals.js";

// POS configuration, stores, and stock all remain scoped to the tenant supplied
// by the authenticated request context (currently x-tenant-id during scaffolding).
export const posRouter = Router();

posRouter.use(requireModule("POS"));

const settingsSchema = z.object({
  cafeName: z.string().trim().min(2).max(120),
  currency: z.string().trim().length(3).transform((value) => value.toUpperCase()),
  inventoryEnabled: z.boolean(),
  lowStockAlerts: z.boolean(),
});

type SaleProductSnapshot = Prisma.ProductGetPayload<{
  select: { id: true; name: true; sellingPrice: true; taxRate: true; taxMode: true; taxTreatment: true; packSize: true };
}>;

// reservationId is optional "remember this bar tab is for Room 12" — it
// stamps the checked-in stay onto the order so settlement can default to
// charging the folio, but it does NOT charge the folio now (a tab isn't
// paid until the guest is done, and they may still settle in cash).
// A single line the cashier is ringing up: a menu item, optionally a specific
// variant (size/option), and any chosen add-ons. Variant choice and add-on
// group rules are validated against the live menu in resolveMenuLines().
const orderLineSchema = z.object({
  menuItemId: z.string().cuid(),
  variantId: z.string().cuid().optional(),
  quantity: z.coerce.number().int().min(1).max(50),
  addons: z.array(z.object({ addonId: z.string().cuid(), quantity: z.coerce.number().int().min(1).max(20).default(1) })).default([]),
});
const optionalDate = z.preprocess((value) => value === "" || value == null ? undefined : value, z.coerce.date().optional());
const orderSchema = z.object({
  tableId: z.string().cuid().optional(),
  locationId: z.string().cuid().optional(),
  customerId: z.string().trim().min(1).optional(),
  reservationId: z.string().trim().min(1).optional(),
  notes: z.string().trim().max(500).optional(),
  discount: z.coerce.number().min(0).default(0),
  saleType: z.enum(["SALE", "COMPLIMENTARY"]).default("SALE"),
  // A complimentary order is given to its customer (required); the reason is optional.
  complimentaryReason: z.string().trim().max(255).optional(),
  items: z.array(orderLineSchema).min(1),
});
const addItemsSchema = z.object({ items: z.array(orderLineSchema).min(1) });
const settleSchema = z.object({
  creditReason: z.string().trim().min(3).max(255).optional(),
  creditExpectedAt: optionalDate,
});
const returnRequestSchema = z.object({
  quantity: z.coerce.number().int().min(1).max(50),
  reason: z.string().trim().min(3).max(255),
});
const orderReturnRequestSchema = z.object({
  reason: z.string().trim().min(3).max(255),
  items: z.array(z.object({
    orderItemId: z.string().cuid(),
    quantity: z.coerce.number().int().min(1).max(50),
  })).min(1),
});
const returnDecisionSchema = z.object({
  note: z.string().trim().max(300).optional(),
});

// Editing one existing line: any facet omitted keeps its current value.
const editItemSchema = z.object({
  variantId: z.string().cuid().nullable().optional(),
  quantity: z.coerce.number().int().min(1).max(50).optional(),
  addons: z.array(z.object({ addonId: z.string().cuid(), quantity: z.coerce.number().int().min(1).max(20).default(1) })).optional(),
});

type OrderLineInput = z.infer<typeof orderLineSchema>;

// What resolveMenuLines needs to price a line: the item's active variants
// and the product/recipe used later for stock deduction. Add-ons are a flat
// tenant catalog now — validated separately, not per item.
const menuLineInclude = {
  // Stock product tags drive the routing fallback for items without locations.
  variants: { where: { isActive: true }, include: { ...variantStockInclude, stockProduct: { select: { id: true, name: true, tags: true } } } },
  product: true,
  recipe: { include: { ingredients: { include: { product: true } } } },
  locations: { where: { isActive: true, canSellMenu: true } },
} satisfies Prisma.MenuItemInclude;

type LineTaxSnapshot = {
  taxRate: Prisma.Decimal | null;
  taxMode: "INCLUSIVE" | "EXCLUSIVE" | null;
  taxTreatment: "STANDARD" | "ZERO_RATED" | "EXEMPT" | null;
};

type ResolvedLine = {
  menuItemId: string;
  variantId: string | undefined;
  quantity: number;
  unitPrice: Prisma.Decimal;
  addons: { addonId: string; quantity: number; unitPrice: Prisma.Decimal }[];
} & LineTaxSnapshot;

type FulfillmentLocation = Prisma.LocationGetPayload<{}> | null;

/** Validates a set of POS order lines against the current menu — item
 * availability, variant choice (required once an item has variants), and
 * that every chosen add-on is an active add-on for this tenant — and returns
 * each line with its resolved prices and tax snapshot, plus the menu items
 * (with product/recipe) for downstream stock maths. Throws { status: 400 }
 * on the first problem. */
async function resolveMenuLines(tid: string, lines: OrderLineInput[], taxDefaults: TaxDefaults | null) {
  const menuItemIds = [...new Set(lines.map((line) => line.menuItemId))];
  const addonIds = [...new Set(lines.flatMap((line) => line.addons.map((a) => a.addonId)))];
  const [menuItems, addons] = await Promise.all([
    prisma.menuItem.findMany({ where: { id: { in: menuItemIds }, tenantId: tid, isActive: true, isAvailable: true }, include: menuLineInclude }),
    addonIds.length
      ? prisma.addon.findMany({
          where: { id: { in: addonIds }, tenantId: tid, isActive: true, scope: "MENU" },
          select: addonStockSelect,
        })
      : Promise.resolve([]),
  ]);
  const byId = new Map(menuItems.map((item) => [item.id, item]));
  if (byId.size !== menuItemIds.length) {
    throw Object.assign(new Error("Every order item must be an available menu item from this café"), { status: 400 });
  }
  const priceByAddon = new Map(addons.map((a) => [a.id, a.price]));
  if (priceByAddon.size !== addonIds.length) {
    throw Object.assign(new Error("Every add-on must be an active add-on from this café"), { status: 400 });
  }

  const resolved: ResolvedLine[] = lines.map((line) => {
    const item = byId.get(line.menuItemId)!;

    // Variant — mandatory once the item defines any, and it must be one of
    // this item's own active variants. Its price replaces the base price.
    let variantId: string | undefined;
    let unitPrice = item.price;
    if (line.variantId) {
      const variant = item.variants.find((v) => v.id === line.variantId);
      if (!variant) throw Object.assign(new Error(`Choose a valid option for ${item.name}`), { status: 400 });
      variantId = variant.id;
      unitPrice = variant.price;
    } else if (item.variants.length > 0) {
      throw Object.assign(new Error(`Choose an option for ${item.name}`), { status: 400 });
    }

    if (line.addons.length > 0 && !item.allowsAddons) {
      throw Object.assign(new Error(`${item.name} doesn't take add-ons`), { status: 400 });
    }

    return {
      menuItemId: line.menuItemId,
      variantId,
      quantity: line.quantity,
      unitPrice,
      addons: line.addons.map((sel) => ({ addonId: sel.addonId, quantity: sel.quantity, unitPrice: priceByAddon.get(sel.addonId)! })),
      ...resolveLineTax(item, taxDefaults),
    };
  });

  return { lines: resolved, menuItemsById: byId, addonsById: new Map(addons.map((a) => [a.id, a])) };
}

/** Turns resolved lines into a Prisma `items.create` payload. */
function lineCreatePayload(lines: ResolvedLine[]): Prisma.PosOrderItemCreateWithoutOrderInput[] {
  return lines.map((line) => ({
    menuItemId: line.menuItemId,
    variantId: line.variantId,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    taxRate: line.taxRate,
    taxMode: line.taxMode,
    taxTreatment: line.taxTreatment,
    addons: { create: line.addons.map((addon) => ({ addonId: addon.addonId, quantity: addon.quantity, unitPrice: addon.unitPrice })) },
  }));
}

function lineSubtotal(line: ResolvedLine): number {
  const base = Number(line.unitPrice) * line.quantity;
  const addons = line.addons.reduce((sum, addon) => sum + (Number(addon.unitPrice) * addon.quantity * line.quantity), 0);
  return base + addons;
}

// Bill-to-room is decided at settlement, not order creation — a tab isn't
// paid until the customer is done, and they may not know or may change
// their mind about cash vs. room until then. "ROOM" resolves which
// checked-in stay to charge at that moment, same as a PAY resolves which
// payment method.
const paymentSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("PAY"), paymentMethodId: z.string().trim().min(1), amount: z.coerce.number().positive(), reference: z.string().trim().max(120).optional() }),
  z.object({ method: z.literal("ROOM"), reservationId: z.string().trim().min(1), amount: z.coerce.number().positive() }),
]);

const retailOrderSchema = z.discriminatedUnion("channel", [
  z.object({
    channel: z.literal("PRODUCTS"),
    locationId: z.string().trim().min(1).optional(),
    customerId: z.string().trim().min(1).optional(),
    notes: z.string().trim().max(500).optional(),
    discount: z.coerce.number().min(0).default(0),
    items: z.array(z.object({ productId: z.string().trim().min(1), quantity: z.coerce.number().int().min(1).max(999) })).min(1),
  }),
  z.object({
    channel: z.literal("SERVICES"),
    locationId: z.string().trim().min(1).optional(),
    customerId: z.string().trim().min(1).optional(),
    notes: z.string().trim().max(500).optional(),
    discount: z.coerce.number().min(0).default(0),
    items: z.array(serviceLineSchema).min(1),
  }),
]);

async function resolvePaymentMethod(tid: string, paymentMethodId: string, reference: string | undefined) {
  const method = await prisma.paymentMethod.findFirst({ where: { id: paymentMethodId, tenantId: tid, isActive: true } });
  if (!method) throw Object.assign(new Error("Choose a valid, active payment method"), { status: 400 });
  const cleanReference = await checkedPaymentReference(prisma, tid, method, reference);
  return { method, reference: cleanReference };
}

function tenantIdFor(request: { tenantId?: string }): string {
  if (!request.tenantId) throw new Error("Tenant context is required");
  return request.tenantId;
}

export const orderInclude = {
  items: { include: {
    menuItem: { include: { product: true, recipe: { include: { ingredients: { include: { product: true } } } } } },
    variant: { select: variantStockSelect },
    product: { select: { id: true, name: true, unit: true } },
    // A service line carries what it consumes (its own product/recipe, like a menu item) and its variant.
    service: { select: { ...serviceStockSelect, unit: { select: { name: true } } } },
    serviceVariant: { select: serviceVariantStockSelect },
    addons: { include: { addon: { include: addonStockInclude } } },
    returnRequests: { orderBy: { requestedAt: "desc" } },
    dispatchRequest: { select: { status: true } },
  } },
  payments: { include: { paymentMethod: { select: { id: true, name: true, requiresReference: true } } } },
  table: true,
  location: true,
  customer: { select: { id: true, firstName: true, lastName: true, phone: true, balance: true } },
  reservation: { select: { id: true, reservationNo: true, customerId: true, customer: { select: { firstName: true, lastName: true } }, room: { select: { number: true } } } },
  returnRequests: {
    include: {
      orderItem: { include: { menuItem: { select: { name: true } }, variant: { select: { name: true } }, service: { select: { name: true } }, serviceVariant: { select: { name: true } } } },
    },
    orderBy: { requestedAt: "desc" },
  },
} as const;

/** Validates an explicitly-chosen customerId belongs to this tenant — who a
 * sale is for is always optional (a quick anonymous cash sale shouldn't have
 * to stop and create a customer record), but when given it must be real. */
async function resolveCustomerId(tid: string, customerId: string | undefined): Promise<string | undefined> {
  if (!customerId) return undefined;
  const customer = await prisma.customer.findFirst({ where: { id: customerId, tenantId: tid }, select: { id: true } });
  if (!customer) throw Object.assign(new Error("Choose a customer from this property"), { status: 400 });
  return customer.id;
}

/** Resolves a reservation this order can be billed to: must belong to this
 * tenant, be checked in, and have an open folio to receive the charge.
 * Returns null when no reservationId was given (the normal case — most
 * sales are paid for directly, not billed to a room). */
async function resolveBillableReservation(tid: string, reservationId: string | undefined) {
  if (!reservationId) return null;
  const reservation = await prisma.reservation.findFirst({
    where: { id: reservationId, tenantId: tid, status: "CHECKED_IN" },
    include: { folio: true },
  });
  if (!reservation || !reservation.folio || reservation.folio.status !== "OPEN") {
    throw Object.assign(new Error("Choose a checked-in stay with an open folio to bill this to"), { status: 400 });
  }
  return reservation;
}

/** Charges a finalized sale to a guest's folio instead of collecting payment
 * directly — settled later alongside the room bill at checkout, the same
 * way a SERVICE or AD_HOC charge already is. No Transaction is written here:
 * a charge isn't a payment, the guest hasn't handed over money yet. */
async function chargeOrderToFolio(
  tx: Prisma.TransactionClient,
  tid: string,
  folioId: string,
  order: { id: string; orderNumber: number; channel: string; location?: { name: string } | null },
  amount: number,
  req: { userId?: string },
) {
  if (amount <= 0) return;
  const existing = await tx.folioLineItem.findFirst({ where: { tenantId: tid, folioId, source: "POS_ORDER", sourceRefId: order.id }, select: { id: true } });
  if (existing) return;
  const channelLabel = order.channel === "FOOD" ? "Order" : order.channel === "PRODUCTS" ? "Retail sale" : "Service sale";
  const label = `${channelLabel} #${order.orderNumber}${order.location?.name ? ` - ${order.location.name}` : ""}`;
  await tx.folioLineItem.create({
    data: { tenantId: tid, folioId, source: "POS_ORDER", label, amount, quantity: 1, sourceRefId: order.id, createdBy: req.userId },
  });
}

export async function taxSettingsFor(tid: string) {
  const profile = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: { taxRate: true, taxMode: true, taxTreatment: true } });
  return profile ?? null;
}

type TaxDefaults = NonNullable<Awaited<ReturnType<typeof taxSettingsFor>>>;

/** The tax a POS line is sold under: the menu item's own override for any
 * facet it sets, else the tenant default. Snapshotted onto PosOrderItem so a
 * later change to either never re-taxes a historical order. */
function resolveLineTax(
  item: { taxRate: Prisma.Decimal | null; taxMode: "INCLUSIVE" | "EXCLUSIVE" | null; taxTreatment: "STANDARD" | "ZERO_RATED" | "EXEMPT" | null },
  fallback: TaxDefaults | null,
) {
  return {
    taxRate: item.taxRate ?? fallback?.taxRate ?? null,
    taxMode: item.taxMode ?? fallback?.taxMode ?? null,
    taxTreatment: item.taxTreatment ?? fallback?.taxTreatment ?? null,
  };
}

type FinancialOrder = Parameters<typeof computeOrderFinancials>[0] & { payments: { amount: Prisma.Decimal }[] };

/** Attaches the money breakdown (subtotal/discount/tax/total) plus the flat
 * total/paid fields older frontend callers already read. */
export function withFinancials<T extends FinancialOrder>(order: T, tax: Awaited<ReturnType<typeof taxSettingsFor>>) {
  const financials = computeOrderFinancials(order, tax);
  const paid = order.payments.reduce((s, p) => s + Number(p.amount), 0);
  // PAID means the whole bill is cleared (for a room bill, by the folio), so show it that way.
  return { ...order, financials, total: financials.total, paid: (order as { paymentStatus?: string }).paymentStatus === "PAID" ? Math.max(paid, financials.total) : paid };
}

/** Everything on a linked bill as one receipt, so it prints on one sheet: all items, one total, all
 * payments, under the lowest order number and that order's location. Anything else stays as it is. */
export async function receiptForOrder(order: PosOrderFull, tax: Awaited<ReturnType<typeof taxSettingsFor>>) {
  const parts = order.billGroupId && order.status !== "CANCELLED"
    ? await prisma.posOrder.findMany({ where: { tenantId: order.tenantId, billGroupId: order.billGroupId, status: { not: "CANCELLED" } }, include: orderInclude, orderBy: { orderNumber: "asc" } })
    : [];
  if (parts.length < 2) return withServedBy(withFinancials(order, tax));
  const rows = parts.map((part) => withFinancials(part, tax));
  const sum = (pick: (row: (typeof rows)[number]) => number) => money2(rows.reduce((total, row) => total + pick(row), 0));
  const taxLines = new Map<string, (typeof rows)[number]["financials"]["taxLines"][number]>();
  for (const line of rows.flatMap((row) => row.financials.taxLines)) {
    const merged = taxLines.get(line.key);
    taxLines.set(line.key, merged ? { ...merged, net: money2(merged.net + line.net), tax: money2(merged.tax + line.tax), gross: money2(merged.gross + line.gross) } : line);
  }
  const largest = rows.reduce((best, row) => (row.total > best.total ? row : best));
  const stillOpen = rows.find((row) => row.status !== "COMPLETED");
  // One payment spread across the parts (same method, same code, same moment) prints as the one payment it was.
  const payments: (typeof rows)[number]["payments"] = [];
  for (const payment of rows.flatMap((row) => row.payments).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const same = payments.find((p) => p.paymentMethodId === payment.paymentMethodId && p.reference === payment.reference && Math.abs(p.createdAt.getTime() - payment.createdAt.getTime()) < 5000);
    if (same) same.amount = same.amount.plus(payment.amount);
    else payments.push({ ...payment });
  }
  const total = sum((row) => row.total);
  const paid = sum((row) => row.paid);
  return withServedBy({
    ...rows[0],
    items: rows.flatMap((row) => row.items),
    payments,
    returnRequests: rows.flatMap((row) => row.returnRequests),
    financials: {
      ...largest.financials,
      subtotal: sum((row) => row.financials.subtotal),
      discount: sum((row) => row.financials.discount),
      taxable: sum((row) => row.financials.taxable),
      net: sum((row) => row.financials.net),
      taxAmount: sum((row) => row.financials.taxAmount),
      zeroRatedAmount: sum((row) => row.financials.zeroRatedAmount),
      exemptAmount: sum((row) => row.financials.exemptAmount),
      total,
      complimentaryValue: sum((row) => row.financials.complimentaryValue),
      taxLines: [...taxLines.values()],
      taxLineItems: rows.flatMap((row) => row.financials.taxLineItems),
    },
    total,
    paid,
    status: stillOpen?.status ?? rows[0].status,
    completedAt: stillOpen ? null : rows.reduce<Date | null>((latest, row) => (row.completedAt && (!latest || row.completedAt > latest) ? row.completedAt : latest), null),
    paymentStatus: paymentStatusFor(paid, total),
    customer: rows.find((row) => row.customer)?.customer ?? null,
    reservation: rows.find((row) => row.reservation)?.reservation ?? null,
    billedToRoomAt: rows.find((row) => row.billedToRoomAt)?.billedToRoomAt ?? null,
    creditReason: rows.find((row) => row.creditReason)?.creditReason ?? null,
    creditExpectedAt: rows.find((row) => row.creditExpectedAt)?.creditExpectedAt ?? null,
    billParts: rows.map((row) => ({ orderNumber: row.orderNumber, locationName: row.location?.name ?? null })),
  });
}

/** Tells each listed order about the whole bill it belongs to, even when a location filter or the
 * caller's scope leaves its other parts off the list. */
async function withBillParts<T extends { billGroupId: string | null }>(tid: string, rows: T[], tax: Awaited<ReturnType<typeof taxSettingsFor>>) {
  const billGroupIds = [...new Set(rows.flatMap((row) => (row.billGroupId ? [row.billGroupId] : [])))];
  if (billGroupIds.length === 0) return rows;
  const parts = await prisma.posOrder.findMany({ where: { tenantId: tid, billGroupId: { in: billGroupIds }, status: { not: "CANCELLED" } }, include: orderInclude, orderBy: { orderNumber: "asc" } });
  const byGroup = new Map<string, { id: string; orderNumber: number; status: string; locationName: string | null; total: number; paid: number }[]>();
  for (const part of parts) {
    const { total, paid } = withFinancials(part, tax);
    byGroup.set(part.billGroupId!, [...(byGroup.get(part.billGroupId!) ?? []), { id: part.id, orderNumber: part.orderNumber, status: part.status, locationName: part.location?.name ?? null, total, paid }]);
  }
  return rows.map((row) => {
    const billParts = row.billGroupId ? byGroup.get(row.billGroupId) : undefined;
    return billParts && billParts.length > 1 ? { ...row, billParts } : row;
  });
}

export function hasPendingReturnRequests(order: { returnRequests?: { status: string }[]; items?: { returnRequests?: { status: string }[] }[] }) {
  return Boolean(
    order.returnRequests?.some((request) => request.status === "PENDING")
    || order.items?.some((item) => item.returnRequests?.some((request) => request.status === "PENDING")),
  );
}

/** Resolves createdBy (the employee who rang the order up — "served by" on
 * the receipt) to a name. Plain id, no Prisma relation (see the field's own
 * comment), so it's one extra lookup rather than an include. Used only where
 * a receipt actually renders — GET /orders/:id and the public share route. */
export async function withServedBy<T extends { createdBy: string | null; roomBillSettledBy?: string | null }>(
  order: T,
): Promise<T & { servedBy: { firstName: string; lastName: string } | null; roomBillSettledByEmployee: { firstName: string; lastName: string } | null }> {
  const ids = [order.createdBy, order.roomBillSettledBy].filter(Boolean) as string[];
  const employees = ids.length
    ? await prisma.employee.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  const byId = new Map(employees.map((employee) => [employee.id, { firstName: employee.firstName, lastName: employee.lastName }]));
  return {
    ...order,
    servedBy: order.createdBy ? byId.get(order.createdBy) ?? null : null,
    roomBillSettledByEmployee: order.roomBillSettledBy ? byId.get(order.roomBillSettledBy) ?? null : null,
  };
}

/** Frees a table back to AVAILABLE if it has no other active order. Call from inside the same transaction that finalized the order. */
export async function releaseTableIfIdle(tx: Prisma.TransactionClient, tableId: string) {
  const stillActive = await tx.posOrder.findFirst({ where: { tableId, status: { in: ["OPEN", "PREPARING", "READY", "SERVED"] } } });
  if (!stillActive) await tx.table.updateMany({ where: { id: tableId }, data: { status: "AVAILABLE" } });
}

const money2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const kes = (n: number) => `KSh ${n.toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
// How an order appears in the activity log.
const orderTarget = (order: { id: string; orderNumber: number }) => ({ type: "PosOrder", id: order.id, label: `Order #${order.orderNumber}` });
const customerName = (order: { customer?: { firstName: string; lastName: string | null } | null }) => (order.customer ? `${order.customer.firstName} ${order.customer.lastName ?? ""}`.trim() : null);

/** UNPAID / PARTIAL / PAID from what's been paid against the order total. */
function paymentStatusFor(paid: number, total: number): "UNPAID" | "PARTIAL" | "PAID" {
  if (paid >= total - 0.01) return "PAID";
  return paid > 0.01 ? "PARTIAL" : "UNPAID";
}

/** What a completed order still owes — its contribution to the customer's
 * balance. Zero for anything not completed, or already covered. */
function orderOutstanding(status: string, paid: number, total: number): number {
  return status === "COMPLETED" ? Math.max(0, money2(total - paid)) : 0;
}

/** Moves a customer's balance by a signed delta and writes the matching
 * ledger row with the running balance after. No-op for a zero delta. */
async function applyCustomerBalance(
  tx: Prisma.TransactionClient,
  args: { tenantId: string; customerId: string; orderId: string | null; delta: number; type: "CREDIT" | "REPAYMENT" | "ADJUSTMENT"; note?: string | null; by?: string | null },
) {
  const delta = money2(args.delta);
  if (delta === 0) return;
  const c = await tx.customer.update({ where: { id: args.customerId }, data: { balance: { increment: delta } }, select: { balance: true } });
  await tx.customerCreditEntry.create({
    data: {
      tenantId: args.tenantId, customerId: args.customerId, orderId: args.orderId ?? undefined,
      type: args.type, amount: delta, balanceAfter: c.balance, note: args.note ?? undefined, createdBy: args.by ?? undefined,
    },
  });
}

/** Keeps the customer's balance in step with what one order still owes.
 * Idempotent: compares the order's current outstanding against what it has
 * already pushed onto the balance (its own ledger rows) and moves the
 * balance by the difference. Call inside the tx after any change to an
 * order's paid amount or status; `paid`/`total` are the post-change values. */
async function reconcileOrderCredit(
  tx: Prisma.TransactionClient,
  args: { tenantId: string; orderId: string; orderNumber: number; customerId: string | null; status: string; paid: number; total: number; by?: string | null },
) {
  if (!args.customerId) return;
  const desired = orderOutstanding(args.status, args.paid, args.total);
  const prior = await tx.customerCreditEntry.aggregate({
    where: { orderId: args.orderId, type: { in: ["CREDIT", "REPAYMENT"] } },
    _sum: { amount: true },
  });
  const recorded = money2(Number(prior._sum.amount ?? 0));
  const delta = money2(desired - recorded);
  if (delta === 0) return;
  await applyCustomerBalance(tx, {
    tenantId: args.tenantId, customerId: args.customerId, orderId: args.orderId, delta,
    type: delta > 0 ? "CREDIT" : "REPAYMENT",
    note: delta > 0 ? `Order #${args.orderNumber} completed on credit` : `Repayment against order #${args.orderNumber}`,
    by: args.by,
  });
}

/** Whether this employee should see every order, not just the ones they
 * rang up themselves — either explicitly granted, or implied by holding an
 * approval capability (approving counter orders/cancellations for everyone
 * else obviously requires being able to see everyone else's orders too). */
async function canSeeAllOrders(tid: string, userId: string | undefined): Promise<boolean> {
  const [viewAll, approveCounter, approveCancellation] = await Promise.all([
    hasPermission(tid, userId, "POS_VIEW_ALL_ORDERS"),
    hasPermission(tid, userId, "POS_APPROVE_COUNTER"),
    hasPermission(tid, userId, "POS_APPROVE_CANCELLATION"),
  ]);
  return viewAll || approveCounter || approveCancellation;
}

async function scopedLocationIds(tid: string, userId: string | undefined, requestedLocationId: string | undefined) {
  const assigned = await employeeLocationIds(tid, userId);
  if (assigned.length === 1) return { ids: [assigned[0]] };
  if (assigned.length > 1) {
    if (!requestedLocationId) return { ids: assigned };
    if (!assigned.includes(requestedLocationId)) return { error: "You can only view locations you're assigned to" };
    return { ids: [requestedLocationId] };
  }
  if (!requestedLocationId) return { ids: null };
  const location = await prisma.location.findFirst({ where: { id: requestedLocationId, tenantId: tid, isActive: true }, select: { id: true } });
  if (!location) return { error: "Choose an active location from this property" };
  return { ids: [requestedLocationId] };
}

/** Whether this bill is this employee's own — the one check that has NO
 * manager override, unlike canSeeAllOrders above. Editing an order's items,
 * attaching a customer, requesting a return/cancellation, taking a payment,
 * or completing the order are all things you do to your own tab only; a
 * supervisor with POS_VIEW_ALL_ORDERS can *see* everyone's orders but can't
 * touch someone else's bill through these actions. The only cross-employee
 * action left is printing/sharing a receipt, which has no ownership check at
 * all. An order from before createdBy existed (null) has no owner to
 * restrict to, so it's left open rather than permanently unmanageable.
 */
export function ownsOrder(order: { createdBy: string | null }, req: { userId?: string }): boolean {
  return !order.createdBy || order.createdBy === req.userId;
}

/** A shift that started before today's business-day rollover and is still
 * running once it hits — e.g. a 6pm-2am shift with a 9am cutover — would
 * otherwise ring up sales that land on two different financial days,
 * permanently splitting one shift's totals across two Sales Reports. Rather
 * than force an end (the employee may still have orders to finish and pay
 * out), only NEW order creation is blocked once that boundary is crossed;
 * completing/paying what's already open is untouched, since ending a shift
 * requires clearing those first anyway. Null (no active shift, or the
 * employee doesn't use shift tracking at all — e.g. Super Admin) never blocks. */
async function shiftPastBusinessDayCutover(tid: string, userId: string | undefined): Promise<boolean> {
  if (!userId) return false;
  const session = await prisma.shiftSession.findFirst({
    where: { tenantId: tid, employeeId: userId, status: "ACTIVE" },
    select: { approvedStartAt: true },
  });
  if (!session?.approvedStartAt) return false;
  const profile = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: { businessDayStartHour: true } });
  const startHour = profile?.businessDayStartHour ?? 0;
  return businessDayStart(startHour, new Date()).getTime() !== businessDayStart(startHour, session.approvedStartAt).getTime();
}

/** Super Admin is the one role that may reverse or clear a bill it didn't ring
 * up, or one past the waiters' return window — for the genuine mistake nobody
 * else can fix. Cancels and returns still go through normal approval, so stock
 * and payments are unwound the same way; a payment is recorded under the admin. */
export async function isSuperAdminUser(tid: string, userId: string | undefined): Promise<boolean> {
  if (!userId) return false;
  const employee = await prisma.employee.findFirst({ where: { id: userId, tenantId: tid, status: "ACTIVE" }, select: { role: { select: { name: true } } } });
  return employee?.role?.name === "Super Admin";
}

// A fixed-location employee only ever sees their own location's orders; a
// floating one (a manager) sees everything by default — unlike ringing up a
// live sale, browsing order history isn't blocked by an unclear location, so
// an optional ?locationId= is offered instead of forcing a pick. Orders
// record where they actually happened, so this is an exact match — not the
// "unallocated = everywhere" convention used for menu items/tables.
// On top of location, an employee without canSeeAllOrders only sees orders
// they themselves rang up — a waiter's list, a counter/manager's everyone's.
const orderListFilterSchema = z.object({
  channel: z.enum(["FOOD", "PRODUCTS", "SERVICES"]).optional(),
  locationId: z.string().cuid().optional(),
  // Only meaningful for someone with canSeeAllOrders — see below, an
  // employee restricted to their own orders can't use this to browse
  // someone else's regardless of what they pass here.
  employeeId: z.string().cuid().optional(),
  // Only sales where a line was sold at a price other than its list price (till override audit).
  overridden: z.enum(["true"]).optional(),
  // Nairobi wall-clock: a plain date (whole day) or a date+time (exact
  // instant), same convention as the stock ledger's filters.
  from: localStamp,
  to: localStamp,
  // A business day (e.g. 09:00 to 09:00 next day, per Business Information)
  // — the day that STARTS on this date. Wins over from/to when given, same
  // as the stock ledger's "shift" period mode.
  shiftDate: dateOnlyStamp,
  // Searched across every order, not just one page: an order number
  // (32 or #32) matches exactly; table, customer name or phone by text.
  search: z.preprocess(blankToUndefined, z.string().trim().max(60).optional()),
  // A payment code (M-Pesa, card...): orders with a payment whose reference starts with it,
  // so "ULQRR7BOZX" also finds "ULQRR7BOZX-4". Kept apart from search so it never loosens it.
  code: z.preprocess(blankToUndefined, z.string().trim().min(4).max(60).optional()),
});
type OrderListFilters = z.infer<typeof orderListFilterSchema>;

/** The where clause shared by the order list and the paged sales register: tenant,
 * location scope, who may see whose orders, period and search. */
async function orderListWhere(tid: string, userId: string | undefined, f: OrderListFilters): Promise<{ where: Prisma.PosOrderWhereInput } | { error: string }> {
  const [locationScope, canSeeAll] = await Promise.all([scopedLocationIds(tid, userId, f.locationId), canSeeAllOrders(tid, userId)]);
  if ("error" in locationScope) return { error: locationScope.error ?? "You cannot view this location" };
  let dateStart: Date | undefined;
  let dateEnd: Date | undefined;
  if (f.shiftDate) {
    const profile = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: { businessDayStartHour: true } });
    ({ start: dateStart, end: dateEnd } = businessDayWindowForDateOnly(profile?.businessDayStartHour ?? 0, new Date(`${f.shiftDate}T00:00:00.000Z`)));
  } else {
    dateStart = f.from ? parseLocalStamp(f.from, false) : undefined;
    dateEnd = f.to ? parseLocalStamp(f.to, true) : undefined;
  }
  const term = f.search;
  return {
    where: {
      tenantId: tid,
      ...(f.channel ? { channel: f.channel } : {}),
      ...(f.overridden ? { items: { some: { listPrice: { not: null } } } } : {}),
      ...(locationScope.ids ? { locationId: { in: locationScope.ids } } : {}),
      ...(canSeeAll
        ? (f.employeeId ? { createdBy: f.employeeId } : {})
        : { createdBy: userId ?? "__unauthenticated__" }),
      ...(dateStart || dateEnd ? { createdAt: { ...(dateStart ? { gte: dateStart } : {}), ...(dateEnd ? { lte: dateEnd } : {}) } } : {}),
      ...(term ? { OR: [
        ...(/^#?\d+$/.test(term) ? [{ orderNumber: Number(term.replace("#", "")) }] : []),
        { table: { label: { contains: term, mode: "insensitive" as const } } },
        ...(term.length >= 3 && "takeaway".includes(term.toLowerCase()) ? [{ tableId: null }] : []),
        { customer: { firstName: { contains: term, mode: "insensitive" as const } } },
        { customer: { lastName: { contains: term, mode: "insensitive" as const } } },
        { customer: { phone: { contains: term } } },
      ] } : {}),
      ...(f.code ? { payments: { some: { reference: { startsWith: f.code, mode: "insensitive" as const } } } } : {}),
    },
  };
}

const NON_FINAL_ORDER_STATUSES: PosOrderStatus[] = ["OPEN", "PREPARING", "READY", "SERVED"];

posRouter.get("/orders", async (req, res) => {
  const query = orderListFilterSchema.extend({
    status: z.enum(["OPEN", "PREPARING", "READY", "SERVED", "COMPLETED", "CANCELLED", "PENDING_CANCELLATION"]).optional(),
    // Cap the rows returned (most recent first) so a long-lived POS screen
    // doesn't drag in thousands of historical orders. Omitted = no cap.
    limit: z.coerce.number().int().min(1).max(500).optional(),
    // Completed but not fully paid (on credit / part-paid) - every one, however old.
    owing: z.enum(["true"]).optional(),
    // Approvals: newest cancellation request / decision first, instead of newest order.
    sort: z.enum(["cancelRequested", "cancelDecided"]).optional(),
    // Only orders still in play (open → served). The POS and dashboards poll this every few
    // seconds - without it they pulled every order ever made just to keep the open ones.
    active: z.enum(["true"]).optional(),
    // Also return the other still-open parts of every linked bill on the list, wherever they
    // are made: a waiter filtered to the bar then sees her whole bill (bar + restaurant) as
    // one card, the way an admin does - not just her part with a "pay once every location
    // has served" she can do nothing about (Omega #1173 + #1181).
    linkedParts: z.enum(["true"]).optional(),
  }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid filters" }); return; }
  const tid = tenantIdFor(req);
  const scope = await orderListWhere(tid, req.userId, query.data);
  if ("error" in scope) { res.status(403).json({ error: scope.error }); return; }
  const [orders, tax] = await Promise.all([
    prisma.posOrder.findMany({
      // No status, no owing and no limit is how the POS / dashboard polls ask for the open
      // orders (older app builds don't send active=true) - never the whole order history.
      where: { ...scope.where, ...(query.data.status ? { status: query.data.status } : query.data.active || (!query.data.owing && !query.data.limit) ? { status: { in: NON_FINAL_ORDER_STATUSES } } : {}), ...(query.data.owing ? { status: "COMPLETED" as const, paymentStatus: { not: "PAID" as const } } : {}) },
      include: orderInclude,
      orderBy: query.data.sort === "cancelRequested" ? [{ cancelRequestedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }]
        : query.data.sort === "cancelDecided" ? [{ cancelDecidedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }]
        : { createdAt: "desc" },
      ...(query.data.limit ? { take: query.data.limit } : {}),
    }),
    taxSettingsFor(tid),
  ]);
  if (query.data.linkedParts) {
    const listed = new Set(orders.map((order) => order.id));
    const groups = [...new Set(orders.flatMap((order) => (order.billGroupId && NON_FINAL_ORDER_STATUSES.includes(order.status) ? [order.billGroupId] : [])))];
    if (groups.length) {
      // Same who-may-see rule as the list (own orders unless allowed all), minus the location filter.
      const { locationId: _locationId, ...unscoped } = scope.where;
      const others = await prisma.posOrder.findMany({
        where: { ...unscoped, billGroupId: { in: groups }, status: { in: NON_FINAL_ORDER_STATUSES }, id: { notIn: [...listed] } },
        include: orderInclude,
      });
      orders.push(...others);
    }
  }
  res.status(200).json({ orders: await withBillParts(tid, orders.map((order) => withFinancials(order, tax)), tax) });
});

/** The sales register (Receipts): completed and cancelled orders by order number, newest
 * back to the first, one page at a time, with totals over EVERY matching order - not just the page - so
 * nothing is skipped and the cards always add up. */
posRouter.get("/orders/register", async (req, res) => {
  const query = orderListFilterSchema.extend({
    status: z.enum(["ALL", "COMPLETED", "CANCELLED"]).default("ALL"),
    // Paid / part-paid / unpaid apply to completed sales only.
    paymentStatus: z.enum(["PAID", "PARTIAL", "UNPAID"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(10).max(200).default(50),
  }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid filters" }); return; }
  const tid = tenantIdFor(req);
  const scope = await orderListWhere(tid, req.userId, query.data);
  if ("error" in scope) { res.status(403).json({ error: scope.error }); return; }
  const { status, paymentStatus, page, pageSize } = query.data;
  const completedWhere: Prisma.PosOrderWhereInput = { status: "COMPLETED", ...(paymentStatus ? { paymentStatus } : {}) };
  const statusWhere: Prisma.PosOrderWhereInput = paymentStatus || status === "COMPLETED"
    ? completedWhere
    : status === "CANCELLED" ? { status: "CANCELLED" } : { OR: [completedWhere, { status: "CANCELLED" }] };
  const where: Prisma.PosOrderWhereInput = { AND: [scope.where, statusWhere] };

  const tax = await taxSettingsFor(tid);
  const [total, pageRows, all] = await Promise.all([
    prisma.posOrder.count({ where }),
    prisma.posOrder.findMany({ where, include: orderInclude, orderBy: { orderNumber: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    // Everything that matches, for the totals - what an order comes to needs its lines.
    prisma.posOrder.findMany({
      where,
      select: {
        status: true, saleType: true, discount: true, paymentStatus: true,
        payments: { select: { amount: true } },
        items: { select: { quantity: true, unitPrice: true, taxRate: true, taxMode: true, taxTreatment: true, addons: { select: { quantity: true, unitPrice: true } } } },
      },
    }),
  ]);
  const summary = { sales: 0, salesCount: 0, collected: 0, outstanding: 0, cancelled: 0, cancelledCount: 0 };
  for (const order of all) {
    const { total: orderTotal, paid } = withFinancials(order as unknown as FinancialOrder, tax)
    if (order.status === "CANCELLED") { summary.cancelledCount += 1; summary.cancelled += orderTotal; continue; }
    summary.salesCount += 1;
    summary.sales += orderTotal;
    summary.collected += paid;
    summary.outstanding += Math.max(0, orderTotal - paid);
  }
  // A role that hides sales totals gets the sales one by one, without what they add up to.
  res.status(200).json({ orders: await withBillParts(tid, pageRows.map((order) => withFinancials(order, tax)), tax), total, page, pageSize, summary: (await hidesSalesTotals(tid, req.userId)) ? null : summary });
});

/** POS notification queue: Kitchen places finished orders here for serving.
 * Same ownership scoping as the list above — a waiter is only pinged for
 * their own tickets going READY, not the whole property's. */
posRouter.get("/orders/ready", async (req, res) => {
  const tid = tenantIdFor(req);
  const canSeeAll = await canSeeAllOrders(tid, req.userId);
  const [orders, tax] = await Promise.all([
    prisma.posOrder.findMany({
      where: { tenantId: tid, status: "READY", ...(canSeeAll ? {} : { createdBy: req.userId ?? "__unauthenticated__" }) },
      include: orderInclude,
      orderBy: { readyAt: "asc" },
    }),
    taxSettingsFor(tid),
  ]);
  res.status(200).json({ notifications: orders.map((order) => ({ type: "ORDER_READY", message: `Order #${order.orderNumber} is ready to serve`, order: withFinancials(order, tax) })) });
});

type MenuItemsById = Awaited<ReturnType<typeof resolveMenuLines>>["menuItemsById"];
type AddonsById = Awaited<ReturnType<typeof resolveMenuLines>>["addonsById"];
type PosOrderFull = Prisma.PosOrderGetPayload<{ include: typeof orderInclude }>;
const statusError = (message: string, status: number) => Object.assign(new Error(message), { status });

/** The usual POS error mapping: a stock shortfall is 409, a status-tagged error uses its status.
 * Returns false for anything else, which the caller rethrows. */
function sendOrderError(res: import("express").Response, error: unknown) {
  if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return true; }
  if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return true; }
  return false;
}

type RoutableItem<L> = {
  locations: L[];
  product?: { tags: string[] } | null;
  variants?: { stockProduct?: { tags?: string[] } | null }[];
};

/** Where a menu item is made when posted at `baseLocationId`. The item's own locations
 * decide: it stays when the base sells it, else goes to the one other location that does
 * (two or more is ambiguous - the waiter must switch). An item with no locations falls
 * back to its stock product's tags (Tusker Lite's product is tagged BAR -> the bar),
 * staying put when the base has that type or the tag doesn't single out one location;
 * food made from recipes carries no tags, so allocating menu items stays the main setup.
 * `target: null` means it stays at the base. */
function fulfillmentTarget<L extends { id: string; type?: string | null }>(item: RoutableItem<L>, baseLocationId: string | null, sellingLocations: L[]): { target: L | null; ambiguous: boolean } {
  const stay = { target: null, ambiguous: false };
  if (!baseLocationId) return stay;
  if (item.locations.length > 0) {
    if (item.locations.some((loc) => loc.id === baseLocationId)) return stay;
    return item.locations.length === 1 ? { target: item.locations[0], ambiguous: false } : { target: null, ambiguous: true };
  }
  const tags = item.product?.tags?.length ? item.product.tags : [...new Set((item.variants ?? []).flatMap((v) => v.stockProduct?.tags ?? []))];
  if (tags.length === 0) return stay;
  const tagged = sellingLocations.filter((loc) => loc.type && tags.includes(loc.type));
  if (tagged.length !== 1 || tagged[0].id === baseLocationId) return stay;
  return { target: tagged[0], ambiguous: false };
}

/** Waiters who work two places (restaurant + bar) post from whichever location they're
 * switched to; each line goes where fulfillmentTarget says, so bar drinks never reach the
 * kitchen/store and food never lands at the bar counter. */
function splitLinesByLocation(lines: ResolvedLine[], menuItemsById: MenuItemsById, baseLocationId: string | null, sellingLocations: Prisma.LocationGetPayload<{}>[]) {
  const here: ResolvedLine[] = [];
  const elsewhere = new Map<string, { location: Prisma.LocationGetPayload<{}>; lines: ResolvedLine[] }>();
  for (const line of lines) {
    const item = menuItemsById.get(line.menuItemId)!;
    const { target, ambiguous } = fulfillmentTarget(item, baseLocationId, sellingLocations);
    if (ambiguous) throw statusError(`${item.name} is sold in more than one other location. Switch to that location before adding it.`, 400);
    if (!target) { here.push(line); continue; }
    const bucket = elsewhere.get(target.id) ?? { location: target, lines: [] };
    bucket.lines.push(line);
    elsewhere.set(target.id, bucket);
  }
  return { here, elsewhere };
}

/** The locations a menu line can be routed to. */
const sellingLocationsFor = (tid: string) => prisma.location.findMany({ where: { tenantId: tid, isActive: true, canSellMenu: true } });

/** Checks one location's share of a new order can be made there (stock on hand, or
 * postable to its store) and works out how that order starts. */
async function prepareOrderGroup(tid: string, location: FulfillmentLocation, lines: ResolvedLine[], menuItemsById: MenuItemsById, addonsById: AddonsById) {
  if (location && !location.canSellMenu) throw statusError(`${location.name} isn't set up to sell menu items`, 409);
  // Owner-controlled per location (Location.serveMode). DIRECT: skips
  // OPEN/PREPARING/READY entirely and goes straight to SERVED, exactly like
  // a retail (Products/Services) sale already does. COUNTER: no kitchen
  // prep either, but a human still has to hand it over — the order is born
  // straight at READY, same as if a kitchen had just finished it, and
  // whoever's staffing the counter marks it served via the existing
  // PATCH .../serve (gated to POS_APPROVE_COUNTER for this mode).
  const serveMode = location?.serveMode ?? "KITCHEN";
  const instantServe = serveMode === "DIRECT";
  const startsAtCounter = serveMode === "COUNTER";
  const requirements = computeStockRequirements(resolvedLinesForStock(lines, menuItemsById, addonsById));
  const stockLocationId = requirements.size > 0 ? await resolveStockLocationId(tid, location?.id ?? null) : null;
  if (requirements.size > 0 && !stockLocationId) throw statusError("No location is configured to hold stock for this order", 400);
  if (!instantServe && stockLocationId && !dispatchRequired(location) && !sellsWithoutStock(location)) {
    await prisma.$transaction((tx) => assertStockAvailable(tx, tid, requirements, stockLocationId));
  }
  await assertPostableToStore(tid, location, requirements);
  return { location, lines, instantServe, startsAtCounter, requirements, stockLocationId };
}
type PreparedOrderGroup = Awaited<ReturnType<typeof prepareOrderGroup>>;

type OrderHeader = Pick<Prisma.PosOrderUncheckedCreateInput,
  "tableId" | "billGroupId" | "customerId" | "reservationId" | "saleType" | "complimentaryReason" | "complimentaryRecipientName" | "createdBy" | "notes">;

/** Writes one location's order inside the caller's transaction. A direct-serve order is
 * born SERVED, so its stock and sales ledger are taken now. */
async function createGroupOrder(tx: Prisma.TransactionClient, tid: string, orderNumber: number, header: OrderHeader, group: PreparedOrderGroup, discount: number, req: { userId?: string }) {
  const order = await tx.posOrder.create({
    data: {
      ...header,
      tenantId: tid,
      orderNumber,
      locationId: group.location?.id,
      discount,
      paymentStatus: header.saleType === "COMPLIMENTARY" ? "PAID" : "UNPAID",
      status: group.instantServe ? "SERVED" : group.startsAtCounter ? "READY" : "OPEN",
      servedAt: group.instantServe ? new Date() : undefined,
      readyAt: group.startsAtCounter ? new Date() : undefined,
      items: { create: lineCreatePayload(group.lines) },
    },
    include: orderInclude,
  });
  if (group.instantServe) {
    if (group.stockLocationId) await deductStockForOrder(tx, tid, group.requirements, group.stockLocationId, order.orderNumber, req);
    await recordMenuLedger(tx, { tenantId: tid, type: order.saleType === "COMPLIMENTARY" ? "COMPLIMENTARY" : "SALE", order, lines: menuLedgerLinesFromItems(order.items), by: req.userId });
  }
  return order;
}

/**
 * A store-dispatch location set to skip the kitchen (Location.skipKitchenAfterDispatch):
 * once nothing on the order is still waiting on the store it does what the chef would - the
 * order goes to READY for the waiter, and an added round is acknowledged (on a served
 * order its stock is settled, as the kitchen's ack does). Runs after a dispatch, and also
 * after posting or editing an order: an order that needs nothing from the store (Milk Pot -
 * milk is issue-only) never gets a dispatch, and the kitchen screen hides these locations,
 * so it sat at "Waiting for kitchen" for good (Omega #1730). Never throws: the change
 * itself is already done, and a hitch here leaves the order where the kitchen can still
 * move it.
 */
export async function skipKitchenIfSet(tid: string, orderId: string | null, req: { userId?: string }) {
  if (!orderId) return;
  try {
    const order = await prisma.posOrder.findFirst({ where: { id: orderId, tenantId: tid }, include: orderInclude });
    if (!order?.location?.skipKitchenAfterDispatch || !dispatchRequired(order.location)) return;
    if (!orderDispatchInfo(order, await untrackedProductIds(prisma, tid, order.items)).clear) return;
    await prisma.$transaction(async (tx) => {
      if (order.status === "OPEN" || order.status === "PREPARING") {
        await tx.posOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status: "READY", readyAt: new Date(), readyBy: req.userId ?? null } });
      }
      if (order.items.some((item) => item.addedAfterSend)) {
        await settleServedAdditions(tx, tid, order, req);
        await tx.posOrderItem.updateMany({ where: { orderId: order.id, addedAfterSend: true }, data: { addedAfterSend: false } });
        await mergeDuplicateOrderLines(tx, order.id, { includeFlagged: false });
      }
    });
  } catch (error) {
    console.error("[dispatch] could not skip the kitchen for order", orderId, error);
  }
}

/** After the write: store-dispatch locations request their ingredients now, and counter
 * locations print the barman a ticket of what was just posted. */
async function afterOrdersCreated(tid: string, orders: PosOrderFull[], userId: string | undefined) {
  await Promise.all(orders.map((order) => autoRequestDispatch(tid, order.id, userId)));
  await Promise.all(orders.map((order) => skipKitchenIfSet(tid, order.id, { userId })));
  await Promise.all(orders.map((order) => queueOrderTicket({ tenantId: tid, order, event: "NEW", after: order.items, by: userId })));
}

posRouter.post("/orders", async (req, res) => {
  const parsed = orderSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid order", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  if (await shiftPastBusinessDayCutover(tid, req.userId)) {
    res.status(409).json({ error: "Your shift has run past today's business-day cutover. Finish and pay out your open orders, then end your shift — new orders can't be started until then.", code: "SHIFT_PAST_BUSINESS_DAY" });
    return;
  }
  const tax = await taxSettingsFor(tid);
  let resolvedLines: ResolvedLine[];
  let menuItemsById: Awaited<ReturnType<typeof resolveMenuLines>>["menuItemsById"];
  let addonsById: Awaited<ReturnType<typeof resolveMenuLines>>["addonsById"];
  try {
    ({ lines: resolvedLines, menuItemsById, addonsById } = await resolveMenuLines(tid, parsed.data.items, tax));
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
  if (parsed.data.tableId) {
    const table = await prisma.table.findFirst({ where: { id: parsed.data.tableId, tenantId: tid, isActive: true } });
    if (!table) { res.status(400).json({ error: "Choose an active table from this property" }); return; }
    // A table can carry several separate, independently-billed orders at
    // once (a 6-seat table might have two couples each running their own
    // tab) — only a table that's actually out of service blocks a new one.
    if (table.status === "OUT_OF_SERVICE") { res.status(409).json({ error: "This table is out of service" }); return; }
  }

  const locationResult = await resolveEffectiveLocation(tid, req.userId, parsed.data.locationId);
  if ("error" in locationResult) { res.status(400).json({ error: locationResult.error }); return; }
  const { location } = locationResult;
  if (location && !location.canSellMenu) { res.status(409).json({ error: `${location.name} isn't set up to sell menu items` }); return; }
  const effectiveLocationId = location?.id ?? null;

  let orderGroups: (PreparedOrderGroup & { discount: number })[];
  try {
    const { here, elsewhere } = splitLinesByLocation(resolvedLines, menuItemsById, effectiveLocationId, await sellingLocationsFor(tid));
    const rawGroups = [...(here.length ? [{ location, lines: here }] : []), ...elsewhere.values()];
    const prepared = await Promise.all(rawGroups.map((group) => prepareOrderGroup(tid, group.location, group.lines, menuItemsById, addonsById)));
    // One discount for the whole bill, shared across the location orders by value; the last takes the rounding.
    const overallSubtotal = prepared.reduce((sum, group) => sum + group.lines.reduce((lineSum, line) => lineSum + lineSubtotal(line), 0), 0);
    let allocatedDiscount = 0;
    orderGroups = prepared.map((group, index) => {
      const groupSubtotal = group.lines.reduce((sum, line) => sum + lineSubtotal(line), 0);
      const discount = parsed.data.saleType === "COMPLIMENTARY" ? 0 : prepared.length === 1
        ? parsed.data.discount
        : index === prepared.length - 1
          ? money2(parsed.data.discount - allocatedDiscount)
          : money2(overallSubtotal > 0 ? parsed.data.discount * (groupSubtotal / overallSubtotal) : 0);
      allocatedDiscount += discount;
      return { ...group, discount };
    });
  } catch (error) {
    if (sendOrderError(res, error)) return;
    throw error;
  }

  let customerId: string | undefined;
  let billToReservationId: string | undefined;
  try {
    customerId = await resolveCustomerId(tid, parsed.data.customerId);
    if (parsed.data.reservationId) {
      const reservation = await resolveBillableReservation(tid, parsed.data.reservationId);
      billToReservationId = reservation!.id;
      // A tab picked to a room adopts that guest as its customer unless one
      // was explicitly chosen — same rule the settlement ROOM branch uses.
      customerId = customerId ?? reservation!.customerId;
    }
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
  // A complimentary order is given to its customer, so one must be attached -
  // every other sale (including a plain walk-in) is unaffected.
  if (parsed.data.saleType === "COMPLIMENTARY" && !customerId) { res.status(400).json({ error: "Choose a customer before posting this complimentary order" }); return; }

  try {
    const createdOrders = await prisma.$transaction(async (tx) => {
      const last = await tx.posOrder.findFirst({ where: { tenantId: tid }, orderBy: { orderNumber: "desc" }, select: { orderNumber: true } });
      const header: OrderHeader = {
        tableId: parsed.data.tableId,
        billGroupId: orderGroups.length > 1 ? randomBytes(12).toString("hex") : undefined,
        customerId,
        reservationId: billToReservationId,
        saleType: parsed.data.saleType,
        complimentaryReason: parsed.data.saleType === "COMPLIMENTARY" ? parsed.data.complimentaryReason : undefined,
        createdBy: req.userId,
        notes: parsed.data.notes,
      };
      const created: PosOrderFull[] = [];
      for (const [index, group] of orderGroups.entries()) {
        created.push(await createGroupOrder(tx, tid, (last?.orderNumber ?? 0) + index + 1, header, group, group.discount, req));
      }
      if (parsed.data.tableId) {
        await tx.table.updateMany({ where: { id: parsed.data.tableId }, data: { status: "OCCUPIED" } });
      }
      return created;
    });
    await afterOrdersCreated(tid, createdOrders, req.userId);
    const primary = createdOrders.find((order) => order.locationId === effectiveLocationId) ?? createdOrders[0];
    res.status(201).json({ order: withFinancials(primary, tax), linkedOrders: createdOrders.map((order) => withFinancials(order, tax)) });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return; }
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

/** Validates adding a round to one existing order (stock on hand, or postable to its
 * store) and returns the write to run once every part of the round has passed. */
async function prepareAddToOrder(
  tid: string,
  order: PosOrderFull,
  resolvedLines: ResolvedLine[],
  menuItemsById: MenuItemsById,
  addonsById: AddonsById,
  req: { userId?: string },
) {
  // Same menu item, same variant, same set of add-ons is the *same line* —
  // bump its quantity instead of stacking a duplicate row on the bill. A
  // different variant or add-on selection stays a separate line.
  const lineKey = (variantId: string | null | undefined, addons: { addonId: string }[]) =>
    `${variantId ?? ""}::${addons.map((a) => a.addonId).sort().join("|")}`;

  // Once an order has moved past OPEN, kitchen/bar has already engaged with
  // it once — adding more from here on is silent to them otherwise. Rather
  // than merge into an already-prepared line (which would blur "how many are
  // actually new"), each addition here becomes its own flagged row so the
  // "Updated orders" queue shows exactly what's new, nothing more. A
  // direct-serve location has no handover, so nothing there is flagged.
  const flagAsUpdate = order.status !== "OPEN" && order.location?.serveMode !== "DIRECT";

  // Catch a stock shortfall now, while the waiter can still swap the item -
  // not at Serve, after the kitchen has already cooked it. (A SERVED order
  // deducts immediately below, guarded; a store-dispatch location is checked
  // against the store when the kitchen requests the ingredients.)
  if (order.status !== "SERVED") {
    const addedRequirements = computeStockRequirements(resolvedLinesForStock(resolvedLines, menuItemsById, addonsById));
    if (dispatchRequired(order.location)) {
      await assertPostableToStore(tid, order.location, addedRequirements);
    } else {
      const addedStockLocationId = addedRequirements.size > 0 ? await resolveStockLocationId(tid, order.locationId) : null;
      if (addedStockLocationId && !sellsWithoutStock(order.location)) await prisma.$transaction((tx) => assertStockAvailable(tx, tid, addedRequirements, addedStockLocationId));
    }
  }

  return async () => {
    const updated = await prisma.$transaction(async (tx) => {
      for (const line of resolvedLines) {
        const key = lineKey(line.variantId, line.addons);
        // A line the store already dispatched for is never bumped in place - the extra would look covered.
        const existing = !flagAsUpdate ? order.items.find((row) => !row.dispatchRequestId && row.menuItemId === line.menuItemId && lineKey(row.variantId, row.addons) === key) : undefined;
        if (existing) {
          await tx.posOrderItem.update({ where: { id: existing.id }, data: { quantity: { increment: line.quantity } } });
          continue;
        }
        await tx.posOrderItem.create({
          data: {
            orderId: order.id,
            menuItemId: line.menuItemId,
            variantId: line.variantId,
            quantity: line.quantity,
            unitPrice: line.unitPrice,
            taxRate: line.taxRate,
            taxMode: line.taxMode,
            taxTreatment: line.taxTreatment,
            addedAfterSend: flagAsUpdate,
            addons: { create: line.addons.map((addon) => ({ addonId: addon.addonId, quantity: addon.quantity, unitPrice: addon.unitPrice })) },
          },
        });
      }
      if (order.status === "SERVED") {
        // At a store-dispatch location the kitchen shelf is empty until the store
        // dispatches, so this round follows the normal flow: the chef sees it,
        // requests it, the store sends only what it needs, and the stock is taken
        // when the chef marks it prepared (settleServedAdditions).
        const deferStock = dispatchRequired(order.location);
        const stockLocationId = deferStock ? null : await resolveStockLocationId(tid, order.locationId);
        if (!deferStock && !stockLocationId) throw statusError("No location is configured to hold stock for this order", 400);
        // Only the newly added items need deducting — the rest were already
        // committed when the order was first served. Reuses menuItemsById's
        // full variant list (with its own stockProduct) rather than just a
        // variantId, and addonsById for each add-on's own stock link — a
        // bare { quantity, menuItem } here (no variant/addons) previously
        // fell through to the parent item's own recipe/product, silently
        // deducting the wrong thing (or nothing) for every "another round"
        // added to an already-SERVED tab.
        const newItems: OrderItemForStock[] = resolvedLines.map((line) => {
          const mi = menuItemsById.get(line.menuItemId)!;
          const variant = line.variantId ? mi.variants.find((v) => v.id === line.variantId) ?? null : null;
          return {
            quantity: line.quantity,
            menuItem: mi,
            variant,
            addons: line.addons.map((a) => ({ quantity: a.quantity, addon: addonsById.get(a.addonId)! })),
          };
        });
        if (stockLocationId) await deductStockForOrder(tx, tid, computeStockRequirements(newItems), stockLocationId, order.orderNumber, req);
        // Only the newly added round is a new sale — the rest was recorded when the order was served.
        await recordMenuLedger(tx, {
          tenantId: tid,
          type: order.saleType === "COMPLIMENTARY" ? "COMPLIMENTARY" : "SALE",
          order,
          by: req.userId,
          lines: resolvedLines.map((line) => {
            const mi = menuItemsById.get(line.menuItemId)!;
            const variant = line.variantId ? mi.variants.find((v) => v.id === line.variantId) ?? null : null;
            const addons = line.addons.map((a) => ({ quantity: a.quantity, unitPrice: a.unitPrice, name: addonsById.get(a.addonId)?.name ?? "Add-on" }));
            return {
              menuItemId: line.menuItemId,
              itemName: mi.name,
              variantName: variant?.name ?? null,
              addonsNote: addons.length ? addons.map((a) => `${a.name}${a.quantity > 1 ? ` x${a.quantity}` : ""}`).join(", ") : null,
              quantity: line.quantity,
              unitPrice: Number(line.unitPrice) + addons.reduce((s, a) => s + Number(a.unitPrice) * a.quantity, 0),
            };
          }),
        });
      }
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    await autoRequestDispatch(tid, order.id, req.userId);
    await skipKitchenIfSet(tid, order.id, req);
    await queueOrderTicket({ tenantId: tid, order: updated, event: "UPDATED", before: order.items, after: updated.items, by: req.userId });
    return updated;
  };
}

/** Adds more items to a still-open FOOD order — another round, more food —
 * before it's finally settled. Food/Bar only: Products/Services sales are
 * one-shot, created and settled together, with no "keep adding" moment.
 * Routed like a new order: a line another location makes goes onto that
 * location's linked order on the same bill (opened now if there isn't one),
 * so a drink added to a restaurant tab goes to the bar counter, not the store. */
posRouter.post("/orders/:id/items", async (req, res) => {
  const parsed = addItemsSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid items", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (!ownsOrder(order, req)) { res.status(403).json({ error: "You can only add items to your own orders" }); return; }
  if (order.channel !== "FOOD") { res.status(409).json({ error: "Only food/bar orders can have items added after the fact" }); return; }
  if (["COMPLETED", "CANCELLED"].includes(order.status)) { res.status(409).json({ error: "This order is already finalized — start a new one instead" }); return; }

  const tax = await taxSettingsFor(tid);
  try {
    const { lines: resolvedLines, menuItemsById, addonsById } = await resolveMenuLines(tid, parsed.data.items, tax);
    const { here, elsewhere } = splitLinesByLocation(resolvedLines, menuItemsById, order.locationId, await sellingLocationsFor(tid));

    // Every part of the round is checked before anything is written.
    const linked = elsewhere.size > 0 && order.billGroupId
      ? await prisma.posOrder.findMany({ where: { tenantId: tid, billGroupId: order.billGroupId, id: { not: order.id }, channel: "FOOD", status: { notIn: ["COMPLETED", "CANCELLED", "PENDING_CANCELLATION"] } }, include: orderInclude })
      : [];
    const writes: (() => Promise<PosOrderFull>)[] = [];
    if (here.length) writes.push(await prepareAddToOrder(tid, order, here, menuItemsById, addonsById, req));
    const newGroups: PreparedOrderGroup[] = [];
    for (const group of elsewhere.values()) {
      const existing = linked.find((other) => other.locationId === group.location.id && ownsOrder(other, req));
      if (existing) writes.push(await prepareAddToOrder(tid, existing, group.lines, menuItemsById, addonsById, req));
      else newGroups.push(await prepareOrderGroup(tid, group.location, group.lines, menuItemsById, addonsById));
    }

    const touched: PosOrderFull[] = [];
    for (const write of writes) touched.push(await write());
    if (newGroups.length) {
      const billGroupId = order.billGroupId ?? randomBytes(12).toString("hex");
      const header: OrderHeader = {
        tableId: order.tableId,
        billGroupId,
        customerId: order.customerId,
        reservationId: order.reservationId,
        saleType: order.saleType,
        complimentaryReason: order.complimentaryReason,
        complimentaryRecipientName: order.complimentaryRecipientName,
        createdBy: order.createdBy ?? req.userId,
      };
      const created = await prisma.$transaction(async (tx) => {
        if (!order.billGroupId) await tx.posOrder.update({ where: { id: order.id }, data: { billGroupId } });
        const last = await tx.posOrder.findFirst({ where: { tenantId: tid }, orderBy: { orderNumber: "desc" }, select: { orderNumber: true } });
        const orders: PosOrderFull[] = [];
        for (const [index, group] of newGroups.entries()) {
          orders.push(await createGroupOrder(tx, tid, (last?.orderNumber ?? 0) + index + 1, header, group, 0, req));
        }
        return orders;
      });
      await afterOrdersCreated(tid, created, req.userId);
      touched.push(...created);
    }

    const primary = touched.find((touchedOrder) => touchedOrder.id === order.id)
      ?? await prisma.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    const linkedOrders = touched.filter((touchedOrder) => touchedOrder.id !== order.id);
    res.status(201).json({ order: withFinancials(primary, tax), linkedOrders: linkedOrders.map((linkedOrder) => withFinancials(linkedOrder, tax)) });
  } catch (error) {
    if (sendOrderError(res, error)) return;
    throw error;
  }
});

/** Reconciles stock when a line on an already-SERVED order changes: pushes
 * out the extra where consumption went up, returns stock where it went down.
 * Only quantity affects this — a variant or add-on swap doesn't change the
 * recipe. Throws "Not enough X" (→ 409) if a top-up can't be covered. */
async function applyStockDelta(
  tx: Prisma.TransactionClient,
  tid: string,
  locationId: string,
  before: Map<string, { quantity: number; name: string }>,
  after: Map<string, { quantity: number; name: string }>,
  orderNumber: number,
  req: { userId?: string },
) {
  const kitchen = await tx.location.findUnique({ where: { id: locationId }, select: { serveMode: true, requireStoreDispatch: true } });
  if (dispatchRequired(kitchen)) return; // the store consumed it at dispatch
  before = await perSaleRequirements(tx, tid, before);
  after = await perSaleRequirements(tx, tid, after);
  const productIds = new Set([...before.keys(), ...after.keys()]);
  for (const productId of productIds) {
    const b = before.get(productId);
    const a = after.get(productId);
    const name = a?.name ?? b?.name ?? "stock";
    const delta = (a?.quantity ?? 0) - (b?.quantity ?? 0);
    if (delta === 0) continue;
    try {
      await recordStockMovement(tx, {
        tenantId: tid, productId, locationId,
        type: delta > 0 ? "SALE" : "RETURN",
        quantity: -delta,
        note: `POS order #${orderNumber} line ${delta > 0 ? "increased" : "reduced"}`,
        sourceType: "POS_ORDER", sourceRefId: String(orderNumber),
        performedBy: req.userId ?? null, label: name,
      });
    } catch (error) {
      if (error instanceof InsufficientStockError) throw new Error(`Not enough ${name} at this location`);
      throw error;
    }
  }
}

/** Edits one line on a still-open order — swap the size/variant, add or drop
 * add-ons, change the quantity. Menu-item lines only. Re-validates and
 * re-prices against the current menu (and re-snapshots its tax), and on a
 * serve-now order reconciles the stock difference. */
posRouter.patch("/orders/:id/items/:itemId", async (req, res) => {
  const parsed = editItemSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid change", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (!ownsOrder(order, req)) { res.status(403).json({ error: "You can only edit your own orders" }); return; }
  if (order.channel !== "FOOD") { res.status(409).json({ error: "Only food/bar order lines can be edited here" }); return; }
  if (["COMPLETED", "CANCELLED"].includes(order.status)) { res.status(409).json({ error: "This order is finalized — it can't be changed" }); return; }
  if (order.servedAt || order.status === "SERVED") {
    res.status(409).json({ error: "Served order lines are locked. Add a new round, or request a return for served items." });
    return;
  }
  const existing = order.items.find((row) => row.id === req.params.itemId);
  if (!existing) { res.status(404).json({ error: "That line isn't on this order" }); return; }
  if (!existing.menuItemId) { res.status(409).json({ error: "Only menu-item lines can be edited" }); return; }

  // Once the kitchen has asked the store for a line's ingredients, changing what
  // it needs would leave the dispatch out of step. Fewer of the same thing is fine;
  // anything else is a new round (or remove the line).
  if (existing.dispatchRequestId && existing.dispatchRequest?.status !== "REQUESTED") {
    const sameShape = ("variantId" in parsed.data ? (parsed.data.variantId ?? null) : existing.variantId) === existing.variantId
      && (parsed.data.addons === undefined || JSON.stringify(parsed.data.addons.map((a) => [a.addonId, a.quantity]).sort()) === JSON.stringify(existing.addons.map((a) => [a.addonId, a.quantity]).sort()));
    if (!sameShape || (parsed.data.quantity ?? existing.quantity) > existing.quantity) {
      res.status(409).json({ error: "The store already handled the ingredients for this line. Add the extra as a new item instead." });
      return;
    }
  }

  const desired: OrderLineInput = {
    menuItemId: existing.menuItemId,
    variantId: ("variantId" in parsed.data ? parsed.data.variantId : existing.variantId) ?? undefined,
    quantity: parsed.data.quantity ?? existing.quantity,
    addons: parsed.data.addons ?? existing.addons.map((a) => ({ addonId: a.addonId, quantity: a.quantity })),
  };

  const tax = await taxSettingsFor(tid);
  let resolved: ResolvedLine;
  let menuItemsById: Awaited<ReturnType<typeof resolveMenuLines>>["menuItemsById"];
  let addonsById: Awaited<ReturnType<typeof resolveMenuLines>>["addonsById"];
  try {
    const out = await resolveMenuLines(tid, [desired], tax);
    resolved = out.lines[0];
    menuItemsById = out.menuItemsById;
    addonsById = out.addonsById;
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      if (order.status === "SERVED") {
        const stockLocationId = await resolveStockLocationId(tid, order.locationId);
        if (!stockLocationId) throw Object.assign(new Error("No location is configured to hold stock for this order"), { status: 400 });
        const mi = menuItemsById.get(existing.menuItemId!)!;
        const beforeVariant = existing.variantId ? mi.variants.find((v) => v.id === existing.variantId) ?? null : null;
        const afterVariant = resolved.variantId ? mi.variants.find((v) => v.id === resolved.variantId) ?? null : null;
        const before = computeStockRequirements([{ quantity: existing.quantity, menuItem: mi, variant: beforeVariant, addons: existing.addons }]);
        const after = computeStockRequirements([{
          quantity: resolved.quantity, menuItem: mi, variant: afterVariant,
          addons: resolved.addons.map((a) => ({ quantity: a.quantity, addon: addonsById.get(a.addonId)! })),
        }]);
        await applyStockDelta(tx, tid, stockLocationId, before, after, order.orderNumber, req);
      }
      await tx.posOrderItemAddon.deleteMany({ where: { orderItemId: existing.id } });
      await tx.posOrderItem.update({
        where: { id: existing.id },
        data: {
          variantId: resolved.variantId ?? null,
          quantity: resolved.quantity,
          unitPrice: resolved.unitPrice,
          taxRate: resolved.taxRate,
          taxMode: resolved.taxMode,
          taxTreatment: resolved.taxTreatment,
          // A bumped quantity on a ticket kitchen/bar already started is the
          // same "silent change" as adding a new line — flag it so it shows
          // in the "Updated orders" queue too. A same-or-lower quantity, or
          // an order still OPEN, needs no flag: kitchen hasn't touched it, or
          // there's nothing extra to prepare.
          ...(order.status !== "OPEN" && resolved.quantity > existing.quantity ? { addedAfterSend: true } : {}),
          addons: { create: resolved.addons.map((addon) => ({ addonId: addon.addonId, quantity: addon.quantity, unitPrice: addon.unitPrice })) },
        },
      });
      // The store hasn't answered yet: keep its request in step with the edited line.
      if (existing.dispatchRequestId && existing.dispatchRequest?.status === "REQUESTED") await refreshOpenRequest(tx, tid, existing.dispatchRequestId);
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    await queueOrderTicket({ tenantId: tid, order: updated, event: "UPDATED", before: order.items, after: updated.items, by: req.userId });
    // An edit that leaves nothing waiting on the store moves a skip-kitchen order on to Ready.
    await skipKitchenIfSet(tid, order.id, req);
    const current = await prisma.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    res.status(200).json({ order: withFinancials(current, tax) });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return; }
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

/** Removes one line from a still-open order. Returns its stock on a serve-now
 * order. An order can't be emptied this way — cancel it instead. */
posRouter.delete("/orders/:id/items/:itemId", async (req, res) => {
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (!ownsOrder(order, req)) { res.status(403).json({ error: "You can only edit your own orders" }); return; }
  if (order.channel !== "FOOD") { res.status(409).json({ error: "Only food/bar order lines can be edited here" }); return; }
  if (["COMPLETED", "CANCELLED"].includes(order.status)) { res.status(409).json({ error: "This order is finalized — it can't be changed" }); return; }
  if (order.servedAt || order.status === "SERVED") {
    res.status(409).json({ error: "Served order lines are locked. Request a return instead." });
    return;
  }
  const existing = order.items.find((row) => row.id === req.params.itemId);
  if (!existing) { res.status(404).json({ error: "That line isn't on this order" }); return; }
  if (order.items.length <= 1) { res.status(409).json({ error: "Cancel the order instead of removing its only line" }); return; }

  const tax = await taxSettingsFor(tid);
  try {
    const updated = await prisma.$transaction(async (tx) => {
      if (order.status === "SERVED" && existing.menuItem) {
        const stockLocationId = await resolveStockLocationId(tid, order.locationId);
        if (!stockLocationId) throw Object.assign(new Error("No location is configured to hold stock for this order"), { status: 400 });
        const before = computeStockRequirements([{ quantity: existing.quantity, menuItem: existing.menuItem, variant: existing.variant, addons: existing.addons }]);
        await applyStockDelta(tx, tid, stockLocationId, before, new Map(), order.orderNumber, req);
      }
      await tx.posOrderItem.delete({ where: { id: existing.id } });
      if (existing.dispatchRequestId && existing.dispatchRequest?.status === "REQUESTED") await refreshOpenRequest(tx, tid, existing.dispatchRequestId);
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    await queueOrderTicket({ tenantId: tid, order: updated, event: "UPDATED", before: order.items, after: updated.items, by: req.userId });
    // An edit that leaves nothing waiting on the store moves a skip-kitchen order on to Ready.
    await skipKitchenIfSet(tid, order.id, req);
    const current = await prisma.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    res.status(200).json({ order: withFinancials(current, tax) });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return; }
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});


function resolvedLinesForStock(
  lines: ResolvedLine[],
  menuItemsById: Map<string, Prisma.MenuItemGetPayload<{ include: typeof menuLineInclude }>>,
  addonsById: Map<string, Prisma.AddonGetPayload<{ select: typeof addonStockSelect }>>,
): OrderItemForStock[] {
  return lines.map((line) => {
    const mi = menuItemsById.get(line.menuItemId)!;
    const variant = line.variantId ? mi.variants.find((v) => v.id === line.variantId) ?? null : null;
    return {
      quantity: line.quantity,
      menuItem: mi,
      variant,
      addons: line.addons.map((a) => ({ quantity: a.quantity, addon: addonsById.get(a.addonId)! })),
    };
  });
}

/** Marks a READY order served — the point the ingredients are actually gone,
 * consumed from the order's own location's stock. Order stays open on the
 * table's tab until it's paid. For a KITCHEN-mode order this is just the
 * waiter picking food up from the pass — anyone can do it. For a
 * COUNTER-mode order (no kitchen prep, born straight at READY) this IS the
 * counter's approval step, so it's gated to whoever holds
 * POS_APPROVE_COUNTER that shift — not tied to a fixed account, since who's
 * on counter duty changes day to day. */
async function assertPostableToStore(
  tid: string,
  location: { id: string; serveMode: string; requireStoreDispatch: boolean; dispatchFromLocationId: string | null; allowOutOfStockOrders: boolean } | null,
  requirements: Map<string, { quantity: number; name: string }>,
) {
  if (requirements.size === 0 || !location || !dispatchRequired(location) || location.allowOutOfStockOrders) return;
  const storeId = await supplyingStoreId(tid, location);
  if (!storeId) throw Object.assign(new Error("No store is set up to supply this kitchen"), { status: 409 });
  await prisma.$transaction((tx) => assertStockAvailable(tx, tid, requirements, storeId));
}

async function assertStockAvailable(
  tx: Prisma.TransactionClient,
  tid: string,
  requirements: Map<string, { quantity: number; name: string }>,
  locationId: string,
) {
  for (const [productId, requirement] of await perSaleRequirements(tx, tid, requirements)) {
    const row = await tx.productStock.findUnique({
      where: { tenantId_productId_locationId: { tenantId: tid, productId, locationId } },
      select: { quantity: true },
    });
    if (Number(row?.quantity ?? 0) < requirement.quantity) {
      throw Object.assign(new Error(`Not enough ${requirement.name} at this location — transfer more stock in`), { status: 409 });
    }
  }
}

posRouter.patch("/orders/:id/serve", async (req, res) => {
  const tid = tenantIdFor(req);
  let activeOrder = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid, status: "READY" }, include: orderInclude });
  if (!activeOrder) { res.status(404).json({ error: "Ready order not found" }); return; }

  const serveMode = activeOrder.location?.serveMode ?? "KITCHEN";
  if (serveMode === "COUNTER") {
    const allowed = await hasPermission(tid, req.userId, "POS_APPROVE_COUNTER");
    if (!allowed) { res.status(403).json({ error: "You don't have permission to approve counter orders" }); return; }
  } else if (serveMode === "KITCHEN") {
    const superAdmin = await isSuperAdminUser(tid, req.userId);
    if (!superAdmin && !ownsOrder(activeOrder, req)) {
      res.status(403).json({ error: "Only the waiter who owns this kitchen order can mark it served" });
      return;
    }
  } else {
    res.status(409).json({ error: "This location serves orders instantly; there is no handoff to approve" });
    return;
  }

  let dispatch = orderDispatchInfo(activeOrder, await untrackedProductIds(prisma, tid, activeOrder.items));
  if (!dispatch.clear && dispatch.state === "NEEDS_REQUEST" && await repairWithdrawnDispatch(tid, activeOrder.id)) {
    activeOrder = await prisma.posOrder.findFirstOrThrow({ where: { id: activeOrder.id, tenantId: tid }, include: orderInclude });
    dispatch = orderDispatchInfo(activeOrder, await untrackedProductIds(prisma, tid, activeOrder.items));
  }
  if (!dispatch.clear) {
    res.status(409).json({ error: dispatch.state === "WAITING" ? "The kitchen is still waiting for the store to dispatch the added items" : "The added items haven't been requested from the store yet", code: "DISPATCH_REQUIRED" });
    return;
  }

  const stockLocationId = await resolveStockLocationId(tid, activeOrder.locationId);
  if (!stockLocationId) { res.status(400).json({ error: "No location is configured to hold stock for this order" }); return; }

  const tax = await taxSettingsFor(tid);
  const requirements = computeStockRequirements(activeOrder.items);

  try {
    await prisma.$transaction(async (tx) => {
      // Claims the row before touching stock — a conditional update, not a
      // plain one, so a second concurrent tap (slow connection, an eager
      // waiter and counter both hitting Serve) finds 0 rows still READY and
      // aborts here instead of both requests deducting stock for the same
      // order.
      const claimed = await tx.posOrder.updateMany({ where: { id: activeOrder.id, status: "READY" }, data: { status: "SERVED", servedAt: new Date() } });
      if (claimed.count === 0) throw Object.assign(new Error("This order was already served"), { status: 409 });
      await deductStockForOrder(tx, tid, requirements, stockLocationId, activeOrder.orderNumber, req);
      await recordMenuLedger(tx, { tenantId: tid, type: activeOrder.saleType === "COMPLIMENTARY" ? "COMPLIMENTARY" : "SALE", order: activeOrder, lines: menuLedgerLinesFromItems(activeOrder.items), by: req.userId });
      // Serving hands over every line, including any round added after the
      // order was sent — so the "updated" flags are done with. Then tidy
      // identical rounds into one line.
      await tx.posOrderItem.updateMany({ where: { orderId: activeOrder.id, addedAfterSend: true }, data: { addedAfterSend: false } });
      await mergeDuplicateOrderLines(tx, activeOrder.id, { includeFlagged: false });
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return; }
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }

  res.status(200).json({ order: withFinancials(await prisma.posOrder.findUniqueOrThrow({ where: { id: activeOrder.id }, include: orderInclude }), tax) });
});

/** The counter/bar (or kitchen, or whoever hands things over) confirms the
 * lines added after the order was sent have been prepared and handed over —
 * clears the "updated" flags and folds identical lines together. This is the
 * POS-side twin of PATCH /kitchen/orders/:id/ack-updates, which needs the
 * Kitchen module a bar-only tenant doesn't have. At a Counter-mode location
 * it's gated to POS_APPROVE_COUNTER, same as serving there. */
posRouter.patch("/orders/:id/ack-updates", async (req, res) => {
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid, status: { notIn: ["COMPLETED", "CANCELLED"] } }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (order.location?.serveMode === "COUNTER" && !(await hasPermission(tid, req.userId, "POS_APPROVE_COUNTER"))) {
    res.status(403).json({ error: "You don't have permission to confirm counter orders" });
    return;
  }
  try {
    await prisma.$transaction(async (tx) => {
      await settleServedAdditions(tx, tid, order, req);
      await tx.posOrderItem.updateMany({ where: { orderId: order.id, addedAfterSend: true }, data: { addedAfterSend: false } });
      await mergeDuplicateOrderLines(tx, order.id, { includeFlagged: false });
    });
  } catch (error) {
    if (error instanceof DispatchError) { res.status(error.status).json({ error: error.message, code: error.code }); return; }
    if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return; }
    throw error;
  }
  const [updated, tax] = await Promise.all([
    prisma.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude }),
    taxSettingsFor(tid),
  ]);
  res.status(200).json({ order: withFinancials(updated, tax) });
});

// Given to the order's customer (required, may be attached here); the reason is optional.
const makeComplimentarySchema = z.object({
  reason: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().max(255).optional()),
  customerId: z.string().trim().min(1).optional(),
});

/** Super Admin: an order rung up as a sale that was really given away (common at the bar
 * and club) becomes complimentary. Unpaid orders only - nothing to reverse. Stock is
 * untouched (it was consumed either way); the menu ledger rows the serve wrote as SALE
 * become COMPLIMENTARY, and reports and shift totals follow the order's sale type. */
posRouter.post("/orders/:id/make-complimentary", async (req, res) => {
  const parsed = makeComplimentarySchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid complimentary details", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  if (!(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "Only a Super Admin can make an order complimentary" }); return; }
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (order.saleType === "COMPLIMENTARY") { res.status(409).json({ error: "This order is already complimentary" }); return; }
  if (order.channel !== "FOOD") { res.status(409).json({ error: "Only food/bar orders can be made complimentary" }); return; }
  if (!["OPEN", "PREPARING", "READY", "SERVED"].includes(order.status)) { res.status(409).json({ error: "Only an order that hasn't been completed or cancelled can be made complimentary" }); return; }
  if (order.payments.length > 0) { res.status(409).json({ error: "This order already has a payment. Refund it first; only unpaid orders can be made complimentary." }); return; }
  if (order.billedToRoomAt) { res.status(409).json({ error: "This order is charged to a room. Remove it from the room bill first." }); return; }
  let customerId = order.customerId;
  try {
    if (parsed.data.customerId) customerId = (await resolveCustomerId(tid, parsed.data.customerId)) ?? customerId;
  } catch (error) {
    if (sendOrderError(res, error)) return;
    throw error;
  }
  if (!customerId) { res.status(400).json({ error: "Attach a customer before making this order complimentary" }); return; }

  const tax = await taxSettingsFor(tid);
  const by = (await employeeName(prisma, tid, req.userId)) ?? "a Super Admin";
  const updated = await prisma.$transaction(async (tx) => {
    // A comp can't be settled as part of a linked bill, so it leaves the group (and a group of one is no group).
    if (order.billGroupId) {
      const rest = await tx.posOrder.findMany({ where: { tenantId: tid, billGroupId: order.billGroupId, id: { not: order.id } }, select: { id: true } });
      if (rest.length === 1) await tx.posOrder.update({ where: { id: rest[0].id }, data: { billGroupId: null } });
    }
    await tx.posOrder.update({
      where: { id: order.id },
      data: {
        saleType: "COMPLIMENTARY",
        complimentaryReason: parsed.data.reason ?? null,
        customerId,
        discount: 0,
        paymentStatus: "PAID",
        billGroupId: null,
        notes: [order.notes, `Switched from sale to complimentary by ${by} on ${new Date().toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })}.`].filter(Boolean).join("\n"),
      },
    });
    // What the serve recorded as sold is now recorded as given away.
    await tx.menuLedgerEntry.updateMany({ where: { tenantId: tid, orderId: order.id, type: "SALE" }, data: { type: "COMPLIMENTARY" } });
    await logActivity(tx, req, { area: "POS", action: "pos.order.make_complimentary", target: orderTarget(order), locationId: order.locationId, reason: parsed.data.reason ?? null, summary: `Made Order #${order.orderNumber} complimentary - ${kes(computeOrderFinancials(order, tax).total)} no longer to be paid` });
    return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
  });
  res.status(200).json({ order: withFinancials(updated, tax) });
});

/** Super Admin: the reverse - a complimentary order (switched, or posted as one by
 * mistake) becomes a sale again with its full amount to pay. Active orders only; a
 * completed comp stays as it is. */
posRouter.post("/orders/:id/make-sale", async (req, res) => {
  const tid = tenantIdFor(req);
  if (!(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "Only a Super Admin can turn a complimentary order into a sale" }); return; }
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (order.saleType !== "COMPLIMENTARY") { res.status(409).json({ error: "This order is already a sale" }); return; }
  if (!["OPEN", "PREPARING", "READY", "SERVED"].includes(order.status)) { res.status(409).json({ error: "Only an active order can be switched back to a sale - a completed one stays complimentary" }); return; }

  const tax = await taxSettingsFor(tid);
  const by = (await employeeName(prisma, tid, req.userId)) ?? "a Super Admin";
  const updated = await prisma.$transaction(async (tx) => {
    await tx.posOrder.update({
      where: { id: order.id },
      data: {
        saleType: "SALE",
        complimentaryReason: null,
        complimentaryRecipientName: null,
        paymentStatus: "UNPAID",
        notes: [order.notes, `Switched from complimentary to sale by ${by} on ${new Date().toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })}.`].filter(Boolean).join("\n"),
      },
    });
    // What the serve recorded as given away is now recorded as sold.
    await tx.menuLedgerEntry.updateMany({ where: { tenantId: tid, orderId: order.id, type: "COMPLIMENTARY" }, data: { type: "SALE" } });
    await logActivity(tx, req, { area: "POS", action: "pos.order.make_sale", target: orderTarget(order), locationId: order.locationId, summary: `Turned complimentary Order #${order.orderNumber} back into a sale` });
    return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
  });
  res.status(200).json({ order: withFinancials(updated, tax) });
});

const splitBillSchema = z.object({
  // Each entry becomes a new bill: which lines move to it, and how many of each.
  bills: z.array(z.object({
    lines: z.array(z.object({ itemId: z.string().min(1), quantity: z.coerce.number().int().min(1) })).min(1),
  })).min(1).max(20),
});

/** Super Admin: people who drank on one tab each want their own bill. Moves chosen
 * lines (or part of a line's quantity) off a served, unpaid bill onto new bills, each
 * with its own order number, paid and printed separately. Stock and the menu ledger
 * are untouched - the items were already made and served; only who pays changes. */
posRouter.post("/orders/:id/split", async (req, res) => {
  const parsed = splitBillSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Choose the items for each new bill", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  if (!(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "Only a Super Admin can split a bill" }); return; }
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (order.channel !== "FOOD") { res.status(409).json({ error: "Only food/bar bills can be split" }); return; }
  if (order.status !== "SERVED") { res.status(409).json({ error: "Only a served bill can be split - serve it first" }); return; }
  if (order.payments.length > 0) { res.status(409).json({ error: "This bill already has a payment. Only unpaid bills can be split." }); return; }
  if (order.billedToRoomAt) { res.status(409).json({ error: "This bill is charged to a room and can't be split" }); return; }
  if (hasPendingReturnRequests(order)) { res.status(409).json({ error: "Approve or reject the pending return first" }); return; }
  if (order.items.some((item) => item.addedAfterSend)) { res.status(409).json({ error: "Some added items haven't been handed over yet - serve them first" }); return; }

  // What leaves the bill, line by line, and what's left behind.
  const moving = new Map<string, number>();
  for (const bill of parsed.data.bills) for (const line of bill.lines) moving.set(line.itemId, (moving.get(line.itemId) ?? 0) + line.quantity);
  for (const [itemId, quantity] of moving) {
    const item = order.items.find((row) => row.id === itemId);
    if (!item) { res.status(400).json({ error: "One of the items isn't on this bill" }); return; }
    if (quantity > item.quantity) { res.status(400).json({ error: `Only ${item.quantity} of ${item.menuItem?.name ?? "an item"} on this bill` }); return; }
  }
  const leftBehind = order.items.reduce((sum, item) => sum + item.quantity - (moving.get(item.id) ?? 0), 0);
  if (leftBehind < 1) { res.status(400).json({ error: "Leave at least one item on the original bill" }); return; }
  // A discount stays on the original bill, which must still be worth at least that much.
  const lineValue = (item: (typeof order.items)[number], quantity: number) =>
    (Number(item.unitPrice) + item.addons.reduce((sum, addon) => sum + Number(addon.unitPrice) * addon.quantity, 0)) * quantity;
  const remainingValue = order.items.reduce((sum, item) => sum + lineValue(item, item.quantity - (moving.get(item.id) ?? 0)), 0);
  if (Number(order.discount) > remainingValue + 0.01) { res.status(409).json({ error: "The bill's discount is more than what would be left on it. Remove the discount first." }); return; }

  const tax = await taxSettingsFor(tid);
  const by = (await employeeName(prisma, tid, req.userId)) ?? "a Super Admin";
  try {
    const created = await prisma.$transaction(async (tx) => {
      const last = await tx.posOrder.findFirst({ where: { tenantId: tid }, orderBy: { orderNumber: "desc" }, select: { orderNumber: true } });
      // Lines are cut down as they move, so track what each still holds.
      const remaining = new Map(order.items.map((item) => [item.id, item.quantity]));
      const bills: PosOrderFull[] = [];
      for (const [index, bill] of parsed.data.bills.entries()) {
        const newOrder = await tx.posOrder.create({
          data: {
            tenantId: tid,
            orderNumber: (last?.orderNumber ?? 0) + index + 1,
            channel: order.channel,
            tableId: order.tableId,
            locationId: order.locationId,
            createdBy: order.createdBy,
            saleType: order.saleType,
            customerId: order.saleType === "COMPLIMENTARY" ? order.customerId : undefined,
            complimentaryReason: order.complimentaryReason,
            complimentaryRecipientName: order.complimentaryRecipientName,
            status: "SERVED",
            servedAt: order.servedAt,
            readyAt: order.readyAt,
            preparingBy: order.preparingBy,
            readyBy: order.readyBy,
            paymentStatus: order.saleType === "COMPLIMENTARY" ? "PAID" : "UNPAID",
            // Same business day as the bill it came from.
            createdAt: order.createdAt,
            notes: `Split from order #${order.orderNumber} by ${by} on ${new Date().toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })}.`,
          },
        });
        for (const line of bill.lines) {
          const item = order.items.find((row) => row.id === line.itemId)!;
          const left = remaining.get(item.id)!;
          if (line.quantity >= left) {
            // The whole (rest of the) line moves.
            await tx.posOrderItem.update({ where: { id: item.id }, data: { orderId: newOrder.id } });
            remaining.set(item.id, 0);
          } else {
            await tx.posOrderItem.update({ where: { id: item.id }, data: { quantity: left - line.quantity } });
            remaining.set(item.id, left - line.quantity);
            await tx.posOrderItem.create({
              data: {
                orderId: newOrder.id,
                menuItemId: item.menuItemId,
                variantId: item.variantId,
                productId: item.productId,
                serviceId: item.serviceId,
                serviceVariantId: item.serviceVariantId,
                quantity: line.quantity,
                unitPrice: item.unitPrice,
                taxRate: item.taxRate,
                taxMode: item.taxMode,
                taxTreatment: item.taxTreatment,
                unitCost: item.unitCost,
                listPrice: item.listPrice,
                priceOverrideReason: item.priceOverrideReason,
                priceOverriddenBy: item.priceOverriddenBy,
                dispatchRequestId: item.dispatchRequestId,
                addons: { create: item.addons.map((addon) => ({ addonId: addon.addonId, quantity: addon.quantity, unitPrice: addon.unitPrice })) },
              },
            });
          }
        }
        bills.push(await tx.posOrder.findUniqueOrThrow({ where: { id: newOrder.id }, include: orderInclude }));
      }
      await tx.posOrder.update({
        where: { id: order.id },
        data: { notes: [order.notes, `Split into ${bills.map((b) => `#${b.orderNumber}`).join(", ")} by ${by} on ${new Date().toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })}.`].filter(Boolean).join("\n") },
      });
      await logActivity(tx, req, { area: "POS", action: "pos.order.split", target: orderTarget(order), locationId: order.locationId, summary: `Split Order #${order.orderNumber} into new bills ${bills.map((b) => `#${b.orderNumber}`).join(", ")}` });
      return bills;
    });
    const original = await prisma.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    res.status(201).json({ order: withFinancials(original, tax), newOrders: created.map((bill) => withFinancials(bill, tax)) });
  } catch (error) {
    if (sendOrderError(res, error)) return;
    throw error;
  }
});

posRouter.delete("/orders/:id/revert", async (req, res) => {
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  // A retail or service sale is created already SERVED and paid in a second step; if that step
  // fails the till withdraws it (no payment yet) and puts back whatever stock it consumed.
  const unpaidRetailSale = (order.channel === "SERVICES" || order.channel === "PRODUCTS") && order.status === "SERVED" && order.payments.length === 0;
  if (order.channel === "FOOD" && dispatchRequired(order.location)) {
    res.status(409).json({ error: "Orders posted to the store cannot be reverted. Request a return instead." });
    return;
  }
  // Posted to a counter = handed to the barman: from then on it's a return or Super Admin.
  if (!unpaidRetailSale && order.location?.serveMode === "COUNTER") {
    res.status(409).json({ error: "Orders posted to the counter cannot be reverted. Request a return instead." });
    return;
  }
  // Once the kitchen has started an order it can no longer be reverted.
  if (!unpaidRetailSale && (order.status !== "OPEN" || order.servedAt)) {
    res.status(409).json({ error: "The kitchen has already started this order, so it can't be reverted" });
    return;
  }
  if (order.payments.length > 0) {
    res.status(409).json({ error: "This order already has payments recorded and cannot be reverted" });
    return;
  }
  const canRevert = order.createdBy === req.userId || await canSeeAllOrders(tid, req.userId);
  if (!canRevert) { res.status(403).json({ error: "You can only revert your own undeducted orders" }); return; }
  try {
    await prisma.$transaction(async (tx) => {
      if (unpaidRetailSale && order.channel === "SERVICES") {
        const consumed = computeStockRequirements(order.items);
        const stockLocationId = consumed.size > 0 ? await resolveStockLocationId(tid, order.locationId) : null;
        if (stockLocationId) await applyStockDelta(tx, tid, stockLocationId, consumed, new Map(), order.orderNumber, req);
      }
      // A product sale took its stock line by line at creation; each of those ledger rows is undone exactly.
      if (unpaidRetailSale && order.channel === "PRODUCTS") {
        const sold = await tx.inventoryMovement.findMany({
          where: { tenantId: tid, sourceType: "POS_ORDER", sourceRefId: order.id, type: "SALE" },
          select: { productId: true, locationId: true, quantity: true, product: { select: { name: true } } },
        });
        for (const row of sold) {
          await recordStockMovement(tx, {
            tenantId: tid, productId: row.productId, locationId: row.locationId, type: "RETURN", quantity: -Number(row.quantity),
            note: `Returned: unpaid POS order #${order.orderNumber} was withdrawn`,
            sourceType: "POS_ORDER_REVERT", sourceRefId: order.id, performedBy: req.userId ?? null, label: row.product.name,
          });
        }
      }
      // Stock the store already sent for this order's dispatches goes back into the
      // store through the ledger, so a reverted order never leaves the books short.
      const dispatched = await tx.stockDispatchRequest.findMany({
        where: { orderId: order.id, tenantId: tid, status: "DISPATCHED" },
        select: { id: true, requestNo: true, fromLocationId: true, items: { select: { productId: true, productName: true, dispatchedQty: true } } },
      });
      for (const request of dispatched) {
        for (const item of request.items) {
          const qty = Number(item.dispatchedQty ?? 0);
          if (qty <= 0) continue;
          await recordStockMovement(tx, {
            tenantId: tid, productId: item.productId, locationId: request.fromLocationId, type: "RETURN", quantity: qty,
            note: `Returned: order #${order.orderNumber} was reverted, dispatch ${request.requestNo} undone`,
            sourceType: "DISPATCH_REVERT", sourceRefId: request.id, performedBy: req.userId ?? null, label: item.productName,
          });
        }
      }
      const value = order.items.reduce((sum, i) => sum + Number(i.unitPrice) * i.quantity, 0) - Number(order.discount);
      await tx.posOrderRevert.create({
        data: {
          tenantId: tid,
          orderNumber: order.orderNumber,
          locationName: order.location?.name ?? null,
          tableLabel: order.table?.label ?? null,
          orderStatus: order.status,
          total: value,
          items: order.items.map((i) => ({ name: i.menuItem?.name ?? i.service?.name ?? i.product?.name ?? "Item", variant: i.variant?.name ?? i.serviceVariant?.name ?? null, quantity: i.quantity })),
          dispatchNos: dispatched.map((r) => r.requestNo),
          createdById: order.createdBy ?? null,
          createdByName: await employeeName(tx, tid, order.createdBy),
          revertedById: req.userId ?? null,
          revertedByName: await employeeName(tx, tid, req.userId),
        },
      });
      await tx.posOrder.delete({ where: { id: order.id } });
      if (order.tableId) await releaseTableIfIdle(tx, order.tableId);
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return; }
    throw error;
  }
  res.status(204).send();
});

const cancelRequestSchema = z.object({ reason: z.string().trim().min(3, "Give a reason").max(500) });
const rejectCancelSchema = z.object({ note: z.string().trim().max(500).optional() });

async function voidCompletedOrder(
  tx: Prisma.TransactionClient,
  args: { tenantId: string; order: Awaited<ReturnType<typeof prisma.posOrder.findFirst>> & NonNullable<unknown>; reason: string; userId?: string },
) {
  const order = args.order as Prisma.PosOrderGetPayload<{ include: typeof orderInclude }>;
  if (order.servedAt) {
    const stockLocationId = await resolveStockLocationId(args.tenantId, order.locationId);
    if (stockLocationId) {
      const consumed = computeStockRequirements(order.items.filter((item) => !isUndeductedAddition(order, item)));
      await applyStockDelta(tx, args.tenantId, stockLocationId, consumed, new Map(), order.orderNumber, { userId: args.userId });
    }
    await recordMenuLedger(tx, { tenantId: args.tenantId, type: "RETURN", order, lines: menuLedgerLinesFromItems(order.items), note: `Sale voided: ${args.reason}`, by: args.userId });
  }

  if (order.payments.length > 0) {
    await tx.transaction.updateMany({
      where: { tenantId: args.tenantId, source: "POS_SALE", sourceRefId: { in: order.payments.map((p) => p.id) }, status: "COMPLETE" },
      data: { status: "VOIDED" },
    });
  }

  await tx.folioLineItem.deleteMany({ where: { tenantId: args.tenantId, source: "POS_ORDER", sourceRefId: order.id } });
  const creditCustomerId = order.customerId ?? order.reservation?.customerId ?? null;
  if (creditCustomerId) {
    await reconcileOrderCredit(tx, { tenantId: args.tenantId, orderId: order.id, orderNumber: order.orderNumber, customerId: creditCustomerId, status: "CANCELLED", paid: 0, total: 0, by: args.userId });
  }
  await tx.posOrderReturnRequest.updateMany({
    where: { orderId: order.id, status: "PENDING" },
    data: { status: "REJECTED", decidedBy: args.userId ?? null, decidedAt: new Date(), decisionNote: "Sale was voided in full" },
  });
  await tx.posOrder.update({
    where: { id: order.id },
    data: {
      status: "CANCELLED",
      paymentStatus: "UNPAID",
      cancelReason: args.reason,
      cancelRequestedBy: args.userId ?? null,
      cancelRequestedAt: new Date(),
      cancelDecidedBy: args.userId ?? null,
      cancelDecidedAt: new Date(),
      cancelDecisionNote: "Voided by Super Admin",
      statusBeforeCancel: order.status,
    },
  });
  await tx.stockDispatchRequest.updateMany({ where: { orderId: order.id, status: "REQUESTED" }, data: { status: "CANCELLED", respondedAt: new Date(), respondedBy: args.userId ?? null } });
  if (order.tableId) await releaseTableIfIdle(tx, order.tableId);
}

// A "return" is a cancellation of an order that's already been served (or
// paid) rather than one still being prepared — same request/approve/reject
// machinery, but only within this window of servedAt. An order that hasn't
// been served yet (no servedAt) has no such limit; it's a plain pre-service
// cancellation.
const RETURN_WINDOW_MS = 60 * 60 * 1000;

/** A waiter requests a cancellation or return — every one needs approval, so
 * this just parks the order in PENDING_CANCELLATION with a reason. The table
 * stays held and the order stays off the Active tab until a decision is
 * made. Allowed from any non-final status; once an order has been served,
 * it's only allowed within RETURN_WINDOW_MS of servedAt (this is what makes
 * a COMPLETED order — otherwise finalized — still reachable here). */
posRouter.patch("/orders/:id/cancel", async (req, res) => {
  const parsed = cancelRequestSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const existing = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid } });
  if (!existing) { res.status(404).json({ error: "Order not found" }); return; }
  const superAdmin = await isSuperAdminUser(tid, req.userId);
  if (!superAdmin && !ownsOrder(existing, req)) { res.status(403).json({ error: "You can only cancel your own orders" }); return; }
  if (existing.status === "PENDING_CANCELLATION") { res.status(409).json({ error: "This order is already waiting for a cancellation decision" }); return; }
  if (existing.status === "CANCELLED") { res.status(409).json({ error: "This order is already cancelled" }); return; }
  if (!superAdmin && existing.servedAt && Date.now() - existing.servedAt.getTime() > RETURN_WINDOW_MS) {
    res.status(409).json({ error: "Returns are only allowed within 1 hour of an order being served" });
    return;
  }
  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    // A whole-order return replaces any item-level returns still waiting —
    // otherwise the approvers would see the same order twice, deciding two
    // overlapping requests.
    await tx.posOrderReturnRequest.updateMany({
      where: { orderId: existing.id, status: "PENDING" },
      data: { status: "REJECTED", decidedBy: req.userId ?? null, decidedAt: now, decisionNote: "Replaced by a request to return the whole order" },
    });
    return tx.posOrder.update({
      where: { id: existing.id },
      data: {
        status: "PENDING_CANCELLATION",
        statusBeforeCancel: existing.status,
        cancelReason: parsed.data.reason,
        cancelRequestedBy: req.userId ?? null,
        cancelRequestedAt: now,
        cancelDecidedBy: null,
        cancelDecidedAt: null,
        cancelDecisionNote: null,
      },
      include: orderInclude,
    }).then(async (order) => {
      await logActivity(tx, req, { area: "POS", action: "pos.order.cancel_request", target: orderTarget(order), locationId: order.locationId, reason: parsed.data.reason, summary: `Asked to cancel Order #${order.orderNumber} (${existing.status.toLowerCase()})` });
      return order;
    });
  });
  const tax = await taxSettingsFor(tid);
  res.status(200).json({ order: withFinancials(updated, tax) });
});

posRouter.post("/orders/:id/void", async (req, res) => {
  const parsed = cancelRequestSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  if (!(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "Only a Super Admin can void a completed sale" }); return; }
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (order.status !== "COMPLETED") { res.status(409).json({ error: "Only completed sales can be voided here" }); return; }
  try {
    const updated = await prisma.$transaction(async (tx) => {
      await voidCompletedOrder(tx, { tenantId: tid, order, reason: parsed.data.reason, userId: req.userId });
      await logActivity(tx, req, { area: "POS", action: "pos.order.void", target: orderTarget(order), locationId: order.locationId, reason: parsed.data.reason, summary: `Voided the completed sale Order #${order.orderNumber} (${kes(computeOrderFinancials(order, await taxSettingsFor(tid)).total)})` });
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    const tax = await taxSettingsFor(tid);
    res.status(200).json({ order: withFinancials(updated, tax) });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});
/** Admin approves a pending cancellation/return → CANCELLED. Frees the
 * table; if the order had already been served (checked via servedAt, not
 * statusBeforeCancel — a COMPLETED order was served too), returns its
 * stock. Any payments taken are voided in the Transaction ledger (so they
 * drop out of revenue) rather than blocking the approval — the physical
 * cash/M-Pesa handback is a manual step outside the app, this just keeps
 * the books honest. Same for a credit sale: reconcileOrderCredit unwinds
 * whatever balance this order had pushed onto the customer. */
posRouter.post("/orders/:id/cancel/approve", requirePermission("POS_APPROVE_CANCELLATION"), async (req, res) => {
  const id = req.params.id as string;
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (order.status !== "PENDING_CANCELLATION") { res.status(409).json({ error: "This order isn't waiting for a cancellation decision" }); return; }
  try {
    const updated = await prisma.$transaction(async (tx) => {
      if (order.servedAt) {
        const stockLocationId = await resolveStockLocationId(tid, order.locationId);
        if (stockLocationId) {
          const req0 = computeStockRequirements(order.items.filter((item) => !isUndeductedAddition(order, item)));
          await applyStockDelta(tx, tid, stockLocationId, req0, new Map(), order.orderNumber, req);
        }
        await recordMenuLedger(tx, { tenantId: tid, type: "RETURN", order, lines: menuLedgerLinesFromItems(order.items), note: order.cancelReason ? `Order cancelled: ${order.cancelReason}` : "Order cancelled", by: req.userId });
      }
      if (order.payments.length > 0) {
        await tx.transaction.updateMany({
          where: { tenantId: tid, sourceRefId: { in: order.payments.map((p) => p.id) }, status: "COMPLETE" },
          data: { status: "VOIDED" },
        });
      }
      const creditCustomerId = order.customerId ?? order.reservation?.customerId ?? null;
      if (creditCustomerId) {
        await reconcileOrderCredit(tx, { tenantId: tid, orderId: order.id, orderNumber: order.orderNumber, customerId: creditCustomerId, status: "CANCELLED", paid: 0, total: 0, by: req.userId });
      }
      // Item-level returns still pending on an order that's now cancelled in
      // full have nothing left to decide — close them instead of leaving them
      // stranded in Approvals.
      await tx.posOrderReturnRequest.updateMany({
        where: { orderId: order.id, status: "PENDING" },
        data: { status: "REJECTED", decidedBy: req.userId ?? null, decidedAt: new Date(), decisionNote: "Order was returned in full" },
      });
      await tx.posOrder.update({ where: { id: order.id }, data: { status: "CANCELLED", cancelDecidedBy: req.userId ?? null, cancelDecidedAt: new Date() } });
      const requester = await employeeName(tx, tid, order.cancelRequestedBy);
      await logActivity(tx, req, {
        area: "POS", action: "pos.order.cancel_approve", target: orderTarget(order), locationId: order.locationId, reason: order.cancelReason,
        summary: order.cancelReason?.startsWith("Rejected by store")
          ? `Rejected the store request for Order #${order.orderNumber}, which cancelled it`
          : `Approved cancelling Order #${order.orderNumber}${requester ? `, asked by ${requester}` : ""}${order.payments.length ? " - its payments were voided" : ""}`,
      });
      // A cancelled order no longer needs ingredients: withdraw any request still waiting at the store.
      await tx.stockDispatchRequest.updateMany({ where: { orderId: order.id, status: "REQUESTED" }, data: { status: "CANCELLED", respondedAt: new Date(), respondedBy: req.userId ?? null } });
      if (order.tableId) await releaseTableIfIdle(tx, order.tableId);
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    // Not yet handed over: tell the counter to stop. A served order's return is nothing for it to act on.
    if (!order.servedAt) await queueOrderTicket({ tenantId: tid, order, event: "CANCELLED", after: order.items, by: req.userId });
    const tax = await taxSettingsFor(tid);
    res.status(200).json({ order: withFinancials(updated, tax) });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

/** Admin rejects a pending cancellation → the order returns to whatever
 * status it was in before the request. The reason and the decision note are
 * kept for the record. */
posRouter.post("/orders/:id/cancel/reject", requirePermission("POS_APPROVE_CANCELLATION"), async (req, res) => {
  const id = req.params.id as string;
  const parsed = rejectCancelSchema.safeParse(req.body ?? {});
  if (!parsed.success) { res.status(400).json({ error: "Invalid request", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id, tenantId: tid } });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (order.status !== "PENDING_CANCELLATION") { res.status(409).json({ error: "This order isn't waiting for a cancellation decision" }); return; }
  const updated = await prisma.$transaction(async (tx) => {
    const kept = await tx.posOrder.update({
      where: { id: order.id },
      data: {
        status: order.statusBeforeCancel ?? "OPEN",
        statusBeforeCancel: null,
        cancelDecidedBy: req.userId ?? null,
        cancelDecidedAt: new Date(),
        cancelDecisionNote: parsed.data.note ?? null,
      },
      include: orderInclude,
    });
    await logActivity(tx, req, { area: "POS", action: "pos.order.cancel_reject", target: orderTarget(order), locationId: order.locationId, reason: [order.cancelReason, parsed.data.note].filter(Boolean).join(" - ") || null, summary: `Refused to cancel Order #${order.orderNumber}` });
    return kept;
  });
  const tax = await taxSettingsFor(tid);
  res.status(200).json({ order: withFinancials(updated, tax) });
});

/** Settles a served order's bill — cash/card/etc. now, or charged to a
 * checked-in guest's room (decided here, not at order creation, since staff
 * often don't know or may change their mind about that until the customer
 * is actually ready to settle). Splits are fine either way — several partial
 * payments, or a mix of cash and a room charge, are both allowed. Completes
 * and frees the table once fully covered. */
// Orders reverted (removed from the sales), newest first, for the Approvals tab.
posRouter.get("/reverted-orders", requirePermission("POS_APPROVE_CANCELLATION"), async (req, res) => {
  const tid = tenantIdFor(req);
  const rows = await prisma.posOrderRevert.findMany({ where: { tenantId: tid }, orderBy: { revertedAt: "desc" }, take: 100 });
  res.json({ reverted: rows.map((r) => ({ ...r, total: Number(r.total) })) });
});

posRouter.get("/return-requests", requirePermission("POS_APPROVE_CANCELLATION"), async (req, res) => {
  const query = z.object({
    status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    // History: newest decision first (default: newest request first).
    sort: z.enum(["decided"]).optional(),
  }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid return request filters" }); return; }
  const tid = tenantIdFor(req);
  const [requests, tax] = await Promise.all([
    prisma.posOrderReturnRequest.findMany({
      where: { tenantId: tid, ...(query.data.status ? { status: query.data.status } : {}) },
      include: {
        order: { include: orderInclude },
        orderItem: { include: { menuItem: { select: { name: true } }, variant: { select: { name: true } }, service: { select: { name: true } }, serviceVariant: { select: { name: true } } } },
      },
      orderBy: query.data.sort === "decided" ? [{ decidedAt: { sort: "desc", nulls: "last" } }, { requestedAt: "desc" }] : { requestedAt: "desc" },
      ...(query.data.limit ? { take: query.data.limit } : {}),
    }),
    taxSettingsFor(tid),
  ]);
  res.status(200).json({ requests: requests.map((request) => ({ ...request, order: withFinancials(request.order, tax) })) });
});

async function createReturnRequestsForOrder(args: {
  tenantId: string;
  orderId: string;
  items: { orderItemId: string; quantity: number }[];
  reason: string;
  userId?: string;
  ip?: string;
}) {
  const order = await prisma.posOrder.findFirst({ where: { id: args.orderId, tenantId: args.tenantId }, include: orderInclude });
  if (!order) throw Object.assign(new Error("Order not found"), { status: 404 });
  const superAdmin = await isSuperAdminUser(args.tenantId, args.userId);
  if (!superAdmin && !ownsOrder(order, { userId: args.userId })) throw Object.assign(new Error("You can only request a return on your own orders"), { status: 403 });
  if (!order.servedAt || !["SERVED", "COMPLETED"].includes(order.status)) throw Object.assign(new Error("Only served orders can have returns requested"), { status: 409 });
  if (!superAdmin && Date.now() - order.servedAt.getTime() > RETURN_WINDOW_MS) throw Object.assign(new Error("Returns are only allowed within 1 hour of an order being served"), { status: 409 });

  const requestedByItem = new Map<string, number>();
  for (const item of args.items) requestedByItem.set(item.orderItemId, (requestedByItem.get(item.orderItemId) ?? 0) + item.quantity);
  const orderItems = order.items.filter((row) => requestedByItem.has(row.id));
  if (orderItems.length !== requestedByItem.size) throw Object.assign(new Error("One or more return lines were not found on this order"), { status: 404 });
  if (orderItems.some((row) => !row.menuItemId || !row.menuItem)) throw Object.assign(new Error("One or more return lines cannot be returned"), { status: 404 });

  const pending = await prisma.posOrderReturnRequest.groupBy({
    by: ["orderItemId"],
    where: { tenantId: args.tenantId, orderId: order.id, status: "PENDING" },
    _sum: { quantity: true },
  });
  const pendingByItem = new Map(pending.map((row) => [row.orderItemId, row._sum.quantity ?? 0]));
  const totalUnits = order.items.reduce((sum, row) => sum + row.quantity, 0);
  const totalAlreadyPending = order.items.reduce((sum, row) => sum + (pendingByItem.get(row.id) ?? 0), 0);
  const totalRequested = [...requestedByItem.values()].reduce((sum, qty) => sum + qty, 0);
  if (totalRequested + totalAlreadyPending >= totalUnits) throw Object.assign(new Error("Partial returns must leave at least one item on the order. Use full return instead."), { status: 400 });

  for (const row of orderItems) {
    const requested = requestedByItem.get(row.id) ?? 0;
    const alreadyPending = pendingByItem.get(row.id) ?? 0;
    if (requested + alreadyPending > row.quantity) throw Object.assign(new Error(`Return quantity is too high for ${row.menuItem?.name ?? "one item"}`), { status: 400 });
  }

  return prisma.$transaction(async (tx) => {
    const created = [];
    for (const row of orderItems) {
      created.push(await tx.posOrderReturnRequest.create({
        data: {
          tenantId: args.tenantId,
          orderId: order.id,
          orderItemId: row.id,
          quantity: requestedByItem.get(row.id)!,
          reason: args.reason,
          requestedBy: args.userId ?? null,
        },
        include: { orderItem: { include: { menuItem: { select: { name: true } }, variant: { select: { name: true } }, service: { select: { name: true } }, serviceVariant: { select: { name: true } } } } },
      }));
    }
    const lines = orderItems.map((row) => `${requestedByItem.get(row.id)} x ${row.menuItem?.name ?? "item"}`).join(", ");
    await logActivity(tx, { tenantId: args.tenantId, userId: args.userId, ip: args.ip }, { area: "POS", action: "pos.return.request", target: orderTarget(order), locationId: order.locationId, reason: args.reason, summary: `Asked to return ${lines} from Order #${order.orderNumber}` });
    return created;
  });
}

posRouter.post("/orders/:id/return-request", async (req, res) => {
  const parsed = orderReturnRequestSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid return request", details: parsed.error.flatten() }); return; }
  try {
    const requests = await createReturnRequestsForOrder({
      tenantId: tenantIdFor(req),
      orderId: req.params.id,
      items: parsed.data.items,
      reason: parsed.data.reason,
      userId: req.userId,
      ip: req.ip,
    });
    res.status(201).json({ requests });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

posRouter.post("/orders/:id/items/:itemId/return-request", async (req, res) => {
  const parsed = returnRequestSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid return request", details: parsed.error.flatten() }); return; }
  try {
    const [request] = await createReturnRequestsForOrder({
      tenantId: tenantIdFor(req),
      orderId: req.params.id,
      items: [{ orderItemId: req.params.itemId, quantity: parsed.data.quantity }],
      reason: parsed.data.reason,
      userId: req.userId,
      ip: req.ip,
    });
    res.status(201).json({ request });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

posRouter.post("/return-requests/:id/approve", requirePermission("POS_APPROVE_CANCELLATION"), async (req, res) => {
  const parsed = returnDecisionSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid return approval", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const id = req.params.id as string;
  const request = await prisma.posOrderReturnRequest.findFirst({
    where: { id, tenantId: tid },
    include: {
      order: { include: orderInclude },
      orderItem: {
        include: {
          menuItem: { include: { product: true, recipe: { include: { ingredients: { include: { product: true } } } } } },
          variant: { select: variantStockSelect },
          service: { select: serviceStockSelect },
          serviceVariant: { select: serviceVariantStockSelect },
          addons: { include: { addon: { include: addonStockInclude } } },
        },
      },
    },
  });
  if (!request) { res.status(404).json({ error: "Return request not found" }); return; }
  if (request.status !== "PENDING") { res.status(409).json({ error: "This return request has already been decided" }); return; }
  if (request.order.status === "PENDING_CANCELLATION") { res.status(409).json({ error: "This order has a full return waiting for a decision — decide that one instead" }); return; }
  if (!request.order.servedAt) { res.status(409).json({ error: "This order has not been served" }); return; }
  const pendingOnOrder = await prisma.posOrderReturnRequest.aggregate({
    where: { tenantId: tid, orderId: request.orderId, status: "PENDING" },
    _sum: { quantity: true },
  });
  const orderUnits = request.order.items.reduce((sum, item) => sum + item.quantity, 0);
  if ((pendingOnOrder._sum.quantity ?? 0) >= orderUnits) {
    res.status(400).json({ error: "Partial returns must leave at least one item on the order. Use full return instead." });
    return;
  }
  try {
    const tax = await taxSettingsFor(tid);
    const updated = await prisma.$transaction(async (tx) => {
      const stockLocationId = await resolveStockLocationId(tid, request.order.locationId);
      if (stockLocationId && (request.orderItem.menuItem || request.orderItem.service) && !isUndeductedAddition(request.order, request.orderItem)) {
        const returned = computeStockRequirements([{ quantity: request.quantity, menuItem: request.orderItem.menuItem, variant: request.orderItem.variant, service: request.orderItem.service, serviceVariant: request.orderItem.serviceVariant, addons: request.orderItem.addons }]);
        await applyStockDelta(tx, tid, stockLocationId, returned, new Map(), request.order.orderNumber, req);
      }
      await recordMenuLedger(tx, {
        tenantId: tid,
        type: "RETURN",
        order: request.order,
        lines: menuLedgerLinesFromItems([request.orderItem], () => request.quantity),
        note: request.reason,
        by: req.userId,
      });
      await tx.posOrderItem.update({ where: { id: request.orderItemId }, data: { quantity: { decrement: request.quantity } } });
      await tx.posOrderReturnRequest.update({ where: { id: request.id }, data: { status: "APPROVED", decidedBy: req.userId ?? null, decidedAt: new Date(), decisionNote: parsed.data.note ?? null } });
      const item = request.orderItem.menuItem?.name ?? request.orderItem.service?.name ?? "item";
      await logActivity(tx, req, { area: "POS", action: "pos.return.approve", target: orderTarget(request.order), locationId: request.order.locationId, reason: [request.reason, parsed.data.note].filter(Boolean).join(" - ") || null, summary: `Approved returning ${request.quantity} x ${item} on Order #${request.order.orderNumber} - ${kes(request.quantity * Number(request.orderItem.unitPrice))} off the bill` });
      const order = await tx.posOrder.findUniqueOrThrow({ where: { id: request.orderId }, include: orderInclude });
      const withTotals = withFinancials(order, tax);
      await tx.posOrder.update({ where: { id: order.id }, data: { paymentStatus: paymentStatusFor(withTotals.paid, withTotals.total) } });
      const creditCustomerId = order.customerId ?? order.reservation?.customerId ?? null;
      if (creditCustomerId) {
        await reconcileOrderCredit(tx, { tenantId: tid, orderId: order.id, orderNumber: order.orderNumber, customerId: creditCustomerId, status: order.status, paid: withTotals.paid, total: withTotals.total, by: req.userId });
      }
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    res.status(200).json({ order: withFinancials(updated, tax) });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

posRouter.post("/return-requests/:id/reject", requirePermission("POS_APPROVE_CANCELLATION"), async (req, res) => {
  const parsed = returnDecisionSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid return rejection", details: parsed.error.flatten() }); return; }
  const id = req.params.id as string;
  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.posOrderReturnRequest.updateMany({
      where: { id, tenantId: tenantIdFor(req), status: "PENDING" },
      data: { status: "REJECTED", decidedBy: req.userId ?? null, decidedAt: new Date(), decisionNote: parsed.data.note ?? null },
    });
    if (result.count) {
      const request = await tx.posOrderReturnRequest.findUniqueOrThrow({ where: { id }, include: { order: { select: { id: true, orderNumber: true, locationId: true } }, orderItem: { select: { menuItem: { select: { name: true } }, service: { select: { name: true } } } } } });
      await logActivity(tx, req, { area: "POS", action: "pos.return.reject", target: orderTarget(request.order), locationId: request.order.locationId, reason: [request.reason, parsed.data.note].filter(Boolean).join(" - ") || null, summary: `Refused returning ${request.quantity} x ${request.orderItem.menuItem?.name ?? request.orderItem.service?.name ?? "item"} on Order #${request.order.orderNumber}` });
    }
    return result;
  });
  if (!updated.count) { res.status(404).json({ error: "Pending return request not found" }); return; }
  res.status(200).json({ request: await prisma.posOrderReturnRequest.findUniqueOrThrow({ where: { id } }) });
});

/** Records one non-ROOM money payment against an order and moves it toward
 * COMPLETED/PAID — the same steps whether a cashier typed it in or an M-Pesa
 * STK push just succeeded (modules/mpesa/mpesa.routes.ts calls this too), so
 * the two paths can never drift apart. Caller has already validated the
 * order is payable and resolved/deduped the reference. */
export async function applyOrderPayment(
  tx: Prisma.TransactionClient,
  args: {
    tenantId: string;
    order: { id: string; orderNumber: number; status: PosOrderStatus; tableId: string | null; locationId: string | null; customerId: string | null; reservation?: { customerId: string } | null };
    total: number;
    alreadyPaid: number;
    paymentMethodId: string;
    amount: number;
    reference: string | undefined;
    employeeId: string | undefined;
    transactionNo: string;
    description?: string;
  },
): Promise<{ paidSoFar: number; newStatus: string }> {
  const { tenantId: tid, order, total, alreadyPaid, paymentMethodId, amount, reference, employeeId, transactionNo } = args;
  const custId = order.customerId ?? order.reservation?.customerId ?? null;
  const payment = await tx.payment.create({ data: { tenantId: tid, orderId: order.id, paymentMethodId, amount, reference, receivedBy: employeeId } });
  await tx.transaction.create({
    data: {
      tenantId: tid,
      transactionNo,
      direction: "IN",
      source: "POS_SALE",
      amount,
      paymentMethodId,
      reference,
      customerId: custId,
      locationId: order.locationId,
      employeeId,
      description: args.description ?? `POS order #${order.orderNumber} payment`,
      sourceRefId: payment.id,
    },
  });
  const paidSoFar = alreadyPaid + amount;
  const newStatus = order.status === "SERVED" && paidSoFar >= total - 0.01 ? "COMPLETED" : order.status;
  await tx.posOrder.update({ where: { id: order.id }, data: { status: newStatus, paymentStatus: paymentStatusFor(paidSoFar, total), ...(newStatus === "COMPLETED" && order.status === "SERVED" ? { completedAt: new Date() } : {}) } });
  if (newStatus === "COMPLETED" && order.status === "SERVED" && order.tableId) await releaseTableIfIdle(tx, order.tableId);
  if (newStatus === "COMPLETED") await mergeDuplicateOrderLines(tx, order.id, { includeFlagged: true });
  await reconcileOrderCredit(tx, { tenantId: tid, orderId: order.id, orderNumber: order.orderNumber, customerId: custId, status: newStatus, paid: paidSoFar, total, by: employeeId });
  return { paidSoFar, newStatus };
}

// A cancelled part (e.g. rejected by the store) is no longer on the bill, so it
// never blocks the rest from being viewed or paid. Viewing is open like GET
// /orders/:id, so whoever opens a part sees the whole bill's real total; paying
// and completing it are what's restricted.
posRouter.get("/bill-groups/:billGroupId", async (req, res) => {
  const tid = tenantIdFor(req);
  const orders = await prisma.posOrder.findMany({
    where: { tenantId: tid, billGroupId: req.params.billGroupId, status: { not: "CANCELLED" } },
    include: orderInclude,
    orderBy: { orderNumber: "asc" },
  });
  if (orders.length === 0) { res.status(404).json({ error: "Linked bill not found" }); return; }
  const tax = await taxSettingsFor(tid);
  res.status(200).json({ orders: orders.map((order) => withFinancials(order, tax)) });
});

posRouter.post("/bill-groups/:billGroupId/payments", async (req, res) => {
  const parsed = paymentSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid payment", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const [orders, tax] = await Promise.all([
    prisma.posOrder.findMany({ where: { tenantId: tid, billGroupId: req.params.billGroupId, status: { not: "CANCELLED" } }, include: orderInclude, orderBy: { orderNumber: "asc" } }),
    taxSettingsFor(tid),
  ]);
  if (orders.length === 0) { res.status(404).json({ error: "Linked bill not found" }); return; }
  if (orders.some((order) => order.saleType === "COMPLIMENTARY")) { res.status(409).json({ error: "Complimentary linked bills do not take payments" }); return; }
  if (orders.some(hasPendingReturnRequests)) { res.status(409).json({ error: "Approve or reject pending returns before taking payment" }); return; }
  if (orders.some(hasPendingAdditions)) { res.status(409).json({ error: "Some added items on this bill haven't been handed over yet" }); return; }

  const payable = orders.map((order) => {
    const withTotals = withFinancials(order, tax);
    const remaining = money2(withTotals.total - withTotals.paid);
    return { order, total: withTotals.total, paid: withTotals.paid, remaining };
  }).filter((row) => row.remaining > 0.01);
  if (payable.length === 0) { res.status(409).json({ error: "This linked bill is already fully paid" }); return; }
  const notReady = payable.find(({ order }) => !(order.status === "SERVED" || (order.status === "COMPLETED" && order.paymentStatus !== "PAID")));
  if (notReady) { res.status(409).json({ error: `Order #${notReady.order.orderNumber} must be served before this linked bill can be paid` }); return; }
  // Same rule as paying one order: a debt needs CREDIT_COLLECT, a live bill is its waiter's or a Super Admin's.
  const groupIsDebt = payable.every(({ order }) => order.status === "COMPLETED");
  const notTheirs = orders.some((order) => !ownsOrder(order, req));
  if (groupIsDebt) {
    if (!(await hasPermission(tid, req.userId, "CREDIT_COLLECT"))) { res.status(403).json({ error: "You are not allowed to clear customer debts - ask the accountant or a manager", code: "CREDIT_COLLECT_REQUIRED" }); return; }
  } else if (notTheirs && !(await isSuperAdminUser(tid, req.userId))) {
    res.status(403).json({ error: "You can only take payment on your own linked bills" });
    return;
  }
  const groupRemaining = money2(payable.reduce((sum, row) => sum + row.remaining, 0));
  // Cash and each till can pay a part, oldest order first. A room charge still takes the whole balance.
  if (parsed.data.amount > groupRemaining + 0.01) { res.status(400).json({ error: `Amount exceeds the remaining balance of ${groupRemaining.toFixed(2)}` }); return; }
  if (parsed.data.method === "ROOM" && Math.abs(parsed.data.amount - groupRemaining) > 0.01) { res.status(400).json({ error: `Charge the full remaining balance of ${groupRemaining.toFixed(2)} to the room` }); return; }
  try {
    const data = parsed.data;
    let updatedOrders;
    if (data.method === "ROOM") {
      const reservation = await resolveBillableReservation(tid, data.reservationId);
      updatedOrders = await prisma.$transaction(async (tx) => {
        for (const row of payable) {
          await chargeOrderToFolio(tx, tid, reservation!.folio!.id, row.order, row.remaining, req);
          await tx.posOrder.update({
            where: { id: row.order.id },
            data: {
              reservationId: row.order.reservationId ?? reservation!.id,
              customerId: row.order.customerId ?? reservation!.customerId,
              billedToRoomAt: row.order.billedToRoomAt ?? new Date(),
              billedToRoomBy: row.order.billedToRoomBy ?? req.userId,
              status: row.order.status === "SERVED" ? "COMPLETED" : row.order.status,
              paymentStatus: "PAID",
              ...(row.order.status === "SERVED" ? { completedAt: new Date() } : {}),
            },
          });
          if (row.order.status === "SERVED" && row.order.tableId) await releaseTableIfIdle(tx, row.order.tableId);
          await mergeDuplicateOrderLines(tx, row.order.id, { includeFlagged: true });
        }
        return tx.posOrder.findMany({ where: { tenantId: tid, billGroupId: req.params.billGroupId, status: { not: "CANCELLED" } }, include: orderInclude, orderBy: { orderNumber: "asc" } });
      });
    } else {
      const resolvedPayment = await resolvePaymentMethod(tid, data.paymentMethodId, data.reference);
      let remainingToAllocate = data.amount;
      updatedOrders = await prisma.$transaction(async (tx) => {
        for (const [index, row] of payable.entries()) {
          const amount = index === payable.length - 1 ? money2(remainingToAllocate) : Math.min(row.remaining, money2(remainingToAllocate));
          if (amount <= 0.01) break;
          remainingToAllocate = money2(remainingToAllocate - amount);
          await applyOrderPayment(tx, {
            tenantId: tid,
            order: row.order,
            total: row.total,
            alreadyPaid: row.paid,
            paymentMethodId: data.paymentMethodId,
            amount,
            reference: resolvedPayment.reference,
            employeeId: req.userId,
            transactionNo: await nextTransactionNo(tid),
            description: `Linked POS bill ${req.params.billGroupId} payment`,
          });
        }
        return tx.posOrder.findMany({ where: { tenantId: tid, billGroupId: req.params.billGroupId, status: { not: "CANCELLED" } }, include: orderInclude, orderBy: { orderNumber: "asc" } });
      });
    }
    if (groupIsDebt || notTheirs) {
      const label = `Bill ${orders.map((o) => `#${o.orderNumber}`).join(" + ")}`;
      await logActivity(prisma, req, {
        area: "POS", action: groupIsDebt ? "pos.debt.collect" : "pos.payment.others_bill", target: orderTarget(orders[0]), locationId: orders[0].locationId,
        summary: groupIsDebt
          ? `Collected ${kes(parsed.data.amount)} owed on ${label}${customerName(orders[0]) ? ` from ${customerName(orders[0])}` : ""}`
          : `Recorded a payment of ${kes(parsed.data.amount)} on ${label}, rung up by ${(await employeeName(prisma, tid, orders[0].createdBy)) ?? "another employee"}`,
      });
    }
    res.status(201).json({ orders: updatedOrders.map((order) => withFinancials(order, tax)) });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

posRouter.post("/orders/:id/payments", async (req, res) => {
  const parsed = paymentSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid payment", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const [order, tax] = await Promise.all([
    prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude }),
    taxSettingsFor(tid),
  ]);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  // Clearing a debt (an order already completed on credit) is the accountant's job: it needs CREDIT_COLLECT and,
  // unlike ringing up or paying a live bill, is allowed on someone else's order. Anything else is the owner's or a Super Admin's.
  const isDebtPayment = order.status === "COMPLETED" && order.paymentStatus !== "PAID";
  if (isDebtPayment) {
    if (!(await hasPermission(tid, req.userId, "CREDIT_COLLECT"))) {
      res.status(403).json({ error: "You are not allowed to clear customer debts - ask the accountant or a manager", code: "CREDIT_COLLECT_REQUIRED" });
      return;
    }
  } else if (!ownsOrder(order, req) && !(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "You can only take payment on your own orders" }); return; }
  if (order.saleType === "COMPLIMENTARY") {
    res.status(409).json({ error: "Complimentary orders do not take payments" });
    return;
  }
  if (hasPendingReturnRequests(order)) {
    res.status(409).json({ error: "Approve or reject the pending return before taking payment" });
    return;
  }
  if (hasPendingAdditions(order)) {
    res.status(409).json({ error: "The items added to this order haven't been handed over yet" });
    return;
  }
  const payable = order.status === "SERVED" || (order.status === "COMPLETED" && order.paymentStatus !== "PAID");
  if (!payable) { res.status(409).json({ error: order.status === "COMPLETED" ? "This order is already fully paid" : "The order must be served before it can be paid" }); return; }
  const { total } = computeOrderFinancials(order, tax);
  const alreadyPaid = order.payments.reduce((s, p) => s + Number(p.amount), 0);
  const remaining = Math.round((total - alreadyPaid) * 100) / 100;
  if (parsed.data.amount > remaining + 0.01) { res.status(400).json({ error: `Amount exceeds the remaining balance of ${remaining.toFixed(2)}` }); return; }

  if (order.billedToRoomAt && parsed.data.method !== "ROOM") { res.status(409).json({ error: "This bill is charged to a room. Settle it on the room's folio at reception, not at the POS." }); return; }
  try {
    let updatedOrder;
    const data = parsed.data;
    if (data.method === "ROOM") {
      if (Math.abs(data.amount - remaining) > 0.01) {
        throw Object.assign(new Error(`Charge the full remaining balance of ${remaining.toFixed(2)} to the room`), { status: 400 });
      }
      const reservation = await resolveBillableReservation(tid, data.reservationId);
      updatedOrder = await prisma.$transaction(async (tx) => {
        await chargeOrderToFolio(tx, tid, reservation!.folio!.id, order, data.amount, req);
        await tx.posOrder.update({
          where: { id: order.id },
          data: {
            reservationId: order.reservationId ?? reservation!.id,
            customerId: order.customerId ?? reservation!.customerId,
            billedToRoomAt: order.billedToRoomAt ?? new Date(),
            billedToRoomBy: order.billedToRoomBy ?? req.userId,
          },
        });
        const newStatus = order.status === "SERVED" ? "COMPLETED" : order.status;
        await tx.posOrder.update({ where: { id: order.id }, data: { status: newStatus, paymentStatus: paymentStatusFor(alreadyPaid, total), ...(newStatus === "COMPLETED" && order.status === "SERVED" ? { completedAt: new Date() } : {}) } });
        if (newStatus === "COMPLETED" && order.status === "SERVED" && order.tableId) await releaseTableIfIdle(tx, order.tableId);
        if (newStatus === "COMPLETED") await mergeDuplicateOrderLines(tx, order.id, { includeFlagged: true });
        return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
      });
    } else {
      const resolvedPayment = await resolvePaymentMethod(tid, data.paymentMethodId, data.reference);
      const transactionNo = await nextTransactionNo(tid);
      updatedOrder = await prisma.$transaction(async (tx) => {
        await applyOrderPayment(tx, { tenantId: tid, order, total, alreadyPaid, paymentMethodId: data.paymentMethodId, amount: data.amount, reference: resolvedPayment.reference, employeeId: req.userId, transactionNo });
        return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
      });
    }
    if (isDebtPayment || !ownsOrder(order, req)) {
      await logActivity(prisma, req, {
        area: "POS", action: isDebtPayment ? "pos.debt.collect" : "pos.payment.others_bill", target: orderTarget(order), locationId: order.locationId,
        summary: isDebtPayment
          ? `Collected ${kes(parsed.data.amount)} owed on Order #${order.orderNumber}${customerName(order) ? ` from ${customerName(order)}` : ""}`
          : `${parsed.data.method === "ROOM" ? "Charged" : "Recorded a payment of"} ${kes(parsed.data.amount)} on Order #${order.orderNumber}${parsed.data.method === "ROOM" ? " to a room" : ""}, rung up by ${(await employeeName(prisma, tid, order.createdBy)) ?? "another employee"}`,
      });
    }
    res.status(201).json({ order: withFinancials(updatedOrder, tax) });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

/** Completes a served order for whatever's been paid — the rest goes onto
 * the customer's balance as credit. Needs a customer attached once anything
 * is left owing. Idempotent-ish: on an already-full order it just marks it
 * COMPLETED / PAID. */
/** Marks a served order completed: paid in full, or with its shortfall on credit to customerId. */
async function completeServedOrder(
  tx: Prisma.TransactionClient,
  tid: string,
  order: { id: string; orderNumber: number; tableId: string | null; customerId: string | null },
  args: { total: number; paid: number; customerId: string | null; creditReason?: string; creditExpectedAt?: Date; by?: string },
) {
  const { total, paid, customerId } = args;
  const onCredit = money2(total - paid) > 0.01;
  await tx.posOrder.update({
    where: { id: order.id },
    data: {
      status: "COMPLETED",
      completedAt: new Date(),
      paymentStatus: paymentStatusFor(paid, total),
      creditReason: onCredit ? args.creditReason : null,
      creditExpectedAt: onCredit ? args.creditExpectedAt : null,
      ...(onCredit && customerId !== order.customerId ? { customerId } : {}),
    },
  });
  if (order.tableId) await releaseTableIfIdle(tx, order.tableId);
  await mergeDuplicateOrderLines(tx, order.id, { includeFlagged: true });
  await reconcileOrderCredit(tx, { tenantId: tid, orderId: order.id, orderNumber: order.orderNumber, customerId, status: "COMPLETED", paid, total, by: args.by });
}

posRouter.post("/orders/:id/settle", async (req, res) => {
  const id = req.params.id as string;
  const parsed = settleSchema.safeParse(req.body ?? {});
  if (!parsed.success) { res.status(400).json({ error: "Invalid settlement details", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const [order, tax] = await Promise.all([
    prisma.posOrder.findFirst({ where: { id, tenantId: tid }, include: orderInclude }),
    taxSettingsFor(tid),
  ]);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (!ownsOrder(order, req) && !(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "You can only complete your own orders" }); return; }
  if (order.status !== "SERVED") { res.status(409).json({ error: "Only a served order can be completed" }); return; }
  // Completing one part alone would leave the rest of the bill open: use /bill-groups/:id/settle.
  if (order.billGroupId && await prisma.posOrder.count({ where: { tenantId: tid, billGroupId: order.billGroupId, id: { not: order.id }, status: { notIn: ["COMPLETED", "CANCELLED"] } } }) > 0) {
    res.status(409).json({ error: "This order is part of a linked bill - complete the whole bill" });
    return;
  }
  if (hasPendingAdditions(order)) { res.status(409).json({ error: "The items added to this order haven't been handed over yet" }); return; }
  if (hasPendingReturnRequests(order)) {
    res.status(409).json({ error: "Approve or reject the pending return before completing this order" });
    return;
  }
  const { total } = computeOrderFinancials(order, tax);
  const paid = order.payments.reduce((s, p) => s + Number(p.amount), 0);
  const shortfall = money2(total - paid);
  if (shortfall > 0.01 && !order.customerId) {
    res.status(400).json({ error: "Attach a customer before completing this order on credit" });
    return;
  }
  if (shortfall > 0.01 && (!parsed.data.creditReason || !parsed.data.creditExpectedAt)) {
    res.status(400).json({ error: "Give a credit reason and expected payment date before completing on credit" });
    return;
  }
  const updated = await prisma.$transaction(async (tx) => {
    await completeServedOrder(tx, tid, order, { total, paid, customerId: order.customerId, creditReason: parsed.data.creditReason, creditExpectedAt: parsed.data.creditExpectedAt, by: req.userId });
    if (shortfall > 0.01) await logActivity(tx, req, { area: "POS", action: "pos.order.credit", target: orderTarget(order), locationId: order.locationId, reason: parsed.data.creditReason, summary: `Completed Order #${order.orderNumber} on credit - ${kes(shortfall)} owed by ${customerName(order) ?? "the customer"}` });
    return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
  });
  res.status(200).json({ order: withFinancials(updated, tax) });
});

/** Completes every served part of a linked bill together; whatever is still owed goes on credit to one customer. */
posRouter.post("/bill-groups/:billGroupId/settle", async (req, res) => {
  const parsed = settleSchema.safeParse(req.body ?? {});
  if (!parsed.success) { res.status(400).json({ error: "Invalid settlement details", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const [orders, tax] = await Promise.all([
    prisma.posOrder.findMany({ where: { tenantId: tid, billGroupId: req.params.billGroupId, status: { not: "CANCELLED" } }, include: orderInclude, orderBy: { orderNumber: "asc" } }),
    taxSettingsFor(tid),
  ]);
  if (orders.length === 0) { res.status(404).json({ error: "Linked bill not found" }); return; }
  if (orders.some((order) => !ownsOrder(order, req)) && !(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "You can only complete your own linked bills" }); return; }
  const notReady = orders.find((order) => !["SERVED", "COMPLETED"].includes(order.status));
  if (notReady) { res.status(409).json({ error: `Order #${notReady.orderNumber} must be served before this linked bill can be completed` }); return; }
  const served = orders.filter((order) => order.status === "SERVED");
  if (served.length === 0) { res.status(409).json({ error: "This linked bill is already completed" }); return; }
  if (served.some(hasPendingAdditions)) { res.status(409).json({ error: "Some added items on this bill haven't been handed over yet" }); return; }
  if (served.some(hasPendingReturnRequests)) { res.status(409).json({ error: "Approve or reject the pending return before completing this linked bill" }); return; }
  const rows = served.map((order) => ({ order, total: computeOrderFinancials(order, tax).total, paid: order.payments.reduce((s, p) => s + Number(p.amount), 0) }));
  const owing = rows.some((row) => money2(row.total - row.paid) > 0.01);
  const billCustomerId = orders.find((order) => order.customerId)?.customerId ?? null;
  if (owing && !billCustomerId) { res.status(400).json({ error: "Attach a customer before completing this linked bill on credit" }); return; }
  if (owing && (!parsed.data.creditReason || !parsed.data.creditExpectedAt)) { res.status(400).json({ error: "Give a credit reason and expected payment date before completing on credit" }); return; }
  const updated = await prisma.$transaction(async (tx) => {
    for (const { order, total, paid } of rows) {
      await completeServedOrder(tx, tid, order, { total, paid, customerId: order.customerId ?? billCustomerId, creditReason: parsed.data.creditReason, creditExpectedAt: parsed.data.creditExpectedAt, by: req.userId });
    }
    if (owing) {
      const owed = money2(rows.reduce((sum, row) => sum + row.total - row.paid, 0));
      const holder = orders.find((o) => o.customerId);
      await logActivity(tx, req, { area: "POS", action: "pos.order.credit", target: orderTarget(rows[0].order), locationId: rows[0].order.locationId, reason: parsed.data.creditReason, summary: `Completed Bill ${orders.map((o) => `#${o.orderNumber}`).join(" + ")} on credit - ${kes(owed)} owed by ${(holder && customerName(holder)) ?? "the customer"}` });
    }
    return tx.posOrder.findMany({ where: { tenantId: tid, billGroupId: req.params.billGroupId, status: { not: "CANCELLED" } }, include: orderInclude, orderBy: { orderNumber: "asc" } });
  });
  res.status(200).json({ orders: updated.map((order) => withFinancials(order, tax)) });
});

/** Attaches (or changes) the customer a POS order is for — used at
 * settlement when a walk-in turns out to need credit. Blocked once the
 * order has recorded credit against a different customer. */
posRouter.post("/orders/:id/customer", async (req, res) => {
  const id = req.params.id as string;
  const parsed = z.object({ customerId: z.string().trim().min(1) }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Choose a customer" }); return; }
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (!ownsOrder(order, req) && !(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "You can only manage your own orders" }); return; }
  if (["CANCELLED", "PENDING_CANCELLATION"].includes(order.status)) { res.status(409).json({ error: "This order can't be changed" }); return; }
  const customer = await prisma.customer.findFirst({ where: { id: parsed.data.customerId, tenantId: tid }, select: { id: true } });
  if (!customer) { res.status(400).json({ error: "Choose a customer from this property" }); return; }
  if (order.customerId && order.customerId !== customer.id) {
    const credited = await prisma.customerCreditEntry.count({ where: { orderId: order.id } });
    if (credited > 0) { res.status(409).json({ error: "This order already has credit recorded against a customer" }); return; }
  }
  const updated = await prisma.posOrder.update({ where: { id: order.id }, data: { customerId: customer.id }, include: orderInclude });
  const tax = await taxSettingsFor(tid);
  res.status(200).json({ order: withFinancials(updated, tax) });
});

posRouter.get("/orders/:id", async (req, res) => {
  const tid = tenantIdFor(req);
  const [order, tax] = await Promise.all([
    prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude }),
    taxSettingsFor(tid),
  ]);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  res.status(200).json({ order: await withServedBy(withFinancials(order, tax)) });
});

/** What a receipt prints: the order, or its whole linked bill on one sheet. */
posRouter.get("/orders/:id/receipt", async (req, res) => {
  const tid = tenantIdFor(req);
  const [order, tax] = await Promise.all([
    prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, include: orderInclude }),
    taxSettingsFor(tid),
  ]);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  res.status(200).json({ order: await receiptForOrder(order, tax) });
});

/** Mint (once) and return a public, no-auth link to this order's receipt. The
 * link's origin is taken from the calling app so it points back at whatever
 * host the POS is served from. */
posRouter.post("/orders/:id/share", async (req, res) => {
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, select: { id: true, shareToken: true } });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  let token = order.shareToken;
  if (!token) {
    token = randomBytes(12).toString("base64url");
    await prisma.posOrder.update({ where: { id: order.id }, data: { shareToken: token } });
  }

  const base = (req.get("origin") || process.env.PUBLIC_APP_URL || "").replace(/\/$/, "");
  res.status(200).json({ token, url: `${base}/r/${token}` });
});

const printerFields = { id: true, name: true, isActive: true, isDefault: true, hostSeenAt: true, locationId: true, location: { select: { id: true, name: true } } } as const;

posRouter.get("/printers", async (req, res) => {
  const printers = await prisma.printer.findMany({ where: { tenantId: tenantIdFor(req) }, select: printerFields, orderBy: [{ location: { name: "asc" } }, { name: "asc" }] });
  res.json({ printers });
});

posRouter.post("/printers", async (req, res) => {
  const parsed = z.object({ name: z.string().trim().min(2).max(60), locationId: z.string().cuid() }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Enter a printer name and its location" }); return; }
  const tid = tenantIdFor(req);
  const location = await prisma.location.findFirst({ where: { id: parsed.data.locationId, tenantId: tid }, select: { id: true } });
  if (!location) { res.status(400).json({ error: "Choose a valid location" }); return; }
  try {
    const printer = await prisma.printer.create({ data: { tenantId: tid, ...parsed.data }, select: printerFields });
    res.status(201).json({ printer });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") { res.status(409).json({ error: "A printer with this name already exists" }); return; }
    throw error;
  }
});

posRouter.patch("/printers/:id", async (req, res) => {
  const parsed = z.object({ name: z.string().trim().min(2).max(60).optional(), isActive: z.boolean().optional(), isDefault: z.boolean().optional() }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid printer" }); return; }
  const tid = tenantIdFor(req);
  try {
    const printer = await prisma.printer.findFirst({ where: { id: req.params.id, tenantId: tid }, select: { id: true, locationId: true } });
    if (!printer) { res.status(404).json({ error: "Printer not found" }); return; }
    await prisma.$transaction(async (tx) => {
      if (parsed.data.isDefault) {
        await tx.printer.updateMany({ where: { tenantId: tid, locationId: printer.locationId, isDefault: true }, data: { isDefault: false } });
      }
      await tx.printer.update({ where: { id: printer.id }, data: parsed.data });
    });
    res.json({ printer: await prisma.printer.findUniqueOrThrow({ where: { id: req.params.id }, select: printerFields }) });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") { res.status(409).json({ error: "A printer with this name already exists" }); return; }
    throw error;
  }
});

/** Queues a receipt for one specific printer. Only the computer hosting that
 * printer prints it (see GET /pos/print-jobs/pending). The printer decides the
 * location, so a bar receipt can never land on an accounts printer. */
posRouter.post("/orders/:id/print-jobs", async (req, res) => {
  const parsed = z.object({ printerId: z.string().cuid() }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Choose which printer this receipt goes to" }); return; }
  const tid = tenantIdFor(req);
  const order = await prisma.posOrder.findFirst({ where: { id: req.params.id, tenantId: tid }, select: { id: true } });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  const printer = await prisma.printer.findFirst({ where: { id: parsed.data.printerId, tenantId: tid }, select: { id: true, locationId: true, isActive: true, name: true } });
  if (!printer) { res.status(400).json({ error: "That printer doesn't exist" }); return; }
  if (!printer.isActive) { res.status(400).json({ error: printer.name + " is switched off" }); return; }
  const job = await prisma.printJob.create({
    data: { tenantId: tid, locationId: printer.locationId, printerId: printer.id, orderId: order.id, requestedBy: req.userId ?? null },
    select: { id: true, status: true, createdAt: true },
  });
  res.status(201).json({ job });
});

/** The full active add-on catalog for the checkout add-on picker, each with
 * its menu category so the client can filter. Managed via /api/addons. */
posRouter.get("/addons", async (req, res) => res.json({
  addons: await prisma.addon.findMany({
    where: { tenantId: tenantIdFor(req), isActive: true, scope: "MENU" },
    select: { id: true, name: true, description: true, price: true, imageUrl: true, menuCategoryId: true, menuCategory: { select: { id: true, name: true } } },
    orderBy: [{ menuCategory: { name: "asc" } }, { name: "asc" }],
  }),
}));

/** The add-ons the Services POS offers (Hot stones, Engine wash...), each tied to a service category or open to every service. */
posRouter.get("/service-addons", async (req, res) => res.json({
  addons: await prisma.addon.findMany({
    where: { tenantId: tenantIdFor(req), isActive: true, scope: "SERVICE" },
    select: { id: true, name: true, description: true, price: true, serviceCategoryId: true, serviceCategory: { select: { id: true, name: true } } },
    orderBy: [{ serviceCategory: { name: "asc" } }, { name: "asc" }],
  }),
}));

/** Returns the café-wide POS policy for this tenant. */
posRouter.get("/settings", async (req, res) => {
  const settings = await prisma.cafeSettings.findUnique({ where: { tenantId: tenantIdFor(req) } });
  res.status(200).json({ settings });
});

/** Creates or updates the café-wide POS and inventory policy. */
posRouter.put("/settings", async (req, res) => {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid café settings", details: parsed.error.flatten() });
    return;
  }

  const settings = await prisma.cafeSettings.upsert({
    where: { tenantId: tenantIdFor(req) },
    create: { tenantId: tenantIdFor(req), ...parsed.data },
    update: parsed.data,
  });

  res.status(200).json({ settings });
});

/** Lists the café items the cashier can add to an order. Managed (create/edit/delete) via /menu/items.
 * Location-scoped: a fixed-location employee always sees their own location's
 * menu; an unassigned employee sees only unallocated items until they pass
 * ?locationId= (the frontend should prompt them to pick one). Properties
 * that have never created a Location see everything, unfiltered. */
posRouter.get("/menu-items", async (req, res) => {
  const tid = tenantIdFor(req);
  const query = z.object({ locationId: z.string().cuid().optional(), includeRemote: z.enum(["true", "false"]).optional() }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid filters" }); return; }

  const [fixedLocationId, locationCount, taxDefaults] = await Promise.all([
    employeeLocationId(tid, req.userId),
    prisma.location.count({ where: { tenantId: tid } }),
    taxSettingsFor(tid),
  ]);
  const effectiveLocationId = fixedLocationId ?? query.data.locationId ?? null;
  const includeRemote = query.data.includeRemote === "true";
  // Where the kitchen must ask the store for ingredients, its own shelf is empty
  // by design - "how many can I sell" is what the supplying store still holds.
  const availabilityLocationId = await (async () => {
    if (!effectiveLocationId) return null;
    const loc = await prisma.location.findFirst({ where: { id: effectiveLocationId, tenantId: tid }, select: { id: true, serveMode: true, requireStoreDispatch: true, dispatchFromLocationId: true } });
    return loc && dispatchRequired(loc) ? (await supplyingStoreId(tid, loc)) ?? effectiveLocationId : effectiveLocationId;
  })();

  const where: Prisma.MenuItemWhereInput = {
    tenantId: tid,
    // Switched off (off the menu) or not available right now: either way, not on the POS.
    isActive: true,
    isAvailable: true,
    ...(locationCount > 0 && !includeRemote ? { OR: [{ locations: { none: {} } }, ...(effectiveLocationId ? [{ locations: { some: { id: effectiveLocationId } } }] : [])] } : {}),
  };

  // A sentinel that can never match a real location id — used instead of
  // omitting the `where` below (which would fetch every location's stock and
  // wrongly sum them). When there's genuinely no location context yet,
  // availableQuantity is forced to null (untracked) after the query, not
  // computed from this deliberately-empty result.
  const locationAllowsOutOfStockOrders = effectiveLocationId
    ? sellsWithoutStock(await prisma.location.findFirst({ where: { id: effectiveLocationId, tenantId: tid }, select: { serveMode: true, requireStoreDispatch: true, allowOutOfStockOrders: true } }))
    : false;
  const routingLocations = await prisma.location.findMany({ where: { tenantId: tid, isActive: true, canSellMenu: true }, select: { id: true, name: true, serveMode: true, type: true, requireStoreDispatch: true, dispatchFromLocationId: true, allowOutOfStockOrders: true } });
  // An item routed elsewhere (a cocktail posted from the restaurant goes to the bar) is
  // made there, so its stock - and whether that place may post out of stock - is the
  // routed location's, never the screen's own.
  const routedStockLocation = new Map<string, string>();
  for (const loc of routingLocations) {
    routedStockLocation.set(loc.id, dispatchRequired(loc) ? (await supplyingStoreId(tid, loc)) ?? loc.id : loc.id);
  }
  const stockLocationIds = [...new Set([availabilityLocationId, ...(effectiveLocationId ? routedStockLocation.values() : [])].filter((id): id is string => Boolean(id)))];
  const stockWhere = { locationId: stockLocationIds.length ? { in: stockLocationIds } : "__no_location__" };

  const rows = await prisma.menuItem.findMany({
    where,
    include: {
      menuCategory: true,
      product: { include: { packUnit: { select: { id: true, name: true } }, stocks: { where: stockWhere, select: { quantity: true, locationId: true } } } },
      locations: { where: { isActive: true, canSellMenu: true }, select: { id: true, name: true, serveMode: true, type: true } },
      recipe: { include: { ingredients: { include: { product: { include: { stocks: { where: stockWhere, select: { quantity: true, locationId: true } } } } } } } },
      variants: {
        where: { isActive: true },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        select: {
          id: true, name: true, price: true, sku: true,
          stockQtyPerUnit: true,
          recipe: { select: { ingredients: { select: { quantity: true, product: { select: { id: true, stocks: { where: stockWhere, select: { quantity: true, locationId: true } } } } } } } },
          ingredientOverrides: { select: { quantity: true, isRemoved: true, product: { select: { id: true, stocks: { where: stockWhere, select: { quantity: true, locationId: true } } } } } },
          stockProduct: {
            select: {
              id: true,
              name: true,
              unit: true,
              packUnit: { select: { id: true, name: true } },
              stocks: { where: stockWhere, select: { quantity: true, locationId: true } },
              tags: true,
            },
          },
        },
      },
    },
    orderBy: [{ menuCategory: { sortOrder: "asc" } }, { sortOrder: "asc" }, { name: "asc" }],
  });

  /** How many of this item (or variant) can be sold right now — floor(stock
   * / qty-per-unit), or the minimum across a recipe's ingredients. null means
   * untracked (no product/recipe link) — always orderable, no stock pill. */
  function availabilityFor(stockQty: number, perUnit: number | null | undefined): number | null {
    const per = Number(perUnit ?? 1);
    return per > 0 ? Math.floor(stockQty / per) : null;
  }

  const items = rows.map(({ menuCategory, taxRate, taxMode, taxTreatment, product, recipe, variants, stockQtyPerUnit, ...item }) => {
    // The same rule the order routing uses, so the card says where it will really go.
    const route = fulfillmentTarget({ locations: item.locations, product, variants }, effectiveLocationId, routingLocations);
    const fulfillmentLocation = route.target ?? (route.ambiguous ? item.locations[0] ?? null : null);
    const fulfillment = fulfillmentLocation ? routingLocations.find((loc) => loc.id === fulfillmentLocation.id) ?? null : null;
    const stockLocationId = fulfillmentLocation ? routedStockLocation.get(fulfillmentLocation.id) ?? fulfillmentLocation.id : availabilityLocationId;
    const qtyAt = (stocks: { quantity: unknown; locationId: string }[]) => Number(stocks.find((row) => row.locationId === stockLocationId)?.quantity ?? 0);
    let availableQuantity: number | null = null;
    let availabilityUnitLabel: string | null = null;
    if (product) {
      availableQuantity = availabilityFor(qtyAt(product.stocks), stockQtyPerUnit != null ? Number(stockQtyPerUnit) : null);
      // packLabel is the noun for one PACK ("Bottle") — what availableQuantity
      // actually counts once stockQtyPerUnit divides pack-unit stock (ml) back
      // down to whole packs. The raw pack UNIT name ("Millilitres") describes
      // how the stock is held, not what's being counted, and reads as if there
      // were only a couple of millilitres left — only fall back to it (then
      // product.unit) for a product with no packLabel at all.
      availabilityUnitLabel = product.packLabel ?? product.packUnit?.name ?? product.unit;
    } else if (recipe && recipe.ingredients.length > 0) {
      const perIngredient = recipe.ingredients.map((ing) => availabilityFor(qtyAt(ing.product.stocks), Number(ing.quantity)));
      availableQuantity = perIngredient.every((n) => n !== null) ? Math.min(...(perIngredient as number[])) : null;
      availabilityUnitLabel = "servings";
    }
    // A variant made from its own recipe: servings = the scarcest effective ingredient.
    const recipeAvailability = (v: (typeof variants)[number]): number | null => {
      if (!v.recipe) return null;
      const merged = new Map<string, { per: number; stock: number }>();
      for (const ing of v.recipe.ingredients) merged.set(ing.product.id, { per: Number(ing.quantity), stock: qtyAt(ing.product.stocks) });
      for (const o of v.ingredientOverrides) {
        if (o.isRemoved) merged.delete(o.product.id);
        else merged.set(o.product.id, { per: Number(o.quantity), stock: qtyAt(o.product.stocks) });
      }
      const counts = [...merged.values()].filter((m) => m.per > 0).map((m) => Math.floor(m.stock / m.per));
      return counts.length ? Math.min(...counts) : null;
    };
    const variantsWithStock = variants.map(({ stockProduct, stockQtyPerUnit: variantPerUnit, recipe: variantRecipe, ingredientOverrides, ...variant }) => ({
      ...variant,
      stockQtyPerUnit: variantPerUnit,
      stockProduct: stockProduct
        ? {
            id: stockProduct.id,
            name: stockProduct.name,
            unit: stockProduct.unit,
            packUnit: stockProduct.packUnit,
          }
        : null,
      availableQuantity: stockProduct ? availabilityFor(qtyAt(stockProduct.stocks), variantPerUnit != null ? Number(variantPerUnit) : null) : recipeAvailability({ ...variant, recipe: variantRecipe, ingredientOverrides } as (typeof variants)[number]),
      availabilityUnitLabel: stockProduct ? variant.name : variantRecipe ? "servings" : null,
    }));
    // A base item with no stock link of its own but stock-tracked variants
    // (e.g. spirits: the item carries no product/recipe, each pour size —
    // Tot/Double/Bottle — draws from the same bottle stock independently) —
    // the card's at-a-glance figure is the best case among them.
    if (availableQuantity === null && variantsWithStock.some((v) => v.availableQuantity !== null)) {
      const bestVariant = variantsWithStock.reduce((best, v) => ((v.availableQuantity ?? -1) > (best.availableQuantity ?? -1) ? v : best));
      availableQuantity = bestVariant.availableQuantity;
      availabilityUnitLabel = bestVariant.availabilityUnitLabel;
    }
    if (!effectiveLocationId) availableQuantity = null;
    return {
      ...item,
      category: menuCategory,
      variants: variantsWithStock.map((v) => ({ ...v, availableQuantity: effectiveLocationId ? v.availableQuantity : null })),
      availableQuantity,
      availabilityUnitLabel: effectiveLocationId ? availabilityUnitLabel : null,
      locationAllowsOutOfStockOrders: fulfillment ? sellsWithoutStock(fulfillment) : locationAllowsOutOfStockOrders,
      fulfillmentLocationId: fulfillmentLocation?.id ?? null,
      fulfillmentLocationName: fulfillmentLocation?.name ?? null,
      fulfillmentServeMode: fulfillmentLocation?.serveMode ?? null,
      // Resolved effective tax (item override else tenant default) so the cart
      // can show a correct preview. The server re-resolves and snapshots this
      // on order create — the client value is never trusted for money.
      taxRate: taxRate ?? taxDefaults?.taxRate ?? null,
      taxMode: taxMode ?? taxDefaults?.taxMode ?? null,
      taxTreatment: taxTreatment ?? taxDefaults?.taxTreatment ?? null,
    };
  });
  res.status(200).json({ items });
});

/** Lists the products the cashier can add to a retail sale at their location
 * — every active sellable one, including zero-stock (shown, not hidden, so
 * "we don't have this" is visible at a glance rather than the item just
 * disappearing from the grid). */
posRouter.get("/product-items", async (req, res) => {
  const tid = tenantIdFor(req);
  const query = z.object({ locationId: z.string().cuid().optional() }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid filters" }); return; }
  const scope = await scopedLocationIds(tid, req.userId, query.data.locationId);
  if ("error" in scope) { res.status(403).json({ error: scope.error }); return; }
  const effectiveLocationId = scope.ids?.[0] ?? null;
  if (!effectiveLocationId) { res.status(200).json({ items: [] }); return; }

  const items = await prisma.product.findMany({
    where: { tenantId: tid, isActive: true, sellsDirectly: true },
    include: { category: true, packUnit: { select: { id: true, name: true } }, stocks: { where: { locationId: effectiveLocationId }, select: { quantity: true } } },
    orderBy: { name: "asc" },
  });
  res.status(200).json({
    items: items.map((item) => {
      const stockQuantity = Number(item.stocks[0]?.quantity ?? 0);
      const packSize = Number(item.packSize) || 0;
      return { ...item, availableQuantity: packSize > 0 ? Math.floor(stockQuantity / packSize) : stockQuantity };
    }),
  });
});

posRouter.get("/product-stock", async (req, res) => {
  const tid = tenantIdFor(req);
  const query = z.object({
    locationId: z.string().cuid().optional(),
    search: z.string().trim().max(100).optional(),
    categoryId: z.string().cuid().optional(),
    stock: z.enum(["ALL", "IN", "LOW", "OUT"]).default("ALL"),
    inStockOnly: z.coerce.boolean().default(false),
  }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid filters" }); return; }
  const scope = await scopedLocationIds(tid, req.userId, query.data.locationId);
  if ("error" in scope) { res.status(403).json({ error: scope.error }); return; }
  const locationIds = scope.ids;
  if (locationIds && locationIds.length === 0) { res.status(200).json({ products: [], categories: [], summary: { totalProducts: 0, totalUnits: 0, lowStock: 0, outOfStock: 0 } }); return; }

  // A location's products are the ones tagged for its section (a zero-stock
  // product is still in its section) plus anything that has stock there.
  const locationTypes = locationIds
    ? (await prisma.location.findMany({ where: { tenantId: tid, id: { in: locationIds } }, select: { type: true } })).map((l) => l.type)
    : [];
  const where: Prisma.ProductWhereInput = {
    tenantId: tid,
    isActive: true,
    isExpenseItem: false,
    ...(locationIds ? { OR: [
      { tags: { hasSome: locationTypes } },
      { stocks: { some: { locationId: { in: locationIds }, quantity: { not: 0 } } } },
    ] } : {}),
  };
  const products = await prisma.product.findMany({
    where,
    select: {
      id: true, name: true, sku: true, barcode: true, brand: true, unit: true,
      reorderLevel: true, maxStockLevel: true, sellingPrice: true, sellsDirectly: true,
      packSize: true, packLabel: true, packUnit: { select: { id: true, name: true } },
      category: { select: { id: true, name: true } },
      stocks: { where: locationIds ? { locationId: { in: locationIds } } : {}, select: { locationId: true, quantity: true, location: { select: { id: true, name: true } } } },
    },
    orderBy: { name: "asc" },
  });

  const rows = products.map((product) => {
    const quantity = product.stocks.reduce((sum, stock) => sum + Number(stock.quantity), 0);
    const reorderLevel = Number(product.reorderLevel);
    return {
      id: product.id,
      name: product.name,
      sku: product.sku,
      barcode: product.barcode,
      brand: product.brand,
      category: product.category,
      unit: product.unit,
      quantity,
      reorderLevel,
      maxStockLevel: product.maxStockLevel == null ? null : Number(product.maxStockLevel),
      sellingPrice: product.sellingPrice == null ? null : Number(product.sellingPrice),
      sellsDirectly: product.sellsDirectly,
      packSize: product.packSize == null ? null : Number(product.packSize),
      packLabel: product.packLabel,
      packUnit: product.packUnit,
      low: quantity > 0 && quantity <= reorderLevel,
      out: quantity <= 0,
      stockByLocation: product.stocks.map((stock) => ({ locationId: stock.locationId, locationName: stock.location.name, quantity: Number(stock.quantity) })),
    };
  });
  const locationRows = query.data.inStockOnly ? rows.filter((row) => row.quantity > 0) : rows;
  // Categories come from this location's products only, before search/category
  // narrow the list, so the dropdown never offers a category with nothing in it.
  const categoryMap = new Map<string, { id: string; name: string }>();
  for (const row of locationRows) if (row.category) categoryMap.set(row.category.id, row.category);
  const categories = [...categoryMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  const term = query.data.search?.toLowerCase();
  const visibleRows = locationRows.filter((row) =>
    (!query.data.categoryId || row.category?.id === query.data.categoryId)
    && (!term || [row.name, row.sku, row.barcode, row.brand].some((value) => value?.toLowerCase().includes(term))));
  const filtered = visibleRows.filter((row) =>
    query.data.stock === "IN" ? !row.out : query.data.stock === "LOW" ? row.low : query.data.stock === "OUT" ? row.out : true);
  res.status(200).json({
    products: filtered,
    categories,
    summary: {
      totalProducts: visibleRows.length,
      totalUnits: visibleRows.reduce((sum, row) => sum + row.quantity, 0),
      lowStock: visibleRows.filter((row) => row.low).length,
      outOfStock: visibleRows.filter((row) => row.out).length,
    },
  });
});

/** Lists the services the cashier can add to a sale at their location.
 * Same unallocated-means-everywhere convention as menu items. */
posRouter.get("/service-items", async (req, res) => {
  const tid = tenantIdFor(req);
  const query = z.object({ locationId: z.string().cuid().optional() }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid filters" }); return; }
  const [fixedLocationId, locationCount] = await Promise.all([
    employeeLocationId(tid, req.userId),
    prisma.location.count({ where: { tenantId: tid } }),
  ]);
  const effectiveLocationId = fixedLocationId ?? query.data.locationId ?? null;

  const where: Prisma.ServiceWhereInput = {
    tenantId: tid,
    isActive: true,
    ...(locationCount > 0 ? { OR: [{ locations: { none: {} } }, ...(effectiveLocationId ? [{ locations: { some: { id: effectiveLocationId } } }] : [])] } : {}),
  };
  const [items, taxDefaults] = await Promise.all([
    prisma.service.findMany({
      where,
      include: {
        category: true,
        unit: true,
        locations: { select: { id: true, name: true } },
        variants: { where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, name: true, price: true, durationMinutes: true, sku: true } },
      },
      orderBy: { name: "asc" },
    }),
    taxSettingsFor(tid),
  ]);
  // Same resolution as menu items: the service's own override, else the property default -
  // the till previews exactly what the server will snapshot on the sale.
  res.status(200).json({
    items: items.map((item) => ({
      ...item,
      taxRate: item.taxRate ?? taxDefaults?.taxRate ?? null,
      taxMode: item.taxMode ?? taxDefaults?.taxMode ?? null,
      taxTreatment: item.taxTreatment ?? taxDefaults?.taxTreatment ?? null,
    })),
  });
});

/** Validates service lines against the live catalogue (option required once a service has options, add-ons only from
 * the service's own category, location allocation, price override needs a reason) and returns the order-item rows,
 * each carrying the tax, cost and price snapshot it is sold under. Shared by "Pay now" sales, started tabs and lines
 * added to a running tab. Throws { status } on the first problem. */
/** Rings up a retail (Products) or service sale. Neither has a kitchen step,
 * so the order is created directly as SERVED — payment is taken immediately
 * after via the same POST /orders/:id/payments used for food. */
posRouter.post("/retail-orders", async (req, res) => {
  const parsed = retailOrderSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid order", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  if (await shiftPastBusinessDayCutover(tid, req.userId)) {
    res.status(409).json({ error: "Your shift has run past today's business-day cutover. Finish and pay out your open orders, then end your shift — new orders can't be started until then.", code: "SHIFT_PAST_BUSINESS_DAY" });
    return;
  }

  const locationResult = await resolveEffectiveLocation(tid, req.userId, parsed.data.locationId);
  if ("error" in locationResult) { res.status(400).json({ error: locationResult.error }); return; }
  const { location } = locationResult;
  const channel = parsed.data.channel;
  if (location && channel === "PRODUCTS" && !location.canSellProducts) { res.status(409).json({ error: `${location.name} isn't set up to sell products` }); return; }
  if (location && channel === "SERVICES" && !location.canSellServices) { res.status(409).json({ error: `${location.name} isn't set up to sell services` }); return; }
  const effectiveLocationId = location?.id ?? null;

  let customerId: string | undefined;
  try {
    customerId = await resolveCustomerId(tid, parsed.data.customerId);
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
  const tax = await taxSettingsFor(tid);
  // Retail lines carry the tenant's default tax treatment as their snapshot,
  // the same way a menu line carries its own — keeps receipts and the tax
  // breakdown complete across every channel.
  const retailFallbackTax = { taxRate: tax?.taxRate ?? null, taxMode: tax?.taxMode ?? null, taxTreatment: tax?.taxTreatment ?? null };

  try {
    const order = await prisma.$transaction(async (tx) => {
      let itemsCreate: Prisma.PosOrderItemUncheckedCreateWithoutOrderInput[];
      const productNames = new Map<string, string>();
      const productsById = new Map<string, SaleProductSnapshot>();

      if (channel === "PRODUCTS") {
        if (!effectiveLocationId) throw Object.assign(new Error("Choose which location this sale is for"), { status: 400 });
        const productIds = parsed.data.items.map((item) => item.productId);
        const products = await tx.product.findMany({
          where: { id: { in: productIds }, tenantId: tid, isActive: true, sellsDirectly: true },
          select: { id: true, name: true, sellingPrice: true, taxRate: true, taxMode: true, taxTreatment: true, packSize: true },
        });
        if (products.length !== new Set(productIds).size) throw Object.assign(new Error("Every item must be an active, sellable product from this property"), { status: 400 });
        for (const p of products) {
          productNames.set(p.id, p.name);
          productsById.set(p.id, p);
        }
        const memberDiscount = await currentMemberDiscount(tx, tid, customerId);
        itemsCreate = parsed.data.items.map((item) => {
          const product = productsById.get(item.productId)!;
          const list = Number(product.sellingPrice);
          const member = Boolean(memberDiscount?.onProducts && memberDiscount.percent > 0);
          return {
            productId: item.productId,
            quantity: item.quantity,
            unitPrice: member ? Math.round(list * (1 - memberDiscount!.percent / 100) * 100) / 100 : product.sellingPrice!,
            ...(member ? { listPrice: product.sellingPrice!, priceOverrideReason: memberDiscount!.label, priceOverriddenBy: req.userId } : {}),
            taxRate: product.taxRate ?? retailFallbackTax.taxRate,
            taxMode: product.taxMode ?? retailFallbackTax.taxMode,
            taxTreatment: product.taxTreatment ?? retailFallbackTax.taxTreatment,
          };
        });
      } else {
        itemsCreate = await resolveServiceLines(tx, tid, parsed.data.items, effectiveLocationId, req.userId, retailFallbackTax, await currentMemberDiscount(tx, tid, customerId));
      }

      const last = await tx.posOrder.findFirst({ where: { tenantId: tid }, orderBy: { orderNumber: "desc" }, select: { orderNumber: true } });
      const created = await tx.posOrder.create({
        data: {
          tenantId: tid,
          orderNumber: (last?.orderNumber ?? 0) + 1,
          channel,
          status: "SERVED",
          servedAt: new Date(),
          locationId: effectiveLocationId,
          customerId,
          createdBy: req.userId,
          notes: parsed.data.notes,
          discount: parsed.data.discount,
          items: { create: itemsCreate },
        },
        include: orderInclude,
      });

      if (channel === "PRODUCTS") {
        for (const item of parsed.data.items) {
          const product = productsById.get(item.productId)!;
          const stockQuantity = item.quantity * (Number(product.packSize) || 1);
          try {
            await recordStockMovement(tx, {
              tenantId: tid, productId: item.productId, locationId: effectiveLocationId!, type: "SALE",
              quantity: -stockQuantity, note: `Sold — POS order #${created.orderNumber}`,
              sourceType: "POS_ORDER", sourceRefId: created.id, performedBy: req.userId ?? null,
              label: productNames.get(item.productId) ?? "stock",
            });
          } catch (error) {
            if (error instanceof InsufficientStockError) throw Object.assign(new Error(`Not enough ${error.label} at this location`), { status: 409 });
            throw error;
          }
        }
      }
      if (channel === "SERVICES") {
        // A service that uses a product or recipe (lotion, wash chemicals) consumes it now,
        // from the location it's sold at - the same maths and ledger as a menu item.
        const requirements = computeStockRequirements(created.items);
        if (requirements.size > 0) {
          const stockLocationId = await resolveStockLocationId(tid, effectiveLocationId);
          if (!stockLocationId) throw Object.assign(new Error("No location is configured to hold stock for this sale"), { status: 400 });
          await deductStockForOrder(tx, tid, requirements, stockLocationId, created.orderNumber, req);
        }
      }
      return created;
    });
    res.status(201).json({ order: withFinancials(order, tax) });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return; }
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
});

// ── Active services ─────────────────────────────────────────────────────────
// A service can be started now and paid at the end: the tab is a SERVICES order
// kept OPEN (running), you can extend it or add more services to it, and completing
// it marks it SERVED - the moment its stock is consumed - after which it is paid with
// the same payments / settle (credit) routes as any other sale. Cancelling uses the
// existing cancel-request / approval flow.

const serviceOrderSchema = z.object({
  locationId: z.string().trim().min(1).optional(),
  customerId: z.string().trim().min(1).optional(),
  // What to call the tab on the Active screen (Pool, Room 5, car KDA 123A). Kept as the order note.
  label: z.string().trim().max(120).optional(),
  items: z.array(serviceLineSchema).min(1),
});
const addServiceLinesSchema = z.object({ items: z.array(serviceLineSchema).min(1) });
const extendServiceSchema = z.object({ itemId: z.string().trim().min(1), quantity: z.coerce.number().int().min(1).max(999) });

const stockLineInclude = {
  service: { select: serviceStockSelect },
  serviceVariant: { select: serviceVariantStockSelect },
  addons: { include: { addon: { include: addonStockInclude } } },
} satisfies Prisma.PosOrderItemInclude;

/** A service tab the caller may still change: a SERVICES order, still running, that they rang up. */
async function loadRunningServiceTab(tid: string, id: string, req: { userId?: string }) {
  const order = await prisma.posOrder.findFirst({ where: { id, tenantId: tid, channel: "SERVICES" }, include: orderInclude });
  if (!order) throw Object.assign(new Error("Service not found"), { status: 404 });
  if (!ownsOrder(order, req)) throw Object.assign(new Error("You can only change your own services"), { status: 403 });
  if (order.status !== "OPEN") throw Object.assign(new Error("This service is no longer running"), { status: 409 });
  return order;
}

/** Refuses when the stock the given lines will consume isn't there (checked when a service starts or grows, taken when it completes). */
async function assertServiceStock(tx: Prisma.TransactionClient, tid: string, locationId: string | null, items: Parameters<typeof computeStockRequirements>[0]) {
  const requirements = computeStockRequirements(items);
  if (requirements.size === 0) return;
  const stockLocationId = await resolveStockLocationId(tid, locationId);
  if (!stockLocationId) throw Object.assign(new Error("No location is configured to hold stock for this service"), { status: 400 });
  await assertStockAvailable(tx, tid, requirements, stockLocationId);
}

const respondServiceError = (res: import("express").Response, error: unknown) => {
  if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
  if (error instanceof Error && error.message.startsWith("Not enough ")) { res.status(409).json({ error: error.message }); return; }
  throw error;
};

/** Starts a service to be paid at the end. */
posRouter.post("/service-orders", async (req, res) => {
  const parsed = serviceOrderSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid service", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  const locationResult = await resolveEffectiveLocation(tid, req.userId, parsed.data.locationId);
  if ("error" in locationResult) { res.status(400).json({ error: locationResult.error }); return; }
  const { location } = locationResult;
  if (location && !location.canSellServices) { res.status(409).json({ error: `${location.name} isn't set up to sell services` }); return; }
  const effectiveLocationId = location?.id ?? null;
  try {
    const customerId = await resolveCustomerId(tid, parsed.data.customerId);
    const tax = await taxSettingsFor(tid);
    const fallbackTax = { taxRate: tax?.taxRate ?? null, taxMode: tax?.taxMode ?? null, taxTreatment: tax?.taxTreatment ?? null };
    const order = await prisma.$transaction(async (tx) => {
      const itemsCreate = await resolveServiceLines(tx, tid, parsed.data.items, effectiveLocationId, req.userId, fallbackTax, await currentMemberDiscount(tx, tid, customerId));
      const last = await tx.posOrder.findFirst({ where: { tenantId: tid }, orderBy: { orderNumber: "desc" }, select: { orderNumber: true } });
      const created = await tx.posOrder.create({
        data: { tenantId: tid, orderNumber: (last?.orderNumber ?? 0) + 1, channel: "SERVICES", status: "OPEN", locationId: effectiveLocationId, customerId, createdBy: req.userId, notes: parsed.data.label, discount: 0, items: { create: itemsCreate } },
        include: orderInclude,
      });
      await assertServiceStock(tx, tid, effectiveLocationId, created.items);
      return created;
    });
    res.status(201).json({ order: withFinancials(order, tax) });
  } catch (error) { respondServiceError(res, error); }
});

/** Adds more services to a running tab. */
posRouter.post("/orders/:id/service-lines", async (req, res) => {
  const parsed = addServiceLinesSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid services", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  try {
    const order = await loadRunningServiceTab(tid, req.params.id as string, req);
    const tax = await taxSettingsFor(tid);
    const fallbackTax = { taxRate: tax?.taxRate ?? null, taxMode: tax?.taxMode ?? null, taxTreatment: tax?.taxTreatment ?? null };
    const updated = await prisma.$transaction(async (tx) => {
      const rows = await resolveServiceLines(tx, tid, parsed.data.items, order.locationId, req.userId, fallbackTax, await currentMemberDiscount(tx, tid, order.customerId));
      const added = [];
      for (const row of rows) added.push(await tx.posOrderItem.create({ data: { ...row, orderId: order.id }, include: stockLineInclude }));
      await assertServiceStock(tx, tid, order.locationId, added);
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    res.status(201).json({ order: withFinancials(updated, tax) });
  } catch (error) { respondServiceError(res, error); }
});

/** Extends a running service by more units (the pool for one more hour): same service, option and price as the line it extends. */
posRouter.post("/orders/:id/extend", async (req, res) => {
  const parsed = extendServiceSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid extension", details: parsed.error.flatten() }); return; }
  const tid = tenantIdFor(req);
  try {
    const order = await loadRunningServiceTab(tid, req.params.id as string, req);
    const item = order.items.find((row) => row.id === parsed.data.itemId);
    if (!item || !item.serviceId) throw Object.assign(new Error("That line isn't a service on this tab"), { status: 404 });
    const tax = await taxSettingsFor(tid);
    const updated = await prisma.$transaction(async (tx) => {
      const added = await tx.posOrderItem.create({
        data: {
          orderId: order.id,
          serviceId: item.serviceId,
          serviceVariantId: item.serviceVariantId,
          quantity: parsed.data.quantity,
          // Everything is copied from the line being extended, so the extension is billed exactly like it.
          unitPrice: item.unitPrice,
          listPrice: item.listPrice,
          priceOverrideReason: item.priceOverrideReason,
          priceOverriddenBy: item.priceOverriddenBy,
          taxRate: item.taxRate,
          taxMode: item.taxMode,
          taxTreatment: item.taxTreatment,
          unitCost: item.unitCost,
          extendsItemId: item.extendsItemId ?? item.id,
        },
        include: stockLineInclude,
      });
      await assertServiceStock(tx, tid, order.locationId, [added]);
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    res.status(201).json({ order: withFinancials(updated, tax) });
  } catch (error) { respondServiceError(res, error); }
});

/** Removes a service (and its extensions) from a running tab; the last one can't go - cancel the tab instead. */
posRouter.delete("/orders/:id/service-lines/:itemId", async (req, res) => {
  const tid = tenantIdFor(req);
  try {
    const order = await loadRunningServiceTab(tid, req.params.id as string, req);
    const item = order.items.find((row) => row.id === req.params.itemId);
    if (!item) throw Object.assign(new Error("That line isn't on this tab"), { status: 404 });
    const rootId = item.extendsItemId ?? item.id;
    const doomed = order.items.filter((row) => row.id === rootId || row.extendsItemId === rootId).length;
    if (order.items.length - doomed < 1) throw Object.assign(new Error("Cancel the service instead of removing its only line"), { status: 409 });
    await prisma.posOrderItem.deleteMany({ where: { orderId: order.id, OR: [{ id: rootId }, { extendsItemId: rootId }] } });
    const [updated, tax] = await Promise.all([prisma.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude }), taxSettingsFor(tid)]);
    res.status(200).json({ order: withFinancials(updated, tax) });
  } catch (error) { respondServiceError(res, error); }
});

/** Ends a running service: it becomes SERVED (ready to be paid) and the stock it used leaves the shelf. */
posRouter.post("/orders/:id/complete-service", async (req, res) => {
  const tid = tenantIdFor(req);
  try {
    const order = await loadRunningServiceTab(tid, req.params.id as string, req);
    const tax = await taxSettingsFor(tid);
    const updated = await prisma.$transaction(async (tx) => {
      // Claim first, conditionally: a double tap can't complete (and consume stock) twice.
      const claimed = await tx.posOrder.updateMany({ where: { id: order.id, status: "OPEN" }, data: { status: "SERVED", servedAt: new Date() } });
      if (claimed.count === 0) throw Object.assign(new Error("This service was already completed"), { status: 409 });
      const requirements = computeStockRequirements(order.items);
      if (requirements.size > 0) {
        const stockLocationId = await resolveStockLocationId(tid, order.locationId);
        if (!stockLocationId) throw Object.assign(new Error("No location is configured to hold stock for this service"), { status: 400 });
        await deductStockForOrder(tx, tid, requirements, stockLocationId, order.orderNumber, req);
      }
      return tx.posOrder.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
    });
    res.status(200).json({ order: withFinancials(updated, tax) });
  } catch (error) { respondServiceError(res, error); }
});

// ============================================================================
// Print job relay — see the PrintJob schema comment for the design. A device
// polls /pending for its own working location, atomically /claim's one
// before printing it (so two polling hosts never both print the same job),
// then reports back /complete or /fail.
// ============================================================================

posRouter.get("/print-jobs/pending", async (req, res) => {
  const tid = tenantIdFor(req);
  const query = z.object({ printerId: z.string().cuid() }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "A printerId is required" }); return; }
  // Record that a computer is printing for this printer (Printer Settings warns
  // when none is). Written at most every 30s, not on every 3s poll.
  const now = new Date();
  await prisma.printer.updateMany({
    where: { id: query.data.printerId, tenantId: tid, OR: [{ hostSeenAt: null }, { hostSeenAt: { lt: new Date(now.getTime() - 30_000) } }] },
    data: { hostSeenAt: now },
  });
  const jobs = await prisma.printJob.findMany({
    where: { tenantId: tid, printerId: query.data.printerId, status: "PENDING" },
    select: { id: true, orderId: true, kind: true, createdAt: true, nudgedAt: true },
    orderBy: { createdAt: "asc" },
    take: 20,
  });
  res.status(200).json({ jobs });
});

/** The requester flags a still-pending job as taking a while — surfaced to
 * whichever device is polling /pending (the print-job indicator badge) so a
 * stuck job is visible there instead of silently waiting on a tab that's
 * closed, asleep, or lost its Bluetooth connection. */
posRouter.post("/print-jobs/:id/nudge", async (req, res) => {
  const tid = tenantIdFor(req);
  const updated = await prisma.printJob.updateMany({
    where: { id: req.params.id, tenantId: tid, status: { in: ["PENDING", "CLAIMED"] } },
    data: { nudgedAt: new Date() },
  });
  if (!updated.count) { res.status(409).json({ error: "This job has already finished" }); return; }
  res.status(204).send();
});

posRouter.post("/print-jobs/:id/claim", async (req, res) => {
  const tid = tenantIdFor(req);
  const printOptions = z.object({ columns: z.number().int().min(24).max(64).optional() }).safeParse(req.body ?? {});
  if (!printOptions.success) { res.status(400).json({ error: "Invalid printer columns" }); return; }
  const claimed = await prisma.printJob.updateMany({
    where: { id: req.params.id, tenantId: tid, status: "PENDING" },
    data: { status: "CLAIMED", claimedBy: req.userId ?? null, claimedAt: new Date() },
  });
  if (!claimed.count) { res.status(409).json({ error: "Already claimed by another device, or not found" }); return; }
  const job = await prisma.printJob.findUniqueOrThrow({ where: { id: req.params.id }, select: { id: true, orderId: true, status: true, kind: true, dispatchRequestId: true, ticket: true } });
  // A dispatch slip travels with the claim, so the printing device needs no store permissions of its own.
  // A dispatch slip is frozen when queued (lib/dispatchAuto); older jobs are built now.
  const slip = job.kind === "DISPATCH" && job.dispatchRequestId
    ? (job.ticket as unknown as NonNullable<Awaited<ReturnType<typeof dispatchSlipFor>>> | null) ?? await dispatchSlipFor(tid, job.dispatchRequestId)
    : null;
  const ticket = job.kind === "ORDER_TICKET" && job.ticket ? (job.ticket as unknown as OrderTicket) : null;
  const profile = slip || ticket ? await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: { businessName: true } }) : null;
  const columns = printOptions.data.columns ?? 42;
  // A slip can print several times (Location.dispatchSlipCopies) - each copy cut on its own.
  const copies = Math.min(5, Math.max(1, Number((job.ticket as { copies?: number } | null)?.copies) || 1));
  const data = slip ? Buffer.concat(Array.from({ length: copies }, () => renderDispatchPrint(slip, columns, profile?.businessName ?? ''))).toString('base64')
    : ticket ? renderOrderTicketPrint(ticket, columns, profile?.businessName ?? '').toString('base64')
    : null;
  const { ticket: _ticket, ...jobOut } = job;
  res.status(200).json({ job: jobOut, slip, data });
});

posRouter.post("/print-jobs/:id/complete", async (req, res) => {
  const tid = tenantIdFor(req);
  const updated = await prisma.printJob.updateMany({
    where: { id: req.params.id, tenantId: tid, status: "CLAIMED" },
    data: { status: "DONE", completedAt: new Date() },
  });
  if (!updated.count) { res.status(404).json({ error: "Print job not found or not claimed" }); return; }
  res.status(204).send();
});

posRouter.post("/print-jobs/:id/fail", async (req, res) => {
  const tid = tenantIdFor(req);
  const data = z.object({ error: z.string().trim().max(300).optional() }).safeParse(req.body);
  const updated = await prisma.printJob.updateMany({
    where: { id: req.params.id, tenantId: tid, status: "CLAIMED" },
    data: { status: "FAILED", completedAt: new Date(), error: data.success ? (data.data.error ?? null) : null },
  });
  if (!updated.count) { res.status(404).json({ error: "Print job not found or not claimed" }); return; }
  res.status(204).send();
});

/** So a waiter's screen can show "Printing…" -> "Printed"/"Failed" instead
 * of a fire-and-forget toast, without needing its own polling endpoint. */
posRouter.get("/print-jobs/:id", async (req, res) => {
  const tid = tenantIdFor(req);
  const job = await prisma.printJob.findFirst({ where: { id: req.params.id, tenantId: tid }, select: { id: true, status: true, error: true, nudgedAt: true } });
  if (!job) { res.status(404).json({ error: "Print job not found" }); return; }
  res.status(200).json({ job });
});
