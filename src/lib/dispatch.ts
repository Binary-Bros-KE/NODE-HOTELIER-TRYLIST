import type { Prisma } from "@prisma/client";

import { prisma } from "./prisma.js";
import { nextSequenceNo } from "./sequence.js";
import { computeStockRequirements, type OrderItemForStock } from "./stockRequirements.js";
import { perSaleRequirements } from "./trackingMode.js";

/**
 * Store dispatch: at a KITCHEN-mode location with `requireStoreDispatch`, the
 * chef must request the recipe's ingredients from the store, and the
 * storekeeper's dispatch (a real stock transfer store -> kitchen location) must
 * land before a ticket can be started. Order lines point at the request that
 * covers them (PosOrderItem.dispatchRequestId). When a waiter adds another
 * round after store has already dispatched, the same request is reopened and
 * only lines created after the previous response are requested again.
 */

export class DispatchError extends Error {
  constructor(message: string, public status = 400, public code?: string) {
    super(message);
  }
}

export const dispatchRequired = (location: { serveMode: string; requireStoreDispatch: boolean } | null | undefined) =>
  Boolean(location && location.serveMode === "KITCHEN" && location.requireStoreDispatch);

/** "Allow out of stock" on (Location.allowOutOfStockOrders): a store-dispatch kitchen posts and
 * the store sends what it has; a Direct or Counter location sells anyway, its stock going below
 * zero until more is brought in. A kitchen without store dispatch always needs the stock. */
export const sellsWithoutStock = (location: { serveMode: string; requireStoreDispatch: boolean; allowOutOfStockOrders?: boolean } | null | undefined) =>
  Boolean(location?.allowOutOfStockOrders && (dispatchRequired(location) || location.serveMode === "DIRECT" || location.serveMode === "COUNTER"));

export type DispatchState = "NOT_REQUIRED" | "NOTHING_NEEDED" | "NEEDS_REQUEST" | "WAITING" | "DISPATCHED";

type DispatchOrder = {
  location: { serveMode: string; requireStoreDispatch: boolean } | null;
  items: (OrderItemForStock & { dispatchRequestId: string | null; dispatchRequest?: { status: string } | null })[];
  dispatchRequests?: { status: string; rejectReason: string | null; requestNo: string }[];
};

type Db = Pick<Prisma.TransactionClient, "product">;

/**
 * Products on these lines the store is never asked for. None any more: every
 * recipe ingredient is requested and deducted, whatever its tracking setting (see
 * perSaleRequirements). Kept as the one place that would decide it, so every
 * "needs the store" check agrees with what is actually requested.
 */
export async function untrackedProductIds(_db: Db, _tenantId: string, _items: OrderItemForStock[]): Promise<Set<string>> {
  return new Set();
}

const needsStock = (item: OrderItemForStock, untracked: Set<string>) =>
  [...computeStockRequirements([item]).keys()].some((productId) => !untracked.has(productId));

/** A line that takes per-sale stock from the store and hasn't been covered by any store request yet. */
export const lineNeedsDispatch = (item: OrderItemForStock & { dispatchRequestId: string | null }, untracked: Set<string>) =>
  !item.dispatchRequestId && needsStock(item, untracked);

/** Where this order's ingredients stand with the store. `clear` = the chef may start/finish it.
 * `untracked` comes from untrackedProductIds(order.items). */
export function orderDispatchInfo(order: DispatchOrder, untracked: Set<string>) {
  if (!dispatchRequired(order.location)) return { required: false, state: "NOT_REQUIRED" as DispatchState, clear: true, uncovered: 0, rejectReason: null as string | null };
  const needing = order.items.filter((item) => needsStock(item, untracked));
  if (needing.length === 0) return { required: true, state: "NOTHING_NEEDED" as DispatchState, clear: true, uncovered: 0, rejectReason: null };
  const uncovered = needing.filter((item) => !item.dispatchRequestId);
  const waiting = needing.some((item) => item.dispatchRequest?.status === "REQUESTED");
  const latest = order.dispatchRequests?.[0];
  if (uncovered.length > 0) {
    return { required: true, state: "NEEDS_REQUEST" as DispatchState, clear: false, uncovered: uncovered.length, waiting, rejectReason: latest?.status === "REJECTED" ? latest.rejectReason : null };
  }
  return { required: true, state: (waiting ? "WAITING" : "DISPATCHED") as DispatchState, clear: !waiting, uncovered: 0, rejectReason: null };
}

/** The Store that supplies a kitchen: the location's chosen one, else the first STORE location. */
export async function supplyingStoreId(tenantId: string, location: { id: string; dispatchFromLocationId: string | null }): Promise<string | null> {
  if (location.dispatchFromLocationId) {
    const chosen = await prisma.location.findFirst({ where: { id: location.dispatchFromLocationId, tenantId, isActive: true }, select: { id: true } });
    if (chosen) return chosen.id;
  }
  const store = await prisma.location.findFirst({ where: { tenantId, type: "STORE", isActive: true }, orderBy: { createdAt: "asc" }, select: { id: true } });
  return store?.id ?? null;
}

