import type { Prisma } from "@prisma/client";

import { prisma } from "./prisma.js";
import { DispatchError, dispatchRequired, orderDispatchInfo, sellsWithoutStock, untrackedProductIds } from "./dispatch.js";
import { recordStockMovement, InsufficientStockError } from "./stockLedger.js";
import { computeStockRequirements, type OrderItemForStock } from "./stockRequirements.js";
import { perSaleRequirements } from "./trackingMode.js";

/** Falls back to the tenant's warehouse (type STORE) when a sale has no
 * location of its own — e.g. a property that isn't using locations at all. */
export async function resolveStockLocationId(tid: string, orderLocationId: string | null): Promise<string | null> {
  if (orderLocationId) return orderLocationId;
  const store = await prisma.location.findFirst({ where: { tenantId: tid, type: "STORE" }, orderBy: { createdAt: "asc" }, select: { id: true } });
  return store?.id ?? null;
}

/** Decrements ProductStock for each requirement and logs a matching SALE
 * movement — the actual moment ingredients leave the building. Throws (never
 * responds directly) so callers can shape their own error response. */
export async function deductStockForOrder(
  tx: Prisma.TransactionClient,
  tid: string,
  requirements: Map<string, { quantity: number; name: string }>,
  locationId: string,
  orderNumber: number,
  req: { userId?: string },
) {
  // A store-dispatch kitchen holds no stock: the store consumed it when it dispatched.
  const kitchen = await tx.location.findUnique({ where: { id: locationId }, select: { serveMode: true, requireStoreDispatch: true, allowOutOfStockOrders: true } });
  if (dispatchRequired(kitchen)) return;
  // A Direct or Counter location allowed to sell out of stock goes below zero instead of refusing.
  const allowNegative = sellsWithoutStock(kitchen);
  for (const [productId, requirement] of await perSaleRequirements(tx, tid, requirements)) {
    try {
      await recordStockMovement(tx, {
        tenantId: tid, productId, locationId, type: "SALE", quantity: -requirement.quantity,
        note: `Used for POS order #${orderNumber}`, sourceType: "POS_ORDER", sourceRefId: String(orderNumber),
        performedBy: req.userId ?? null, label: requirement.name, allowNegative,
      });
    } catch (error) {
      if (error instanceof InsufficientStockError) throw new Error(`Not enough ${requirement.name} at this location — transfer more stock in`);
      throw error;
    }
  }
}

/**
 * At a store-dispatch location, lines added after an order was already SERVED
 * are not deducted when they're added (the kitchen shelf holds nothing until
 * the store dispatches). They stay flagged (`addedAfterSend`) until the kitchen
 * marks them prepared, and only then does their stock leave the kitchen. So a
 * flagged line on a served order at such a location has NOT been deducted yet.
 */
export const isUndeductedAddition = (
  order: { servedAt: Date | null; location: { serveMode: string; requireStoreDispatch: boolean } | null },
  item: { addedAfterSend: boolean },
) => Boolean(order.servedAt) && item.addedAfterSend && dispatchRequired(order.location);

type SettleOrder = {
  status: string;
  orderNumber: number;
  locationId: string | null;
  servedAt: Date | null;
  location: { serveMode: string; requireStoreDispatch: boolean } | null;
  items: (OrderItemForStock & { addedAfterSend: boolean; dispatchRequestId: string | null; dispatchRequest?: { status: string } | null })[];
};

/**
 * Called when the kitchen (or bar) marks the added lines of a SERVED order
 * prepared: requires the store to have dispatched them, then takes their
 * ingredients off the kitchen's shelf. A no-op everywhere else.
 */
export async function settleServedAdditions(tx: Prisma.TransactionClient, tid: string, order: SettleOrder, req: { userId?: string }) {
  if (order.status !== "SERVED" || !isUndeductedAdditionOrder(order)) return;
  const flagged = order.items.filter((item) => item.addedAfterSend);
  if (flagged.length === 0) return;
  const info = orderDispatchInfo({ location: order.location, items: order.items }, await untrackedProductIds(tx, tid, order.items));
  if (!info.clear) {
    throw new DispatchError(info.state === "WAITING" ? "Waiting for the store to dispatch the added items" : "Request the added items from the store first", 409, "DISPATCH_REQUIRED");
  }
  if (!order.locationId) return;
  await deductStockForOrder(tx, tid, computeStockRequirements(flagged), order.locationId, order.orderNumber, req);
}

const isUndeductedAdditionOrder = (order: SettleOrder) => Boolean(order.servedAt) && dispatchRequired(order.location);

/** Payment / completion must wait until added lines on a served order have been handed over:
 * by the kitchen at a store-dispatch location, or by the barman at a counter location
 * (otherwise the bill closes and the barman's "serve the added items" prompt is lost).
 * A completed order has closed already, so a line still flagged on it (a bill closed before
 * this rule existed) never stops its debt being cleared. */
export const hasPendingAdditions = (order: SettleOrder) =>
  order.status !== "COMPLETED"
  && (isUndeductedAdditionOrder(order) || order.location?.serveMode === "COUNTER")
  && order.items.some((item) => item.addedAfterSend);