export async function employeeName(tx: Prisma.TransactionClient | typeof prisma, tenantId: string, employeeId: string | undefined | null): Promise<string | null> {
  if (!employeeId) return null;
  const e = await tx.employee.findFirst({ where: { id: employeeId, tenantId }, select: { firstName: true, lastName: true } });
  return e ? `${e.firstName} ${e.lastName}`.trim() : null;
}

type RequestableOrder = {
  id: string;
  tenantId: string;
  orderNumber: number;
  status: string;
  locationId: string | null;
  location: { id: string; serveMode: string; requireStoreDispatch: boolean; dispatchFromLocationId: string | null } | null;
  items: (OrderItemForStock & { id: string; dispatchRequestId: string | null; createdAt?: Date })[];
};

/** Opens a request for every not-yet-covered line that needs stock. */
export async function createDispatchRequest(order: RequestableOrder, actorId: string | undefined, note?: string) {
  const location = order.location;
  if (!location || !dispatchRequired(location)) throw new DispatchError("This location doesn't use store dispatch", 409);
  if (!["OPEN", "PREPARING", "READY", "SERVED"].includes(order.status)) throw new DispatchError("This order can't request ingredients any more", 409);
  const untracked = await untrackedProductIds(prisma, order.tenantId, order.items);
  const lines = order.items.filter((item) => lineNeedsDispatch(item, untracked));
  if (lines.length === 0) throw new DispatchError("Everything on this order has already been requested", 409);
  const fromLocationId = await supplyingStoreId(order.tenantId, location);
  if (!fromLocationId) throw new DispatchError("No store is set up to supply this kitchen. Choose one in Locations.", 409);
  if (fromLocationId === location.id) throw new DispatchError("The supplying store can't be the kitchen itself", 409);

  const found = await prisma.stockDispatchRequest.findFirst({
    where: { tenantId: order.tenantId, orderId: order.id },
    orderBy: { requestedAt: "desc" },
    select: { id: true, status: true, respondedAt: true },
  });
  // Re-asking after a cancelled/rejected request reuses that record, but its
  // respondedAt must go: refreshOpenRequest treats it as the cutoff for "new
  // round" lines, and the re-claimed lines are older than it - so the request
  // was withdrawn again the moment the store list loaded (order #145). If the
  // same record also carried an earlier, dispatched round (lines still linked),
  // there is no cutoff that splits the two, so open a fresh request instead.
  const closedWithoutStock = found && (found.status === "CANCELLED" || found.status === "REJECTED");
  const freshNeeded = closedWithoutStock && (await prisma.posOrderItem.count({ where: { dispatchRequestId: found.id } })) > 0;
  const latest = freshNeeded ? null : found;
  const cutoff = latest?.respondedAt ?? null;
  const alreadyPending = latest?.status === "REQUESTED"
    ? order.items.filter((item) => item.dispatchRequestId === latest.id && (!cutoff || !item.createdAt || item.createdAt > cutoff) && needsStock(item, untracked))
    : [];
  const requestLines = [...alreadyPending, ...lines];

  const requirements = await perSaleRequirements(prisma, order.tenantId, computeStockRequirements(requestLines));
  if (requirements.size === 0) throw new DispatchError("These lines are issued or counted at the kitchen, not requested from the store", 409);
  const requesterName = await employeeName(prisma, order.tenantId, actorId);
  const requestNo = latest ? null : await nextSequenceNo(order.tenantId, "dispatch", "DSP", 6);

  return prisma.$transaction(async (tx) => {
    const request = latest
      ? await tx.stockDispatchRequest.update({
          where: { id: latest.id },
          data: {
            status: "REQUESTED",
            requestedAt: new Date(),
            requestedBy: actorId ?? null,
            requestedByName: requesterName,
            rejectReason: null,
            note: note ?? null,
            ...(closedWithoutStock ? { respondedAt: null, respondedBy: null, respondedByName: null } : {}),
            items: {
              deleteMany: {},
              create: [...requirements].map(([productId, r]) => ({ productId, productName: r.name, requestedQty: r.quantity })),
            },
          },
          include: { items: true },
        })
      : await tx.stockDispatchRequest.create({
          data: {
            tenantId: order.tenantId, requestNo: requestNo!, orderId: order.id, orderNumber: order.orderNumber,
            fromLocationId, toLocationId: location.id, note: note ?? null,
            requestedBy: actorId ?? null, requestedByName: requesterName,
            items: { create: [...requirements].map(([productId, r]) => ({ productId, productName: r.name, requestedQty: r.quantity })) },
          },
          include: { items: true },
        });
    // Claim the lines conditionally: a second tap (or another chef) finds them taken and aborts.
    const claimed = await tx.posOrderItem.updateMany({ where: { orderId: order.id, id: { in: lines.map((l) => l.id) }, dispatchRequestId: null }, data: { dispatchRequestId: request.id } });
    if (claimed.count !== lines.length) throw new DispatchError("Ingredients for this order were just requested by someone else", 409);
    return request;
  });
}
