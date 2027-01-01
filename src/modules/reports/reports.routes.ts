import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma.js";
import { requireModule } from "../../middleware/tenantContext.js";
import { computeOrderFinancials } from "../../lib/orderTotals.js";
import { stockValue } from "../../lib/stockValuation.js";
import { orderInclude as posOrderInclude, taxSettingsFor, withFinancials } from "../pos/pos.routes.js";
import { folioTotals } from "../reception/reception.routes.js";
import { businessDateOnly, businessDayKey, businessDayWindowForDateOnly, addDays as addBusinessDays } from "../../lib/businessDay.js";

export const reportsRouter = Router();
reportsRouter.use(requireModule("REPORTS"));

const tenantId = (req: { tenantId?: string }) => {
  if (!req.tenantId) throw new Error("Tenant context is required");
  return req.tenantId;
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// Local calendar date, not UTC — "from"/"to" are parsed as local midnight
// below, so the default must agree with that or the window silently shifts.
function localIsoToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dayBounds(from?: string, to?: string) {
  const today = localIsoToday();
  const start = new Date(`${from ?? today}T00:00:00.000`);
  const end = new Date(`${to ?? from ?? today}T23:59:59.999`);
  return { start, end };
}

// The old till-reconciliation /sales endpoint (payments-by-method/cashier,
// served-but-unpaid orders) has been fully superseded by the Sales Report v2
// engine below — see its own header comment.

// ============================================================================
// Sales Report — a full financial report, not just till reconciliation.
// ============================================================================

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
// Expenses accrued on goods receipt have no payment method until the supplier is paid.
const ACCRUED_LABEL = "Accrued (not yet paid)";

/** Cash that was really a customer settling CREDIT given earlier, not a new
 * sale: a POS payment recorded after the order had already been completed on
 * credit (its CREDIT entry pre-dates the payment). Revenue counts that sale
 * once, when the credit was given — counting the repayment's cash again on
 * a later day would double it. Returns the ids of those transactions. */
async function creditRepaymentTxnIds(tid: string, txns: { id: string; source: string; sourceRefId: string | null }[]): Promise<Set<string>> {
  const repayments = new Set<string>();
  const firstCreditBy = (rows: { key: string | null; createdAt: Date }[]) => {
    const first = new Map<string, number>();
    for (const c of rows) if (c.key) first.set(c.key, Math.min(first.get(c.key) ?? Infinity, c.createdAt.getTime()));
    return first;
  };

  // POS: a payment on an order that had already been completed on credit.
  const pos = txns.filter((t) => t.source === "POS_SALE" && t.sourceRefId);
  if (pos.length > 0) {
    const payments = await prisma.payment.findMany({ where: { tenantId: tid, id: { in: pos.map((t) => t.sourceRefId!) } }, select: { id: true, orderId: true, createdAt: true } });
    const orderIds = [...new Set(payments.map((p) => p.orderId))];
    const credits = orderIds.length ? await prisma.customerCreditEntry.findMany({ where: { tenantId: tid, type: "CREDIT", orderId: { in: orderIds } }, select: { orderId: true, createdAt: true } }) : [];
    const firstCredit = firstCreditBy(credits.map((c) => ({ key: c.orderId, createdAt: c.createdAt })));
    const paymentById = new Map(payments.map((p) => [p.id, p]));
    for (const t of pos) {
      const payment = paymentById.get(t.sourceRefId!);
      const credited = payment ? firstCredit.get(payment.orderId) : undefined;
      if (payment && credited !== undefined && credited < payment.createdAt.getTime()) repayments.add(t.id);
    }
  }

  // Room stays: a settlement received after the stay was checked out on credit.
  const stays = txns.filter((t) => t.source === "FOLIO_SETTLEMENT" && t.sourceRefId);
  if (stays.length > 0) {
    const payments = await prisma.folioPayment.findMany({ where: { tenantId: tid, id: { in: stays.map((t) => t.sourceRefId!) } }, select: { id: true, folioId: true, createdAt: true } });
    const folioIds = [...new Set(payments.map((p) => p.folioId))];
    const credits = folioIds.length ? await prisma.customerCreditEntry.findMany({ where: { tenantId: tid, type: "CREDIT", folioId: { in: folioIds } }, select: { folioId: true, createdAt: true } }) : [];
    const firstCredit = firstCreditBy(credits.map((c) => ({ key: c.folioId, createdAt: c.createdAt })));
    const paymentById = new Map(payments.map((p) => [p.id, p]));
    for (const t of stays) {
      const payment = paymentById.get(t.sourceRefId!);
      const credited = payment ? firstCredit.get(payment.folioId) : undefined;
      if (payment && credited !== undefined && credited < payment.createdAt.getTime()) repayments.add(t.id);
    }
  }
  return repayments;
}

async function businessDayStartHourFor(tid: string): Promise<number> {
  const profile = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: { businessDayStartHour: true } });
  return profile?.businessDayStartHour ?? 0;
}

/** day/week(Mon-Sun)/month(calendar)/custom(from-to) — every boundary is a
 * "business day" per businessDayWindowForDateOnly (Nairobi wall-clock,
 * rolling over at the tenant's configured startHour instead of plain
 * midnight), not the server process's own local time. A calendar date names
 * the business day that STARTS on it — e.g. with startHour=9, "date=Sep 18"
 * means the trading day running Sep 18 09:00 to Sep 19 09:00. */
function resolveSalesRange(period: "day" | "week" | "month" | "custom", dateStr: string | undefined, fromStr: string | undefined, toStr: string | undefined, startHour: number) {
  const anchorDateOnly = dateStr ? new Date(`${dateStr}T00:00:00.000Z`) : businessDateOnly(startHour, new Date());
  if (period === "custom") {
    const fromOnly = new Date(`${fromStr}T00:00:00.000Z`);
    const toOnly = new Date(`${toStr ?? fromStr}T00:00:00.000Z`);
    return { start: businessDayWindowForDateOnly(startHour, fromOnly).start, end: businessDayWindowForDateOnly(startHour, toOnly).end };
  }
  if (period === "week") {
    const diffToMonday = (anchorDateOnly.getUTCDay() + 6) % 7; // Sun=0..Sat=6 -> days back to Monday
    const monday = addBusinessDays(anchorDateOnly, -diffToMonday);
    const sunday = addBusinessDays(monday, 6);
    return { start: businessDayWindowForDateOnly(startHour, monday).start, end: businessDayWindowForDateOnly(startHour, sunday).end };
  }
  if (period === "month") {
    const first = new Date(Date.UTC(anchorDateOnly.getUTCFullYear(), anchorDateOnly.getUTCMonth(), 1));
    const last = new Date(Date.UTC(anchorDateOnly.getUTCFullYear(), anchorDateOnly.getUTCMonth() + 1, 0));
    return { start: businessDayWindowForDateOnly(startHour, first).start, end: businessDayWindowForDateOnly(startHour, last).end };
  }
  return businessDayWindowForDateOnly(startHour, anchorDateOnly);
}

type Moneyish = Prisma.Decimal | number | null;

type ReportTaxLine = {
  amount: Prisma.Decimal | number;
  quantity: Prisma.Decimal | number;
  taxRate: Moneyish;
  taxMode: "INCLUSIVE" | "EXCLUSIVE" | null;
  taxTreatment: "STANDARD" | "ZERO_RATED" | "EXEMPT" | null;
};

function folioLinesFinancials(lines: ReportTaxLine[], tax: Awaited<ReturnType<typeof taxSettingsFor>>) {
  return computeOrderFinancials({
    discount: 0,
    items: lines.map((line) => ({
      quantity: Number(line.quantity),
      unitPrice: line.amount,
      addons: [],
      taxRate: line.taxRate,
      taxMode: line.taxMode,
      taxTreatment: line.taxTreatment,
    })),
  }, tax);
}

/** A voided store usage put its stock back, so its ISSUE movements no longer count as
 * consumption. Spelled as an OR (not a NOT) because sourceType/sourceRefId are mostly
 * NULL, and NOT over NULLs would silently drop ordinary movements. */
async function excludeVoidedStoreUsage(tid: string): Promise<Prisma.InventoryMovementWhereInput> {
  const ids = (await prisma.storeUsage.findMany({ where: { tenantId: tid, status: "VOIDED" }, select: { id: true } })).map((u) => u.id);
  if (ids.length === 0) return {};
  return { OR: [{ sourceType: null }, { sourceType: { not: "STORE_USAGE" } }, { sourceRefId: null }, { sourceRefId: { notIn: ids } }] };
}

function fullName(person: { firstName: string; lastName?: string | null }) {
  return `${person.firstName} ${person.lastName ?? ""}`.trim();
}

function customerLabel(customer: { firstName: string; lastName?: string | null; businessName?: string | null }) {
  return customer.businessName || fullName(customer);
}

function paymentSum(payments: { amount: unknown }[]) {
  return round2(payments.reduce((sum, payment) => sum + Number(payment.amount), 0));
}

function linesByFolio<T extends { folioId: string }>(lines: T[]) {
  const grouped = new Map<string, T[]>();
  for (const line of lines) grouped.set(line.folioId, [...(grouped.get(line.folioId) ?? []), line]);
  return grouped;
}

function orderOutstanding(
  order: {
    discount: Prisma.Decimal | number;
    paymentStatus: string;
    payments: { amount: Prisma.Decimal | number }[];
    items: {
      quantity: number;
      unitPrice: Prisma.Decimal | number;
      taxRate: Moneyish;
      taxMode: "INCLUSIVE" | "EXCLUSIVE" | null;
      taxTreatment: "STANDARD" | "ZERO_RATED" | "EXEMPT" | null;
      addons: { quantity: number; unitPrice: Prisma.Decimal | number }[];
    }[];
  },
  tax: Awaited<ReturnType<typeof taxSettingsFor>>,
) {
  const financials = computeOrderFinancials(order, tax);
  const paidRaw = order.payments.reduce((sum, payment) => sum + Number(payment.amount), 0);
  const paid = order.paymentStatus === "PAID" ? Math.max(paidRaw, financials.total) : paidRaw;
  return {
    total: round2(financials.total),
    paid: round2(paid),
    balance: Math.max(0, round2(financials.total - paid)),
  };
}

function folioOutstanding(
  folio: {
    lineItems: ReportTaxLine[];
    payments: { amount: Prisma.Decimal | number }[];
  },
  tax: Awaited<ReturnType<typeof taxSettingsFor>>,
) {
  const financials = folioLinesFinancials(folio.lineItems, tax);
  const paid = paymentSum(folio.payments);
  return {
    total: round2(financials.total),
    paid,
    balance: Math.max(0, round2(financials.total - paid)),
  };
}

const creditDebtorsQuerySchema = z.object({
  locationId: z.string().trim().optional(),
  search: z.string().trim().optional(),
});

/** Cost of one sold line (quantity already applied), checked in priority
 * order: a direct retail-product sale, then a variant's own bar/stock link,
 * then the menu item's recipe, then the menu item's own direct product link.
 * Null means "can't be costed" (a Service line, or a MenuItem with none of
 * the above) — never silently treated as zero, so it can be surfaced as a
 * caveat instead of quietly inflating Net Revenue. */
type CostProduct = { id: string; unitCost: Moneyish; packSize: Moneyish };
type VariantCost = {
  stockQtyPerUnit: Moneyish;
  stockProduct: { unitCost: Moneyish; packSize: Moneyish } | null;
  // A variant made from its own recipe (with overrides) instead of one product.
  recipe?: { ingredients: { quantity: Moneyish; product: CostProduct }[] } | null;
  ingredientOverrides?: { quantity: Moneyish; isRemoved: boolean; product: CostProduct }[];
};
type CostableItem = {
  quantity: number;
  product: { unitCost: Moneyish; packSize: Moneyish } | null;
  variant: VariantCost | null;
  // Service lines: the cost per unit frozen at sale (null = not costed, treated as 0 as before),
  // plus whatever stock the service (or its option) consumes, costed like a menu item's.
  unitCost?: Moneyish;
  serviceVariant?: VariantCost | null;
  service: {
    id: string;
    stockQtyPerUnit?: Moneyish;
    product?: { unitCost: Moneyish; packSize: Moneyish } | null;
    recipe?: { ingredients: { quantity: Moneyish; product: { unitCost: Moneyish; packSize: Moneyish } }[] } | null;
  } | null;
  menuItem: {
    stockQtyPerUnit: Moneyish;
    product: { unitCost: Moneyish; packSize: Moneyish } | null;
    recipe: { ingredients: { quantity: Moneyish; product: { unitCost: Moneyish; packSize: Moneyish } }[] } | null;
  } | null;
};

function resolveItemCost(item: CostableItem): number | null {
  if (item.product) return item.product.unitCost != null ? Number(item.product.unitCost) * item.quantity : null;
  if (item.variant?.stockProduct) {
    const perUnit = Number(item.variant.stockQtyPerUnit ?? 1);
    return stockValue(perUnit * item.quantity, item.variant.stockProduct.unitCost, item.variant.stockProduct.packSize);
  }
  if (item.variant?.recipe) {
    const merged = new Map<string, { quantity: Moneyish; product: CostProduct }>();
    for (const ing of item.variant.recipe.ingredients) merged.set(ing.product.id, ing);
    for (const o of item.variant.ingredientOverrides ?? []) {
      if (o.isRemoved) merged.delete(o.product.id);
      else merged.set(o.product.id, { quantity: o.quantity, product: o.product });
    }
    const lines = [...merged.values()];
    if (lines.some((ing) => ing.product.unitCost == null)) return null;
    return lines.reduce((sum, ing) => sum + (stockValue(ing.quantity, ing.product.unitCost, ing.product.packSize) ?? 0), 0) * item.quantity;
  }
  if (item.menuItem?.recipe?.ingredients.length) {
    if (item.menuItem.recipe.ingredients.some((ing) => ing.product.unitCost == null)) return null;
    const perUnit = item.menuItem.recipe.ingredients.reduce((s, ing) => s + (stockValue(ing.quantity, ing.product.unitCost, ing.product.packSize) ?? 0), 0);
    return perUnit * item.quantity;
  }
  if (item.menuItem?.product) {
    const perUnit = Number(item.menuItem.stockQtyPerUnit ?? 1);
    return stockValue(perUnit * item.quantity, item.menuItem.product.unitCost, item.menuItem.product.packSize);
  }
  if (item.service) {
    const explicit = item.unitCost != null ? Number(item.unitCost) * item.quantity : 0;
    // Consumed stock is costed by the menu-item rules (the option's own product/recipe, else the service's).
    const consumed = resolveItemCost({
      ...item,
      product: null,
      service: null,
      unitCost: undefined,
      variant: item.serviceVariant ?? null,
      menuItem: { stockQtyPerUnit: item.service.stockQtyPerUnit ?? null, product: item.service.product ?? null, recipe: item.service.recipe ?? null },
    });
    return explicit + (consumed ?? 0);
  }
  return null;
}

const salesQuerySchema = z.object({
  period: z.enum(["day", "week", "month", "custom"]).default("day"),
  date: isoDate.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  locationId: z.string().trim().optional(),
}).refine((v) => v.period !== "custom" || !!v.from, { message: "A custom range needs a from date", path: ["from"] });

const orderItemInclude = {
  addons: { select: { quantity: true, unitPrice: true } },
  product: { select: { id: true, name: true, unit: true, unitCost: true, packSize: true } },
  service: {
    select: {
      id: true, name: true, stockQtyPerUnit: true,
      product: { select: { unitCost: true, packSize: true } },
      recipe: { select: { ingredients: { select: { quantity: true, product: { select: { unitCost: true, packSize: true } } } } } },
    },
  },
  serviceVariant: {
    select: {
      id: true, name: true, stockQtyPerUnit: true,
      stockProduct: { select: { unitCost: true, packSize: true } },
      recipe: { select: { ingredients: { select: { quantity: true, product: { select: { id: true, unitCost: true, packSize: true } } } } } },
      ingredientOverrides: { select: { quantity: true, isRemoved: true, product: { select: { id: true, unitCost: true, packSize: true } } } },
    },
  },
  variant: {
    select: {
      id: true, name: true, stockQtyPerUnit: true,
      stockProduct: { select: { unitCost: true, packSize: true } },
      recipe: { select: { ingredients: { select: { quantity: true, product: { select: { id: true, unitCost: true, packSize: true } } } } } },
      ingredientOverrides: { select: { quantity: true, isRemoved: true, product: { select: { id: true, unitCost: true, packSize: true } } } },
    },
  },
  menuItem: {
    select: {
      id: true,
      name: true,
      stockQtyPerUnit: true,
      product: { select: { unitCost: true, packSize: true } },
      recipe: { select: { ingredients: { select: { quantity: true, product: { select: { id: true, unitCost: true, packSize: true } } } } } },
    },
  },
} as const;

reportsRouter.get("/credit-debtors", async (req, res, next) => {
  try {
    const parsed = creditDebtorsQuerySchema.safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ error: "Invalid report filters", details: parsed.error.flatten() }); return; }
    const tid = tenantId(req);
    const { locationId } = parsed.data;
    const search = parsed.data.search?.toLowerCase() ?? "";
    const tax = await taxSettingsFor(tid);
    // A sale billed to a room is owed through that room's folio (open, or checked out on credit),
    // which the rooms rows below already count — listing it here too would count it twice.
    const orderScope = { tenantId: tid, status: "COMPLETED" as const, paymentStatus: { not: "PAID" as const }, saleType: "SALE" as const, billedToRoomAt: null, ...(locationId ? { locationId } : {}) };
    const [
      creditOrders,
      openFolios,
      creditFolios,
      suppliers,
    ] = await Promise.all([
      prisma.posOrder.findMany({
        where: orderScope,
        include: {
          items: {
            select: {
              quantity: true,
              unitPrice: true,
              taxRate: true,
              taxMode: true,
              taxTreatment: true,
              addons: { select: { quantity: true, unitPrice: true } },
              service: { select: { name: true } },
              serviceVariant: { select: { name: true } },
              menuItem: { select: { name: true } },
              variant: { select: { name: true } },
              product: { select: { name: true } },
            },
          },
          payments: { select: { amount: true } },
          customer: { select: { id: true, firstName: true, lastName: true, phone: true, businessName: true } },
          location: { select: { id: true, name: true } },
          reservation: { select: { reservationNo: true, room: { select: { number: true } }, customer: { select: { firstName: true, lastName: true } } } },
        },
        orderBy: [{ creditExpectedAt: "asc" }, { completedAt: "desc" }],
      }),
      prisma.folio.findMany({
        where: { tenantId: tid, status: "OPEN", reservation: { status: "CHECKED_IN", ...(locationId ? { locationId } : {}) } },
        include: {
          lineItems: { select: { amount: true, quantity: true, taxRate: true, taxMode: true, taxTreatment: true } },
          payments: { select: { amount: true } },
          reservation: { select: { id: true, reservationNo: true, checkIn: true, checkOut: true, location: { select: { id: true, name: true } }, room: { select: { number: true } }, customer: { select: { id: true, firstName: true, lastName: true, phone: true, businessName: true } } } },
        },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.folio.findMany({
        where: { tenantId: tid, creditAmount: { gt: 0 }, reservation: { ...(locationId ? { locationId } : {}) } },
        include: {
          lineItems: { select: { amount: true, quantity: true, taxRate: true, taxMode: true, taxTreatment: true } },
          payments: { select: { amount: true } },
          reservation: { select: { id: true, reservationNo: true, checkIn: true, checkOut: true, location: { select: { id: true, name: true } }, room: { select: { number: true } }, customer: { select: { id: true, firstName: true, lastName: true, phone: true, businessName: true } } } },
        },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.supplier.findMany({ where: { tenantId: tid, balance: { gt: 0 } }, select: { id: true, name: true, phone: true, email: true, balance: true, paymentTerms: true, updatedAt: true }, orderBy: { balance: "desc" } }),
    ]);

    const orderRows = creditOrders.map((order) => {
      const money = orderOutstanding(order, tax);
      const customerName = order.customer ? customerLabel(order.customer) : order.reservation?.customer ? fullName(order.reservation.customer) : "Walk-in";
      const itemNames = order.items.map((item) => item.service?.name ?? item.menuItem?.name ?? item.product?.name ?? "Item");
      return {
        id: order.id,
        kind: order.channel === "SERVICES" ? "SERVICE_CREDIT" : "POS_CREDIT",
        orderNumber: order.orderNumber,
        customerId: order.customer?.id ?? null,
        customerName,
        phone: order.customer?.phone ?? null,
        locationId: order.location?.id ?? null,
        locationName: order.location?.name ?? null,
        reference: `Order #${order.orderNumber}`,
        description: itemNames.slice(0, 3).join(", ") + (itemNames.length > 3 ? ` +${itemNames.length - 3}` : ""),
        completedAt: order.completedAt?.toISOString() ?? order.updatedAt.toISOString(),
        expectedAt: order.creditExpectedAt?.toISOString() ?? null,
        reason: order.creditReason,
        total: money.total,
        paid: money.paid,
        balance: money.balance,
      };
    }).filter((row) => row.balance > 0.01);

    const openRoomRows = openFolios.map((folio) => {
      const money = folioOutstanding(folio, tax);
      return {
        id: folio.reservation.id,
        folioNo: folio.folioNo,
        reservationNo: folio.reservation.reservationNo,
        customerId: folio.reservation.customer.id,
        guestName: customerLabel(folio.reservation.customer),
        phone: folio.reservation.customer.phone,
        locationId: folio.reservation.location?.id ?? null,
        locationName: folio.reservation.location?.name ?? null,
        roomNumber: folio.reservation.room.number,
        status: "CHECKED_IN",
        checkIn: folio.reservation.checkIn.toISOString(),
        checkOut: folio.reservation.checkOut.toISOString(),
        expectedAt: null,
        reason: null,
        total: money.total,
        paid: money.paid,
        balance: money.balance,
      };
    }).filter((row) => row.balance > 0.01);

    const folioIds = creditFolios.map((folio) => folio.id);
    const creditEntries = folioIds.length
      ? await prisma.customerCreditEntry.groupBy({ by: ["folioId"], where: { tenantId: tid, folioId: { in: folioIds }, type: { in: ["CREDIT", "REPAYMENT"] } }, _sum: { amount: true } })
      : [];
    const creditByFolio = new Map(creditEntries.map((entry) => [entry.folioId, Number(entry._sum.amount ?? 0)]));
    const checkedOutRoomRows = creditFolios.map((folio) => {
      const outstanding = Math.max(0, round2(creditByFolio.get(folio.id) ?? Number(folio.creditAmount)));
      const money = folioOutstanding(folio, tax);
      return {
        id: folio.reservation.id,
        folioNo: folio.folioNo,
        reservationNo: folio.reservation.reservationNo,
        customerId: folio.reservation.customer.id,
        guestName: customerLabel(folio.reservation.customer),
        phone: folio.reservation.customer.phone,
        locationId: folio.reservation.location?.id ?? null,
        locationName: folio.reservation.location?.name ?? null,
        roomNumber: folio.reservation.room.number,
        status: "CHECKED_OUT_CREDIT",
        checkIn: folio.reservation.checkIn.toISOString(),
        checkOut: folio.reservation.checkOut.toISOString(),
        expectedAt: folio.creditExpectedAt?.toISOString() ?? null,
        reason: folio.creditReason,
        total: money.total,
        paid: money.paid,
        balance: outstanding,
      };
    }).filter((row) => row.balance > 0.01);

    const creditorRows = suppliers.map((supplier) => ({
      id: supplier.id,
      supplierName: supplier.name,
      phone: supplier.phone,
      email: supplier.email,
      paymentTerms: supplier.paymentTerms,
      balance: round2(Number(supplier.balance)),
      updatedAt: supplier.updatedAt.toISOString(),
    }));

    const matches = (values: (string | number | null | undefined)[]) => !search || values.some((value) => String(value ?? "").toLowerCase().includes(search));
    const posCredit = orderRows.filter((row) => row.kind === "POS_CREDIT" && matches([row.reference, row.customerName, row.phone, row.locationName, row.description]));
    const serviceCredit = orderRows.filter((row) => row.kind === "SERVICE_CREDIT" && matches([row.reference, row.customerName, row.phone, row.locationName, row.description]));
    const rooms = [...openRoomRows, ...checkedOutRoomRows].filter((row) => matches([row.folioNo, row.reservationNo, row.guestName, row.phone, row.roomNumber, row.locationName]));
    const creditors = creditorRows.filter((row) => matches([row.supplierName, row.phone, row.email, row.paymentTerms]));
    const sum = <T extends { balance: number }>(rows: T[]) => round2(rows.reduce((total, row) => total + row.balance, 0));

    res.json({
      generatedAt: new Date().toISOString(),
      filters: { locationId: locationId ?? null, search },
      cards: {
        debtorsTotal: round2(sum(posCredit) + sum(serviceCredit) + sum(rooms)),
        posCredit: sum(posCredit),
        serviceCredit: sum(serviceCredit),
        rooms: sum(rooms),
        creditors: sum(creditors),
        netExposure: round2(sum(posCredit) + sum(serviceCredit) + sum(rooms) - sum(creditors)),
      },
      posCredit,
      serviceCredit,
      rooms,
      creditors,
    });
  } catch (error) {
    next(error);
  }
});

reportsRouter.get("/sales", async (req, res, next) => {
  try {
    const query = salesQuerySchema.safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid report filters", details: query.error.flatten() }); return; }
    const { period, date, from, to, locationId } = query.data;
    const tid = tenantId(req);
    const startHour = await businessDayStartHourFor(tid);
    const { start, end } = resolveSalesRange(period, date, from, to, startHour);
    const trendAnchor = businessDateOnly(startHour, end);
    const trendStart = businessDayWindowForDateOnly(startHour, addBusinessDays(trendAnchor, -5)).start;
    const trendEnd = businessDayWindowForDateOnly(startHour, addBusinessDays(trendAnchor, 5)).end;

    const [
      tax, completedOrders, cancelledOrders, transactionsIn, trendTransactions,
      membershipPayments, expenses, inventoryConsumption, goodsReceiptItems,
      cancelledPurchases, supplierPayments, debtorCustomers, openFolios,
      creditorSuppliers, employeesForBranch, creditEntries, trendCreditEntries,
      roomRevenueFolios, salaryPayments,
    ] = await Promise.all([
      taxSettingsFor(tid),
      prisma.posOrder.findMany({
        where: { tenantId: tid, status: "COMPLETED", completedAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) },
        include: { items: { include: orderItemInclude }, location: { select: { id: true, name: true } }, customer: { select: { id: true, firstName: true, lastName: true } }, payments: { select: { amount: true } } },
      }),
      prisma.posOrder.findMany({
        where: { tenantId: tid, status: "CANCELLED", updatedAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) },
        include: { items: { include: { addons: { select: { quantity: true, unitPrice: true } } } } },
      }),
      prisma.transaction.findMany({
        where: { tenantId: tid, direction: "IN", status: "COMPLETE", createdAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) },
        include: { paymentMethod: { select: { id: true, name: true } }, location: { select: { name: true } } },
      }),
      prisma.transaction.findMany({
        where: { tenantId: tid, direction: "IN", status: "COMPLETE", createdAt: { gte: trendStart, lte: trendEnd }, ...(locationId ? { locationId } : {}) },
        select: { id: true, source: true, sourceRefId: true, amount: true, createdAt: true },
      }),
      prisma.membershipPayment.findMany({ where: { tenantId: tid, status: "PAID", createdAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) }, select: { amount: true, locationId: true, location: { select: { name: true } } } }),
      prisma.expense.findMany({ where: { tenantId: tid, status: "ACTIVE", expenseDate: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) }, include: { category: { select: { name: true } } } }),
      prisma.inventoryMovement.findMany({
        where: {
          tenantId: tid,
          type: { in: ["ISSUE", "USAGE", "ROOM_CONSUMPTION", "DAMAGE_LOSS"] },
          ...(await excludeVoidedStoreUsage(tid)),
          occurredAt: { gte: start, lte: end },
          ...(locationId ? { locationId } : {}),
        },
        select: { value: true },
      }),
      prisma.goodsReceiptItem.findMany({
        where: { goodsReceipt: { tenantId: tid, receivedAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) } },
        select: { quantity: true, unitCost: true, product: { select: { packSize: true } }, goodsReceipt: { select: { purchase: { select: { supplierId: true, supplier: { select: { name: true } } } } } } },
      }),
      prisma.purchase.findMany({ where: { tenantId: tid, status: "CANCELLED", updatedAt: { gte: start, lte: end } }, select: { id: true, total: true } }),
      prisma.supplierPayment.findMany({ where: { tenantId: tid, paidAt: { gte: start, lte: end } }, select: { amount: true } }),
      prisma.customer.findMany({ where: { tenantId: tid, balance: { gt: 0 } }, select: { id: true, firstName: true, lastName: true, balance: true }, orderBy: { balance: "desc" } }),
      prisma.folio.findMany({
        where: { tenantId: tid, status: "OPEN" },
        select: { folioNo: true, lineItems: { select: { amount: true, quantity: true } }, payments: { select: { amount: true } }, reservation: { select: { reservationNo: true, customer: { select: { firstName: true, lastName: true } } } } },
      }),
      prisma.supplier.findMany({ where: { tenantId: tid, balance: { gt: 0 } }, select: { id: true, name: true, balance: true }, orderBy: { balance: "desc" } }),
      prisma.employee.findMany({ where: { tenantId: tid }, select: { id: true, firstName: true, lastName: true, defaultLocation: { select: { name: true } } } }),
      // Credit given = what an order was completed short by, recorded at the
      // moment it was completed — unlike re-deriving "total minus paid" now,
      // it doesn't shrink to zero when the customer later repays.
      prisma.customerCreditEntry.findMany({
        where: { tenantId: tid, type: "CREDIT", createdAt: { gte: start, lte: end }, OR: [{ order: { status: "COMPLETED", ...(locationId ? { locationId } : {}) } }, ...(locationId ? [] : [{ folioId: { not: null } }])] },
        select: { amount: true, orderId: true, folioId: true, createdBy: true, order: { select: { createdBy: true } } },
      }),
      prisma.customerCreditEntry.findMany({
        where: { tenantId: tid, type: "CREDIT", createdAt: { gte: trendStart, lte: trendEnd }, OR: [{ order: { status: "COMPLETED", ...(locationId ? { locationId } : {}) } }, ...(locationId ? [] : [{ folioId: { not: null } }])] },
        select: { amount: true, createdAt: true },
      }),
      prisma.folioLineItem.findMany({
        where: {
          tenantId: tid,
          source: "ROOM",
          createdAt: { gte: start, lte: end },
          folio: { reservation: { status: { notIn: ["CANCELLED", "NO_SHOW"] }, ...(locationId ? { locationId } : {}) } },
        },
        distinct: ["folioId"],
        select: {
          folioId: true,
          folio: { select: { reservation: { select: {
            locationId: true, location: { select: { name: true } },
            customerId: true, customer: { select: { firstName: true, lastName: true } },
            roomSaleType: true,
          } } } },
        },
      }),
      prisma.employeeSalary.findMany({ where: { tenantId: tid, status: "COMPLETE", paidAt: { gte: start, lte: end } }, select: { netPay: true } }),
    ]);
    const roomRevenueFolioIds = roomRevenueFolios.map((f) => f.folioId);
    // Which location/customer each room folio belongs to — a folio has one reservation, so this is 1:1.
    const roomFolioAttribution = new Map(roomRevenueFolios.map((f) => [f.folioId, {
      locationId: f.folio.reservation.locationId,
      locationName: f.folio.reservation.location?.name ?? null,
      customerId: f.folio.reservation.customerId,
      customerName: fullName(f.folio.reservation.customer),
      roomSaleType: f.folio.reservation.roomSaleType,
    }]));
    // Only charges posted in the period count, so a multi-night stay isn't
    // booked in full on a day that merely touched it.
    const roomRevenueLines = roomRevenueFolioIds.length ? await prisma.folioLineItem.findMany({
      where: { tenantId: tid, folioId: { in: roomRevenueFolioIds }, source: { in: ["ROOM", "DISCOUNT"] }, createdAt: { gte: start, lte: end } },
      select: { folioId: true, source: true, amount: true, quantity: true, taxRate: true, taxMode: true, taxTreatment: true, createdBy: true },
    }) : [];
    // Complimentary rooms are not sales: no revenue, no tax, no discount figures.
    const roomSoldLines = roomRevenueLines.filter((l) => roomFolioAttribution.get(l.folioId)?.roomSaleType !== "COMPLIMENTARY");

    // ---- Total Revenue: cash actually received (Transaction ledger is the
    // single source of truth here — it already avoids double-counting a
    // room-billed POS sale at both ring-up and checkout). Appointments and
    // memberships aren't tenant-location-tagged yet, so they're folded in
    // only for the all-locations view. ----
    const posSalesCash = round2(transactionsIn.filter((t) => t.source === "POS_SALE").reduce((s, t) => s + Number(t.amount), 0));
    const folioDepositsCash = round2(transactionsIn.filter((t) => t.source === "FOLIO_DEPOSIT").reduce((s, t) => s + Number(t.amount), 0));
    const folioSettlementsCash = round2(transactionsIn.filter((t) => t.source === "FOLIO_SETTLEMENT").reduce((s, t) => s + Number(t.amount), 0));
    const serviceCenterCash = round2(membershipPayments.reduce((s, m) => s + Number(m.amount), 0));
    // Revenue = money taken in for sales made, plus sales given on credit —
    // minus cash that merely repaid earlier credit (already counted then).
    const allTxns = [...new Map([...transactionsIn, ...trendTransactions].map((t) => [t.id, t])).values()];
    const repaymentTxnIds = await creditRepaymentTxnIds(tid, allTxns);
    const creditRepaymentsCash = round2(transactionsIn.filter((t) => repaymentTxnIds.has(t.id)).reduce((s, t) => s + Number(t.amount), 0));
    const creditSalesRevenue = round2(creditEntries.reduce((s, e) => s + Number(e.amount), 0));
    // Invoice payments: stay invoices are paid through the folio (FOLIO_* above), so only
    // payments on stand-alone invoices land here - nothing is counted twice.
    const invoicePaymentsCash = round2(transactionsIn.filter((t) => t.source === "COMMERCIAL_DOCUMENT_PAYMENT" && !repaymentTxnIds.has(t.id)).reduce((s, t) => s + Number(t.amount), 0));
    const totalRevenue = round2(posSalesCash - creditRepaymentsCash + creditSalesRevenue + folioDepositsCash + folioSettlementsCash + serviceCenterCash + invoicePaymentsCash);

    // ---- Completed orders: the sales-volume + Net Revenue/Profit basis.
    // Deliberately NOT the same base as Total Revenue above — a sale settled
    // on credit is "sold" (counts here) before it's "paid" (counts there).
    // Each figure is labeled for exactly what it is; see the Reports.tsx
    // "how we calculate this" panel. ----
    let completedSalesValue = 0;
    let cogsTotal = 0;
    let unresolvedCostLines = 0;
    let itemsSold = 0;
    let taxCollected = 0;
    let discountsGiven = 0;
    let menuOrdersCompleted = 0;
    const taxBuckets = new Map<string, { key: string; label: string; treatment: string; rate: number; mode: string; net: number; tax: number; gross: number }>();
    // Items on a complimentary order are their own rows at no revenue, with their menu value alongside.
    const topItemsMap = new Map<string, { kind: "MENU" | "PRODUCT" | "SERVICE" | "OTHER"; name: string; variant: string | null; qty: number; revenue: number; complimentaryValue?: number }>();
    const byLocationMap = new Map<string, { name: string; count: number; revenue: number; cogs: number; details?: string[] }>();
    const byCustomerMap = new Map<string, { name: string; count: number; revenue: number }>();
    let complimentaryValue = 0;
    let complimentaryCogs = 0;
    let complimentaryCount = 0;

    for (const order of completedOrders) {
      const fin = computeOrderFinancials(order, tax);
      completedSalesValue += fin.total;
      taxCollected += fin.taxAmount;
      discountsGiven += Number(order.discount);
      if (order.channel === "FOOD") menuOrdersCompleted += 1;

      for (const line of fin.taxLines) {
        const bucket = taxBuckets.get(line.key) ?? { ...line, net: 0, tax: 0, gross: 0 };
        bucket.net += line.net; bucket.tax += line.tax; bucket.gross += line.gross;
        taxBuckets.set(line.key, bucket);
      }

      let orderCogs = 0;
      for (const item of order.items) {
        itemsSold += item.quantity;
        const cost = resolveItemCost(item);
        if (cost == null) unresolvedCostLines += 1; else orderCogs += cost;
        // Each sold line is typed (menu item, retail product, service) and keeps its variant,
        // so the report can list what was sold exactly rather than one mixed list.
        const kind = item.menuItem ? "MENU" as const : item.product ? "PRODUCT" as const : item.service ? "SERVICE" as const : "OTHER" as const;
        const variantName = item.variant?.name ?? null;
        const comp = order.saleType === "COMPLIMENTARY";
        const key = `${kind}:${item.menuItem?.id ?? item.product?.id ?? item.service?.id ?? "unknown"}:${variantName ?? ""}${comp ? ":comp" : ""}`;
        const name = item.menuItem?.name ?? item.product?.name ?? item.service?.name ?? "Unknown";
        const bucket = topItemsMap.get(key) ?? { kind, name: comp ? `${name} - complimentary` : name, variant: variantName, qty: 0, revenue: 0, ...(comp ? { complimentaryValue: 0 } : {}) };
        bucket.qty += item.quantity;
        if (comp) bucket.complimentaryValue = (bucket.complimentaryValue ?? 0) + Number(item.unitPrice) * item.quantity;
        else bucket.revenue += Number(item.unitPrice) * item.quantity;
        topItemsMap.set(key, bucket);
      }
      cogsTotal += orderCogs;
      if (order.saleType === "COMPLIMENTARY") {
        complimentaryValue += fin.complimentaryValue;
        complimentaryCogs += orderCogs;
        complimentaryCount += 1;
      }
      const locKey = order.locationId ?? "unassigned";
      const locBucket = byLocationMap.get(locKey) ?? { name: order.location?.name ?? "No location", count: 0, revenue: 0, cogs: 0 };
      locBucket.count += 1;
      locBucket.revenue += fin.total;
      locBucket.cogs += orderCogs;
      byLocationMap.set(locKey, locBucket);

      const custKey = order.customerId ?? "walk-in";
      const custBucket = byCustomerMap.get(custKey) ?? { name: order.customer ? `${order.customer.firstName} ${order.customer.lastName ?? ""}`.trim() : "Walk-in", count: 0, revenue: 0 };
      custBucket.count += 1;
      custBucket.revenue += fin.total;
      byCustomerMap.set(custKey, custBucket);
    }
    completedSalesValue = round2(completedSalesValue);
    cogsTotal = round2(cogsTotal);
    taxCollected = round2(taxCollected);
    discountsGiven = round2(discountsGiven);
    complimentaryValue = round2(complimentaryValue);
    complimentaryCogs = round2(complimentaryCogs);
    // Credit given in the period (see creditEntries above).
    const creditGiven = creditSalesRevenue;
    const creditCount = new Set(creditEntries.map((e) => e.orderId ?? e.folioId)).size;
    const roomSalesValue = round2([...linesByFolio(roomSoldLines).values()].reduce((sum, lines) => sum + folioLinesFinancials(lines, tax).total, 0));
    const roomSalesCount = new Set(roomSoldLines.filter((l) => l.source === "ROOM").map((l) => l.folioId)).size;
    const roomGrossLines = roomSoldLines.filter((l) => l.source === "ROOM");
    const roomGross = round2([...linesByFolio(roomGrossLines).values()].reduce((sum, lines) => sum + folioLinesFinancials(lines, tax).total, 0));
    const roomDiscountsGiven = round2(Math.abs(roomSoldLines.filter((l) => l.source === "DISCOUNT").reduce((s, l) => s + Number(l.amount) * Number(l.quantity), 0)));
    for (const lines of linesByFolio(roomSoldLines).values()) {
      const fin = folioLinesFinancials(lines, tax);
      taxCollected += fin.taxAmount;
      for (const line of fin.taxLines) {
        const bucket = taxBuckets.get(line.key) ?? { ...line, net: 0, tax: 0, gross: 0 };
        bucket.net += line.net; bucket.tax += line.tax; bucket.gross += line.gross;
        taxBuckets.set(line.key, bucket);
      }
    }
    taxCollected = round2(taxCollected);

    for (const [folioId, lines] of linesByFolio(roomSoldLines)) {
      const fin = folioLinesFinancials(lines, tax);
      const attribution = roomFolioAttribution.get(folioId);
      const locKey = attribution?.locationId ?? "unassigned";
      const locBucket = byLocationMap.get(locKey) ?? { name: attribution?.locationName ?? "No location", count: 0, revenue: 0, cogs: 0 };
      locBucket.count += 1;
      locBucket.revenue += fin.total; // rooms carry no cost of goods
      byLocationMap.set(locKey, locBucket);

      const custKey = attribution?.customerId ?? "walk-in";
      const custBucket = byCustomerMap.get(custKey) ?? { name: attribution?.customerName || "Walk-in", count: 0, revenue: 0 };
      custBucket.count += 1;
      custBucket.revenue += fin.total;
      byCustomerMap.set(custKey, custBucket);
    }

    // ---- Breakfast billed to a room is the breakfast location's (the restaurant's) sale, not
    // the room's: its own lines, counted where its revenue belongs. A complimentary room's
    // included breakfast is written off with the room, so it isn't a sale either. ----
    const breakfastLines = (await prisma.folioLineItem.findMany({
      where: {
        tenantId: tid, source: "BREAKFAST", createdAt: { gte: start, lte: end },
        folio: { reservation: { status: { notIn: ["CANCELLED", "NO_SHOW"] } } },
        ...(locationId ? { OR: [{ revenueLocationId: locationId }, { revenueLocationId: null, folio: { reservation: { locationId } } }] } : {}),
      },
      select: {
        folioId: true, amount: true, quantity: true, taxRate: true, taxMode: true, taxTreatment: true, sourceRefId: true,
        revenueLocationId: true, revenueLocation: { select: { name: true } },
        folio: { select: { reservation: { select: { roomSaleType: true, locationId: true, location: { select: { name: true } }, customerId: true, customer: { select: { firstName: true, lastName: true } } } } } },
      },
    })).filter((l) => !(l.folio.reservation.roomSaleType === "COMPLIMENTARY" && l.sourceRefId?.startsWith("RATE_BREAKFAST:")));
    let breakfastSales = 0;
    for (const [, lines] of linesByFolio(breakfastLines)) {
      const fin = folioLinesFinancials(lines, tax);
      breakfastSales += fin.total;
      taxCollected += fin.taxAmount;
      for (const line of fin.taxLines) {
        const bucket = taxBuckets.get(line.key) ?? { ...line, net: 0, tax: 0, gross: 0 };
        bucket.net += line.net; bucket.tax += line.tax; bucket.gross += line.gross;
        taxBuckets.set(line.key, bucket);
      }
      const stay = lines[0].folio.reservation;
      const locKey = lines[0].revenueLocationId ?? stay.locationId ?? "unassigned";
      const locBucket = byLocationMap.get(locKey) ?? { name: lines[0].revenueLocation?.name ?? stay.location?.name ?? "No location", count: 0, revenue: 0, cogs: 0 };
      locBucket.count += 1;
      locBucket.revenue += fin.total;
      byLocationMap.set(locKey, locBucket);
      const custKey = stay.customerId ?? "walk-in";
      const custBucket = byCustomerMap.get(custKey) ?? { name: stay.customer ? fullName(stay.customer) : "Walk-in", count: 0, revenue: 0 };
      custBucket.revenue += fin.total;
      byCustomerMap.set(custKey, custBucket);
    }
    breakfastSales = round2(breakfastSales);
    if (breakfastLines.length) {
      // One row in what was sold; its quantity is room-nights (rate) plus guest-mornings (added).
      topItemsMap.set("OTHER:room-breakfast:", { kind: "OTHER", name: "Room breakfast", variant: null, qty: breakfastLines.reduce((sum, l) => sum + Number(l.quantity), 0), revenue: breakfastSales });
    }

    for (const m of membershipPayments) {
      const locKey = m.locationId ?? "unassigned";
      const locBucket = byLocationMap.get(locKey) ?? { name: m.location?.name ?? "No location", count: 0, revenue: 0, cogs: 0 };
      locBucket.count += 1;
      locBucket.revenue += Number(m.amount);
      byLocationMap.set(locKey, locBucket);
    }

    // ---- Invoices: sold on the day they're issued, like any other sale. Only stand-alone
    // invoices (typed in, or from a quotation) count. One raised from a stay, a POS order or
    // a service sale only bills what's already counted above, so it's skipped entirely, and
    // so is any line copied in from a stay, folio or POS order. ----
    const invoiceDocs = await prisma.commercialDocument.findMany({
      where: {
        tenantId: tid, type: "INVOICE", source: { in: ["MANUAL", "QUOTATION"] },
        status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE"] },
        OR: [{ issuedAt: { gte: start, lte: end } }, { issuedAt: null, createdAt: { gte: start, lte: end } }],
        ...(locationId ? { locationId } : {}),
      },
      select: {
        documentNo: true, title: true, locationId: true, location: { select: { name: true } }, createdBy: true,
        customerId: true, customer: { select: { firstName: true, lastName: true, businessName: true } }, prospectName: true,
        lines: { select: { source: true, quantity: true, unitPrice: true, discount: true, taxRate: true, taxMode: true, taxTreatment: true } },
      },
    });
    const linkedLineSources = new Set(["ROOM_STAY", "FOLIO", "POS_ORDER"]);
    let invoiceGross = 0;
    let invoiceDiscounts = 0;
    const invoiceSales: { createdBy: string | null; total: number }[] = [];
    for (const doc of invoiceDocs) {
      const lines = doc.lines.filter((l) => !linkedLineSources.has(l.source));
      if (!lines.length) continue;
      const fin = computeOrderFinancials({
        discount: 0,
        items: lines.map((l) => ({
          quantity: Number(l.quantity),
          unitPrice: Math.max(0, Number(l.quantity) * Number(l.unitPrice) - Number(l.discount)) / Number(l.quantity),
          addons: [], taxRate: l.taxRate, taxMode: l.taxMode, taxTreatment: l.taxTreatment,
        })),
      }, tax);
      const lineDiscounts = lines.reduce((s, l) => s + Number(l.discount), 0);
      invoiceGross += fin.total + lineDiscounts;
      invoiceDiscounts += lineDiscounts;
      taxCollected += fin.taxAmount;
      for (const line of fin.taxLines) {
        const bucket = taxBuckets.get(line.key) ?? { ...line, net: 0, tax: 0, gross: 0 };
        bucket.net += line.net; bucket.tax += line.tax; bucket.gross += line.gross;
        taxBuckets.set(line.key, bucket);
      }
      invoiceSales.push({ createdBy: doc.createdBy, total: fin.total });
      const locKey = doc.locationId ?? "unassigned";
      const locBucket = byLocationMap.get(locKey) ?? { name: doc.location?.name ?? "No location", count: 0, revenue: 0, cogs: 0 };
      locBucket.count += 1;
      locBucket.revenue += fin.total; // invoice lines carry no stock cost
      // Sales with no location say what they were, so they're never just added in silently.
      if (!doc.locationId) locBucket.details = [...(locBucket.details ?? []), `${doc.documentNo}${doc.title ? ` ${doc.title}` : ""} - KSh ${round2(fin.total).toLocaleString("en-KE")}`];
      byLocationMap.set(locKey, locBucket);
      const custKey = doc.customerId ?? `prospect:${doc.prospectName ?? doc.documentNo}`;
      const custBucket = byCustomerMap.get(custKey) ?? { name: doc.customer ? customerLabel(doc.customer) : doc.prospectName || "Walk-in", count: 0, revenue: 0 };
      custBucket.count += 1;
      custBucket.revenue += fin.total;
      byCustomerMap.set(custKey, custBucket);
    }
    invoiceGross = round2(invoiceGross);
    invoiceDiscounts = round2(invoiceDiscounts);
    taxCollected = round2(taxCollected);

    const soldItems = [...topItemsMap.values()]
      .sort((a, b) => b.revenue - a.revenue || (b.complimentaryValue ?? 0) - (a.complimentaryValue ?? 0))
      .map((i) => ({ ...i, revenue: round2(i.revenue), ...(i.complimentaryValue != null ? { complimentaryValue: round2(i.complimentaryValue) } : {}) }));
    const soldByKind = (["MENU", "PRODUCT", "SERVICE"] as const).map((kind) => {
      const rows = soldItems.filter((i) => i.kind === kind);
      return { kind, lines: rows.length, qty: rows.reduce((sum, i) => sum + i.qty, 0), revenue: round2(rows.reduce((sum, i) => sum + i.revenue, 0)) };
    });

    // ---- Memberships and service bookings in the period. A renewal is a paid
    // membership payment made after the membership's first payment. Extending a
    // membership by editing its end date isn't logged, so it can't be reported here. ----
    const registeredMemberships = await prisma.membership.findMany({
      where: { tenantId: tid, createdAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) },
      select: { planName: true, planPrice: true, startsAt: true, customer: { select: { firstName: true, lastName: true } }, location: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    });
    const periodMembershipPayments = await prisma.membershipPayment.findMany({
      where: { tenantId: tid, status: "PAID", createdAt: { gte: start, lte: end } },
      select: { membershipId: true, amount: true, createdAt: true, membership: { select: { planName: true, customer: { select: { firstName: true, lastName: true } } } } },
      orderBy: { createdAt: "asc" },
    });
    const firstPaymentDates = periodMembershipPayments.length
      ? await prisma.membershipPayment.groupBy({ by: ["membershipId"], where: { tenantId: tid, status: "PAID", membershipId: { in: [...new Set(periodMembershipPayments.map((p) => p.membershipId))] } }, _min: { createdAt: true } })
      : [];
    const firstPaidAt = new Map(firstPaymentDates.map((row) => [row.membershipId, row._min.createdAt?.getTime() ?? 0]));
    const renewals = periodMembershipPayments.filter((p) => p.createdAt.getTime() > (firstPaidAt.get(p.membershipId) ?? 0));
    const bookings = await prisma.appointment.findMany({
      where: { tenantId: tid, createdAt: { gte: start, lte: end } },
      select: { startsAt: true, status: true, service: { select: { name: true } }, customer: { select: { firstName: true, lastName: true } } },
      orderBy: { startsAt: "asc" },
    });
    const personName = (c: { firstName: string; lastName: string | null } | null | undefined) => (c ? `${c.firstName} ${c.lastName ?? ""}`.trim() : "Walk-in");
    const bookingsByService = new Map<string, number>();
    for (const b of bookings) bookingsByService.set(b.service.name, (bookingsByService.get(b.service.name) ?? 0) + 1);
    const membershipActivity = {
      registered: {
        count: registeredMemberships.length,
        value: round2(registeredMemberships.reduce((sum, m) => sum + Number(m.planPrice), 0)),
        rows: registeredMemberships.map((m) => ({ customer: personName(m.customer), plan: m.planName, location: m.location?.name ?? null, startsAt: m.startsAt, price: round2(Number(m.planPrice)) })),
      },
      renewed: {
        count: renewals.length,
        value: round2(renewals.reduce((sum, p) => sum + Number(p.amount), 0)),
        rows: renewals.map((p) => ({ customer: personName(p.membership.customer), plan: p.membership.planName, paidAt: p.createdAt, amount: round2(Number(p.amount)) })),
      },
      bookings: {
        count: bookings.length,
        byService: [...bookingsByService.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
        rows: bookings.map((b) => ({ customer: personName(b.customer), service: b.service.name, startsAt: b.startsAt, status: b.status })),
      },
    };
    const topItems = soldItems.slice(0, 10);
    const taxBreakdown = [...taxBuckets.values()].map((b) => ({ ...b, net: round2(b.net), tax: round2(b.tax), gross: round2(b.gross) })).sort((a, b) => b.gross - a.gross);

    // ---- Expenses. Salaries are a real operating cost same as anything in
    // the Expense tab, so they belong in Net Profit too — tracked separately
    // from expensesOnly/expensesByCategory (which stay Expense-tab-only,
    // the Comprehensive Expenses Report is where the full payroll breakdown
    // lives) but folded into the one totalExpenses that feeds netProfit. Not
    // location-split like expensesByLocationMap below: an employee's
    // defaultLocationId is informational, not a hard assignment, so per-
    // location net profit (salesByLocation) stays Expense-tab-only too. ----
    const expensesOnly = round2(expenses.reduce((s, e) => s + Number(e.amount), 0));
    const inventoryConsumptionExpenses = round2(inventoryConsumption.reduce((s, m) => s + Number(m.value ?? 0), 0));
    const salariesPaid = round2(salaryPayments.reduce((s, sp) => s + Number(sp.netPay), 0));
    const totalExpenses = round2(expensesOnly + salariesPaid + inventoryConsumptionExpenses);
    const expensesByCategoryMap = new Map<string, { name: string; count: number; total: number }>();
    const expensesByLocationMap = new Map<string, number>();
    for (const e of expenses) {
      const catBucket = expensesByCategoryMap.get(e.categoryId) ?? { name: e.category.name, count: 0, total: 0 };
      catBucket.count += 1; catBucket.total += Number(e.amount);
      expensesByCategoryMap.set(e.categoryId, catBucket);
      const locKey = e.locationId ?? "unassigned";
      expensesByLocationMap.set(locKey, (expensesByLocationMap.get(locKey) ?? 0) + Number(e.amount));
    }
    const expensesByCategory = [...expensesByCategoryMap.values()].map((b) => ({ ...b, total: round2(b.total) })).sort((a, b) => b.total - a.total);

    // ---- Purchases ----
    const purchasesBySupplierMap = new Map<string, { name: string; count: number; total: number }>();
    for (const gri of goodsReceiptItems) {
      const supplierId = gri.goodsReceipt.purchase.supplierId;
      const bucket = purchasesBySupplierMap.get(supplierId) ?? { name: gri.goodsReceipt.purchase.supplier.name, count: 0, total: 0 };
      bucket.count += 1;
      bucket.total += stockValue(gri.quantity, gri.unitCost, gri.product.packSize) ?? 0;
      purchasesBySupplierMap.set(supplierId, bucket);
    }
    const purchasesBySupplier = [...purchasesBySupplierMap.values()].map((b) => ({ ...b, total: round2(b.total) })).sort((a, b) => b.total - a.total);
    const cancelledPurchasesSummary = { count: cancelledPurchases.length, value: round2(cancelledPurchases.reduce((s, p) => s + Number(p.total), 0)) };
    const capitalInvested = round2(supplierPayments.reduce((s, p) => s + Number(p.amount), 0));

    // ---- Total Revenue: everything sold this period across POS, rooms and
    // memberships, gross (before discounts), complimentary excluded, paid or not.
    // Net Profit: what was actually sold after discounts, less the cost of goods
    // sold and every expense. ----
    const grossPosSales = round2(completedSalesValue + discountsGiven);
    const totalSoldValue = round2(grossPosSales + roomGross + breakfastSales + serviceCenterCash + invoiceGross);
    const discountsAll = round2(discountsGiven + roomDiscountsGiven + invoiceDiscounts);
    const soldNetValue = round2(totalSoldValue - discountsAll);
    const netProfit = round2(soldNetValue - cogsTotal - totalExpenses);

    // ---- Cards ----
    const transactionsCount = completedOrders.length;
    const averageSale = transactionsCount ? round2(completedSalesValue / transactionsCount) : 0;

    // ---- Sales by location (net profit + % needs that location's own
    // expenses, not the tenant-wide total) ----
    const salesByLocation = [...byLocationMap.entries()].map(([locId, b]) => {
      const locExpenses = round2(expensesByLocationMap.get(locId) ?? 0);
      const netProfitHere = round2(b.revenue - b.cogs - locExpenses);
      return {
        locationId: locId === "unassigned" ? null : locId,
        name: b.name,
        transactions: b.count,
        revenue: round2(b.revenue),
        avgSale: b.count ? round2(b.revenue / b.count) : 0,
        percentOfTotal: totalSoldValue ? round2((b.revenue / totalSoldValue) * 100) : 0,
        expenses: locExpenses,
        netProfit: netProfitHere,
        profitPercent: b.revenue ? round2((netProfitHere / b.revenue) * 100) : 0,
        noLocation: locId === "unassigned",
        details: b.details ?? [],
      };
    }).sort((a, b) => b.revenue - a.revenue);

    // ---- Sales by payment method / by employee (cash-basis, from the
    // Transaction ledger — same set that built Total Revenue above, minus
    // service-center bookings which have no method/employee here) ----
    const newSaleTransactions = transactionsIn.filter((t) => !repaymentTxnIds.has(t.id));
    const transactionsInTotal = round2(newSaleTransactions.reduce((s, t) => s + Number(t.amount), 0));
    const byMethodMap = new Map<string, { name: string; count: number; total: number }>();
    const methodLocations = new Map<string, Set<string>>();
    // Each method split by where the money was taken, with amounts - so money taken with no
    // location (an invoice paid by an admin, a room deposit) shows as its own line saying what
    // it was and who took it, instead of quietly swelling the method's total.
    const methodByLocation = new Map<string, Map<string, { name: string; noLocation: boolean; count: number; total: number; details: string[] }>>();
    const sourceLabel: Record<string, string> = { COMMERCIAL_DOCUMENT_PAYMENT: "Invoice payment", FOLIO_DEPOSIT: "Room deposit", FOLIO_SETTLEMENT: "Room bill", MEMBERSHIP_PAYMENT: "Membership", POS_SALE: "POS sale" };
    const whoTook = new Map(employeesForBranch.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));
    for (const t of newSaleTransactions) {
      const key = t.paymentMethodId ?? "unknown";
      const bucket = byMethodMap.get(key) ?? { name: t.paymentMethod?.name ?? "Unknown", count: 0, total: 0 };
      bucket.count += 1; bucket.total += Number(t.amount);
      byMethodMap.set(key, bucket);
      // A transaction with no location (e.g. a room deposit) is labelled, not hidden.
      methodLocations.set(key, new Set([...(methodLocations.get(key) ?? []), t.location?.name ?? "No location"]));
      const places = methodByLocation.get(key) ?? new Map();
      const placeKey = t.locationId ?? "none";
      const place = places.get(placeKey) ?? { name: t.location?.name ?? "No location", noLocation: !t.locationId, count: 0, total: 0, details: [] };
      place.count += 1; place.total += Number(t.amount);
      if (place.noLocation && place.details.length < 8) {
        const what = t.description || sourceLabel[t.source] || t.source;
        place.details.push(`${what} - KSh ${Number(t.amount).toLocaleString("en-KE")}${t.employeeId ? `, taken by ${whoTook.get(t.employeeId) ?? "a removed employee"}` : ""}`);
      }
      places.set(placeKey, place);
      methodByLocation.set(key, places);
    }
    // Credit and complimentary sales never produce a Transaction row (nothing
    // was collected), so without adding them explicitly here they'd be
    // invisible in this breakdown — someone reading it would see cash
    // totals that don't add up to what was actually sold. They're appended
    // as their own rows (only when non-zero, same as any other unused
    // method) and every row's percentOfTotal is against the combined
    // cash + credit + complimentary total, not just cash-in.
    // Unpaid = sold (net of discounts) but not collected this period: credit
    // sales, open folio balances and unpaid orders. Shown as its own row so the
    // breakdown adds up to what was sold.
    const unpaidValue = round2(Math.max(0, soldNetValue - transactionsInTotal));
    const soldBasisTotal = round2(transactionsInTotal + unpaidValue + complimentaryValue);
    type MethodPlace = { name: string; noLocation: boolean; count: number; total: number; details: string[] };
    const rawMethodRows: { name: string; count: number; total: number; locationName?: string | null; byLocation?: MethodPlace[] }[] = [...byMethodMap.entries()].map(([key, b]) => ({
      ...b,
      locationName: [...(methodLocations.get(key) ?? [])].join(", ") || null,
      byLocation: [...(methodByLocation.get(key)?.values() ?? [])].map((p) => ({ ...p, total: round2(p.total) })).sort((x, y) => Number(y.noLocation) - Number(x.noLocation) || y.total - x.total),
    }));
    if (unpaidValue > 0.01) rawMethodRows.push({ name: "Unpaid (credit & folio balances)", count: 0, total: unpaidValue, locationName: null });
    if (complimentaryValue > 0.01) rawMethodRows.push({ name: "Complimentary", count: complimentaryCount, total: complimentaryValue });
    const byPaymentMethod = rawMethodRows
      .map((b) => ({ ...b, total: round2(b.total), percentOfTotal: soldBasisTotal ? round2((b.total / soldBasisTotal) * 100) : 0 }))
      .sort((a, b) => b.total - a.total);

    const employeeName = new Map(employeesForBranch.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));
    const employeeBranch = new Map(employeesForBranch.map((e) => [e.id, e.defaultLocation?.name ?? "Works anywhere"]));
    const byEmployeeMap = new Map<string, { employeeId: string | null; name: string; branch: string; count: number; total: number }>();
    const addToEmployee = (employeeId: string | null | undefined, amount: number, count: number) => {
      const key = employeeId ?? "unattributed";
      const bucket = byEmployeeMap.get(key) ?? {
        employeeId: employeeId ?? null,
        name: employeeId ? employeeName.get(employeeId) ?? "Unknown" : "Unattributed",
        branch: employeeId ? employeeBranch.get(employeeId) ?? "—" : "—",
        count: 0, total: 0,
      };
      bucket.count += count; bucket.total += amount;
      byEmployeeMap.set(key, bucket);
    };
    // Sold basis, same as Sales by Location: each completed order and each room
    // charge goes to the employee who created it; memberships go to whoever
    // recorded the payment. Collecting an old room bill doesn't count as a sale.
    for (const order of completedOrders) addToEmployee(order.createdBy, computeOrderFinancials(order, tax).total, 1);
    const roomLinesByEmployee = new Map<string, typeof roomSoldLines>();
    for (const l of roomSoldLines.filter((line) => line.source === "ROOM")) {
      const key = l.createdBy ?? "unattributed";
      roomLinesByEmployee.set(key, [...(roomLinesByEmployee.get(key) ?? []), l]);
    }
    for (const [key, lines] of roomLinesByEmployee) {
      addToEmployee(key === "unattributed" ? null : key, folioLinesFinancials(lines, tax).total, new Set(lines.map((l) => l.folioId)).size);
    }
    for (const t of transactionsIn) if (t.source === "MEMBERSHIP_PAYMENT") addToEmployee(t.employeeId, Number(t.amount), 1);
    for (const s of invoiceSales) addToEmployee(s.createdBy, s.total, 1);
    // Room discounts each person gave this period: their room revenue above is at the full
    // price, so this is what explains it being more than they collected.
    const discountsBy = new Map<string, number>();
    for (const l of roomSoldLines.filter((line) => line.source === "DISCOUNT")) {
      const key = l.createdBy ?? "unattributed";
      discountsBy.set(key, (discountsBy.get(key) ?? 0) - Number(l.amount) * Number(l.quantity));
      if (!byEmployeeMap.has(key)) addToEmployee(l.createdBy, 0, 0);
    }
    // Collected: money each person actually took in this period, whatever it was for (sales,
    // invoices, room deposits) - so anyone holding money appears, waiter or not, shift or not.
    const collectedBy = new Map<string, number>();
    for (const t of newSaleTransactions) {
      const key = t.employeeId ?? "unattributed";
      collectedBy.set(key, (collectedBy.get(key) ?? 0) + Number(t.amount));
      if (!byEmployeeMap.has(key)) addToEmployee(t.employeeId, 0, 0);
    }
    const byEmployee = [...byEmployeeMap.entries()]
      .map(([key, b]) => ({ ...b, total: round2(b.total), discounts: round2(discountsBy.get(key) ?? 0), collected: round2(collectedBy.get(key) ?? 0), percentOfTotal: soldNetValue ? round2((b.total / soldNetValue) * 100) : 0 }))
      .sort((a, b) => b.total - a.total || b.collected - a.collected);

    // ---- Sales by customer — sold-basis like Sales by Location (a credit
    // sale counts here even before it's paid), top 10 by revenue plus a
    // combined tail so the percentages still foot to 100%. ----
    const byCustomerSorted = [...byCustomerMap.values()]
      .map((b) => ({ ...b, revenue: round2(b.revenue), percentOfTotal: totalSoldValue ? round2((b.revenue / totalSoldValue) * 100) : 0 }))
      .sort((a, b) => b.revenue - a.revenue);
    const byCustomer = byCustomerSorted.slice(0, 10);
    if (byCustomerSorted.length > 10) {
      const rest = byCustomerSorted.slice(10);
      byCustomer.push({
        name: `${rest.length} other customer${rest.length === 1 ? "" : "s"}`,
        count: rest.reduce((s, c) => s + c.count, 0),
        revenue: round2(rest.reduce((s, c) => s + c.revenue, 0)),
        percentOfTotal: round2(rest.reduce((s, c) => s + c.percentOfTotal, 0)),
      });
    }

    // ---- Voided sales / (unsupported) returns ----
    const voided = { count: cancelledOrders.length, value: round2(cancelledOrders.reduce((s, o) => s + computeOrderFinancials(o, tax).total, 0)) };
    const returns = { supported: false, count: 0, value: 0, note: "Partial refunds aren't tracked yet — only whole-order voids are." };

    // ---- Revenue trend: 11 days centered on the range's end date ----
    const trendMap = new Map<string, number>();
    for (let d = trendStart; d <= trendEnd; d = addBusinessDays(d, 1)) trendMap.set(businessDayKey(startHour, d), 0);
    for (const t of trendTransactions) {
      if (repaymentTxnIds.has(t.id)) continue;
      trendMap.set(businessDayKey(startHour, t.createdAt), (trendMap.get(businessDayKey(startHour, t.createdAt)) ?? 0) + Number(t.amount));
    }
    for (const e of trendCreditEntries) trendMap.set(businessDayKey(startHour, e.createdAt), (trendMap.get(businessDayKey(startHour, e.createdAt)) ?? 0) + Number(e.amount));
    const trend = [...trendMap.entries()].map(([trendDate, value]) => ({ date: trendDate, revenue: round2(value) }));

    // ---- Debtors: a live snapshot, not scoped to the selected period —
    // Customer.balance (credit sales) and open Folios (unsettled room bills)
    // are two separate, non-overlapping mechanisms. ----
    const customerDebtTotal = round2(debtorCustomers.reduce((s, c) => s + Number(c.balance), 0));
    const folioBalances = openFolios
      .map((f) => {
        const charges = f.lineItems.reduce((s, li) => s + Number(li.amount) * Number(li.quantity), 0);
        const paid = f.payments.reduce((s, p) => s + Number(p.amount), 0);
        return {
          folioNo: f.folioNo,
          reservationNo: f.reservation.reservationNo,
          guestName: `${f.reservation.customer.firstName} ${f.reservation.customer.lastName ?? ""}`.trim(),
          balance: round2(charges - paid),
        };
      })
      .filter((f) => f.balance > 0.01)
      .sort((a, b) => b.balance - a.balance);
    const folioDebtTotal = round2(folioBalances.reduce((s, f) => s + f.balance, 0));
    const debtors = {
      total: round2(customerDebtTotal + folioDebtTotal),
      customers: { total: customerDebtTotal, top: debtorCustomers.slice(0, 15).map((c) => ({ id: c.id, name: `${c.firstName} ${c.lastName ?? ""}`.trim(), balance: round2(Number(c.balance)) })) },
      unsettledFolios: { total: folioDebtTotal, top: folioBalances.slice(0, 15) },
    };

    // ---- Creditors: also a live snapshot ----
    const creditorTotal = round2(creditorSuppliers.reduce((s, sup) => s + Number(sup.balance), 0));
    const creditors = {
      total: creditorTotal,
      top: creditorSuppliers.slice(0, 15).map((s) => ({ id: s.id, name: s.name, balance: round2(Number(s.balance)) })),
    };

    // Sales are already counted when sold, so amounts still owed are in the profit
    // above and aren't added again. Unpaid supplier bills aren't expenses until stock is sold.
    const expectedProfit = netProfit;

    res.json({
      range: { period, start: start.toISOString(), end: end.toISOString() },
      cards: { totalRevenue: totalSoldValue, totalExpenses, netProfit, capitalInvested, transactions: transactionsCount, averageSale, itemsSold, menuOrdersCompleted },
      revenueBreakdown: {
        posSalesCash, folioDepositsCash, folioSettlementsCash, serviceCenterCash, totalRevenue,
        taxCollected, discountsGiven,
        complimentaryValue, complimentaryCogs,
        creditGiven, creditCount, creditRepaymentsCash,
        roomSalesValue, roomSalesCount, roomDiscountsGiven, breakfastSales,
        completedSalesValue, totalSoldValue, grossPosSales, roomGross, invoiceGross, invoiceCount: invoiceSales.length, invoicePaymentsCash, discountsAll, soldNetValue, unpaidValue, cashCollected: totalRevenue, cogs: cogsTotal, unresolvedCostLines,
        expensesOnly, salariesPaid, inventoryConsumptionExpenses,
      },
      topItems,
      soldItems,
      soldByKind,
      membershipActivity,
      expensesByCategory,
      purchasesBySupplier,
      trend,
      salesByLocation,
      byPaymentMethod,
      byEmployee,
      byCustomer,
      voided,
      returns,
      cancelledPurchases: cancelledPurchasesSummary,
      debtors,
      creditors,
      expectedProfit,
      taxBreakdown,
    });
  } catch (error) {
    next(error);
  }
});

/** Backs "click an employee's revenue figure to see what it's made of" on the
 * Sales Report — reconciles exactly against byEmployee above (same
 * attribution: cash collected via transaction.employeeId, plus credit given
 * via creditEntry.createdBy/order.createdBy, for the same [from, to]), unlike
 * a ShiftSession's own summary which is scoped to one shift's clock window
 * and attributes by order.createdBy instead. Two employees can legitimately
 * disagree about "whose sale" a payment was (a debt collected later by
 * someone else), and one employee can work more than one shift — or a shift
 * spanning the business-day rollover hour — inside a single reporting
 * window, so neither of those numbers is expected to match this one's
 * shift-summary total. This is the one that reconciles with the report. */
const employeeBreakdownQuerySchema = z.object({ from: z.coerce.date(), to: z.coerce.date() });
reportsRouter.get("/employees/:employeeId/breakdown", async (req, res, next) => {
  const query = employeeBreakdownQuerySchema.safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Choose a valid window", details: query.error.flatten() }); return; }
  const tid = tenantId(req);
  const { from, to } = query.data;
  try {
    const employee = await prisma.employee.findFirst({ where: { id: req.params.employeeId, tenantId: tid }, select: { id: true, firstName: true, lastName: true } });
    if (!employee) { res.status(404).json({ error: "Employee not found" }); return; }

    const tax = await taxSettingsFor(tid);
    const transactionsIn = await prisma.transaction.findMany({
      where: { tenantId: tid, employeeId: employee.id, direction: "IN", status: "COMPLETE", createdAt: { gte: from, lte: to } },
      include: { paymentMethod: { select: { name: true } } },
    });
    const repaymentTxnIds = await creditRepaymentTxnIds(tid, transactionsIn);
    const cashTransactions = transactionsIn.filter((t) => !repaymentTxnIds.has(t.id));

    // What was sold: completed orders this employee created, and room charges they posted,
    // on the same basis as Sales by Employee. Cash taken for earlier bills is listed separately.
    const orders = await prisma.posOrder.findMany({
      where: { tenantId: tid, createdBy: employee.id, status: "COMPLETED", completedAt: { gte: from, lte: to } },
      include: { items: { include: orderItemInclude }, payments: { select: { amount: true } } },
    });
    const roomLines = await prisma.folioLineItem.findMany({
      where: {
        tenantId: tid, createdBy: employee.id, source: "ROOM", createdAt: { gte: from, lte: to },
        folio: { reservation: { roomSaleType: { not: "COMPLIMENTARY" }, status: { notIn: ["CANCELLED", "NO_SHOW"] } } },
      },
      select: {
        id: true, label: true, amount: true, quantity: true, taxRate: true, taxMode: true, taxTreatment: true, createdAt: true,
        folio: { select: { reservation: { select: { room: { select: { number: true } }, customer: { select: { firstName: true, lastName: true } } } } } },
      },
    });

    const orderRows = orders.map((o) => {
      const fin = computeOrderFinancials(o, tax);
      return {
        id: o.id, orderNumber: o.orderNumber, status: o.status, paymentStatus: o.paymentStatus, saleType: o.saleType,
        complimentaryRecipientName: o.complimentaryRecipientName,
        createdAt: o.createdAt, total: fin.total,
        paid: o.payments.reduce((s, p) => s + Number(p.amount), 0),
      };
    });
    const roomRows = roomLines.map((line) => ({
      id: line.id, kind: "FOLIO" as const, label: line.label, source: "ROOM",
      roomNumber: line.folio.reservation.room.number,
      guestName: `${line.folio.reservation.customer.firstName} ${line.folio.reservation.customer.lastName ?? ""}`.trim(),
      createdAt: line.createdAt, total: round2(folioLinesFinancials([line], tax).total),
    }));
    const orderTotal = round2(orderRows.reduce((s, o) => s + o.total, 0));
    const roomTotal = round2(roomRows.reduce((s, r) => s + r.total, 0));
    const membershipTotal = round2(transactionsIn.filter((t) => t.source === "MEMBERSHIP_PAYMENT").reduce((s, t) => s + Number(t.amount), 0));
    const totalSales = round2(orderTotal + roomTotal + membershipTotal);
    const creditSales = round2(orderRows.reduce((s, o) => s + Math.max(0, o.total - o.paid), 0));

    const byPaymentMethod = new Map<string, { paymentMethodId: string | null; name: string; total: number; count: number }>();
    for (const t of cashTransactions) {
      const key = t.paymentMethodId ?? "unknown";
      const bucket = byPaymentMethod.get(key) ?? { paymentMethodId: t.paymentMethodId, name: t.paymentMethod?.name ?? "Unknown", total: 0, count: 0 };
      bucket.total += Number(t.amount);
      bucket.count += 1;
      byPaymentMethod.set(key, bucket);
    }
    const byPaymentMethodRows = [...byPaymentMethod.values()];
    if (creditSales > 0.01) byPaymentMethodRows.push({ paymentMethodId: null, name: "Credit", total: creditSales, count: orderRows.filter((o) => o.total - o.paid > 0.01).length });

    const totalPaid = round2(cashTransactions.reduce((s, t) => s + Number(t.amount), 0));

    res.json({
      employee,
      summary: {
        from: from.toISOString(),
        to: to.toISOString(),
        hours: 0,
        totalSales,
        totalPaid,
        complimentaryTotal: 0,
        complimentaryCount: 0,
        creditSales,
        pendingOrders: 0,
        byPaymentMethod: byPaymentMethodRows.map((b) => ({ ...b, total: round2(b.total) })),
        transactions: cashTransactions.map((t) => ({
          id: t.id, transactionNo: t.transactionNo, direction: t.direction, source: t.source,
          amount: Number(t.amount), paymentMethod: t.paymentMethod?.name ?? null,
          reference: t.reference, description: t.description, createdAt: t.createdAt,
        })),
        sales: [...orderRows, ...roomRows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
      },
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// Tax Report — VAT collected by treatment/rate, with the highest-taxed items
// under each bucket. Uses the same line-level tax snapshots as receipts.
// ============================================================================

// ============================================================================
// Rooms Report - room revenue, occupancy, live guests, and operational state.
// ============================================================================

function overlapDays(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) {
  const start = Math.max(aStart.getTime(), bStart.getTime());
  const end = Math.min(aEnd.getTime(), bEnd.getTime());
  return Math.max(0, (end - start) / (1000 * 60 * 60 * 24));
}

reportsRouter.get("/rooms", async (req, res, next) => {
  try {
    const query = salesQuerySchema.safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid report filters", details: query.error.flatten() }); return; }
    const { period, date, from, to, locationId } = query.data;
    const tid = tenantId(req);
    const startHour = await businessDayStartHourFor(tid);
    const { start, end } = resolveSalesRange(period, date, from, to, startHour);
    const now = new Date();
    const tax = await taxSettingsFor(tid);
    const locationWhere = locationId ? { locationId } : {};

    const [
      rooms,
      roomRevenueFolios,
      reservationsInRange,
      currentGuests,
      upcomingReservations,
      roomPayments,
    ] = await Promise.all([
      prisma.room.findMany({
        where: { tenantId: tid },
        include: { roomType: { select: { id: true, name: true } } },
        orderBy: { number: "asc" },
      }),
      prisma.folioLineItem.findMany({
        where: {
          tenantId: tid,
          source: "ROOM",
          createdAt: { gte: start, lte: end },
          folio: { reservation: { status: { notIn: ["CANCELLED", "NO_SHOW"] }, ...(locationId ? { locationId } : {}) } },
        },
        distinct: ["folioId"],
        select: { folioId: true },
      }),
      prisma.reservation.findMany({
        where: {
          tenantId: tid,
          status: { notIn: ["CANCELLED", "NO_SHOW"] },
          checkIn: { lte: end },
          checkOut: { gte: start },
          ...locationWhere,
        },
        select: {
          id: true,
          checkIn: true,
          checkOut: true,
          roomId: true,
          room: { select: { id: true, number: true, name: true, roomType: { select: { id: true, name: true } } } },
        },
      }),
      prisma.reservation.findMany({
        where: { tenantId: tid, status: "CHECKED_IN", ...locationWhere },
        include: {
          customer: { select: { firstName: true, lastName: true, phone: true } },
          room: { select: { id: true, number: true, name: true, roomType: { select: { id: true, name: true } } } },
          location: { select: { id: true, name: true } },
          folio: { include: { lineItems: true, payments: { include: { paymentMethod: { select: { name: true } } } } } },
          _count: { select: { additionalGuests: true } },
        },
        orderBy: [{ checkOut: "asc" }, { room: { number: "asc" } }],
      }),
      prisma.reservation.findMany({
        where: { tenantId: tid, status: { in: ["PENDING", "CONFIRMED"] }, checkIn: { gte: now, lte: end }, ...locationWhere },
        include: {
          customer: { select: { firstName: true, lastName: true, phone: true } },
          room: { select: { id: true, number: true, name: true, roomType: { select: { id: true, name: true } } } },
          location: { select: { id: true, name: true } },
        },
        orderBy: [{ checkIn: "asc" }, { room: { number: "asc" } }],
        take: 30,
      }),
      prisma.transaction.findMany({
        where: { tenantId: tid, direction: "IN", status: "COMPLETE", source: { in: ["FOLIO_DEPOSIT", "FOLIO_SETTLEMENT"] }, createdAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) },
        include: { paymentMethod: { select: { name: true } } },
      }),
    ]);
    const roomRevenueFolioIds = roomRevenueFolios.map((f) => f.folioId);
    const roomLines = roomRevenueFolioIds.length ? await prisma.folioLineItem.findMany({
      where: { tenantId: tid, folioId: { in: roomRevenueFolioIds }, source: { in: ["ROOM", "DISCOUNT"] } },
      include: {
        folio: {
          select: {
            reservation: {
              select: {
                id: true,
                reservationNo: true,
                room: { select: { id: true, number: true, name: true, roomType: { select: { id: true, name: true } } } },
                customer: { select: { firstName: true, lastName: true } },
                location: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    }) : [];

    const roomBuckets = new Map<string, { roomId: string; roomNumber: string; roomName: string | null; roomType: string; stays: Set<string>; nights: number; revenue: number; discounts: number; lastGuest: string | null }>();
    const typeBuckets = new Map<string, { roomTypeId: string; roomType: string; rooms: Set<string>; stays: Set<string>; nights: number; revenue: number }>();
    let roomRevenue = 0;
    let roomDiscounts = 0;

    for (const lines of linesByFolio(roomLines).values()) {
      const reservation = lines[0].folio.reservation;
      const room = reservation.room;
      const total = round2(folioLinesFinancials(lines, tax).total);
      const discountTotal = round2(Math.abs(lines.filter((line) => line.source === "DISCOUNT").reduce((s, line) => s + Number(line.amount) * Number(line.quantity), 0)));
      const roomNights = lines.filter((line) => line.source === "ROOM").reduce((s, line) => s + Number(line.quantity), 0);
      roomRevenue += total;
      roomDiscounts += discountTotal;

      const roomBucket = roomBuckets.get(room.id) ?? {
        roomId: room.id,
        roomNumber: room.number,
        roomName: room.name,
        roomType: room.roomType.name,
        stays: new Set<string>(),
        nights: 0,
        revenue: 0,
        discounts: 0,
        lastGuest: null,
      };
      roomBucket.revenue += total;
      roomBucket.stays.add(reservation.id);
      roomBucket.nights += roomNights;
      roomBucket.lastGuest = fullName(reservation.customer);
      roomBucket.discounts += discountTotal;
      roomBuckets.set(room.id, roomBucket);

      const typeBucket = typeBuckets.get(room.roomType.id) ?? { roomTypeId: room.roomType.id, roomType: room.roomType.name, rooms: new Set<string>(), stays: new Set<string>(), nights: 0, revenue: 0 };
      typeBucket.rooms.add(room.id);
      typeBucket.revenue += total;
      typeBucket.stays.add(reservation.id);
      typeBucket.nights += roomNights;
      typeBuckets.set(room.roomType.id, typeBucket);
    }

    const occupancyByRoom = new Map<string, { occupiedNights: number; stays: number; roomNumber: string; roomName: string | null; roomType: string }>();
    for (const room of rooms) occupancyByRoom.set(room.id, { occupiedNights: 0, stays: 0, roomNumber: room.number, roomName: room.name, roomType: room.roomType.name });
    for (const stay of reservationsInRange) {
      const bucket = occupancyByRoom.get(stay.roomId) ?? { occupiedNights: 0, stays: 0, roomNumber: stay.room.number, roomName: stay.room.name, roomType: stay.room.roomType.name };
      bucket.occupiedNights += overlapDays(stay.checkIn, stay.checkOut, start, end);
      bucket.stays += 1;
      occupancyByRoom.set(stay.roomId, bucket);
    }

    const rangeDays = Math.max(1, overlapDays(start, end, start, end));
    const occupiedRoomNights = round2([...occupancyByRoom.values()].reduce((s, r) => s + r.occupiedNights, 0));
    const occupancyRate = rooms.length ? round2((occupiedRoomNights / (rooms.length * rangeDays)) * 100) : 0;
    const vacantRooms = rooms.filter((r) => r.status === "VACANT").length;
    const occupiedRooms = rooms.filter((r) => r.status === "OCCUPIED").length;
    const outOfServiceRooms = rooms.filter((r) => r.status === "OUT_OF_SERVICE");
    const dirtyRooms = rooms.filter((r) => r.cleanliness === "DIRTY").length;

    const topRooms = [...roomBuckets.values()]
      .map((b) => ({ roomId: b.roomId, roomNumber: b.roomNumber, roomName: b.roomName, roomType: b.roomType, stays: b.stays.size, nights: round2(b.nights), revenue: round2(b.revenue), discounts: round2(b.discounts), lastGuest: b.lastGuest }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 20);

    const slowestRooms = [...occupancyByRoom.entries()]
      .map(([roomId, b]) => ({ roomId, roomNumber: b.roomNumber, roomName: b.roomName, roomType: b.roomType, stays: b.stays, occupiedNights: round2(b.occupiedNights), occupancyRate: round2((b.occupiedNights / rangeDays) * 100) }))
      .sort((a, b) => a.occupiedNights - b.occupiedNights || a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }))
      .slice(0, 20);

    const salesByRoomType = [...typeBuckets.values()]
      .map((b) => ({ roomTypeId: b.roomTypeId, roomType: b.roomType, rooms: b.rooms.size, stays: b.stays.size, nights: round2(b.nights), revenue: round2(b.revenue), averageStayValue: b.stays.size ? round2(b.revenue / b.stays.size) : 0 }))
      .sort((a, b) => b.revenue - a.revenue);

    const guests = currentGuests.map((stay) => {
      const charges = folioLinesFinancials(stay.folio?.lineItems ?? [], tax).total;
      const paid = (stay.folio?.payments ?? []).reduce((s, p) => s + Number(p.amount), 0);
      const balance = round2(charges - paid);
      return {
        reservationId: stay.id,
        reservationNo: stay.reservationNo,
        guestName: fullName(stay.customer),
        phone: stay.customer.phone,
        roomNumber: stay.room.number,
        roomName: stay.room.name,
        roomType: stay.room.roomType.name,
        locationName: stay.location?.name ?? "Unassigned",
        checkIn: stay.checkIn.toISOString(),
        checkOut: stay.checkOut.toISOString(),
        guests: 1 + stay._count.additionalGuests,
        charges: round2(charges),
        paid: round2(paid),
        balance,
        paymentStatus: balance > 0.01 ? "OWING" : paid > charges + 0.01 ? "OVERPAID" : "PAID",
      };
    });

    const totalInHouseCharges = round2(guests.reduce((s, g) => s + g.charges, 0));
    const totalInHousePaid = round2(guests.reduce((s, g) => s + g.paid, 0));
    const totalInHouseBalance = round2(guests.reduce((s, g) => s + Math.max(0, g.balance), 0));
    const paidGuests = guests.filter((g) => g.paymentStatus === "PAID").length;
    const owingGuests = guests.filter((g) => g.paymentStatus === "OWING").length;

    const deposits = round2(roomPayments.filter((t) => t.source === "FOLIO_DEPOSIT").reduce((s, t) => s + Number(t.amount), 0));
    const settlements = round2(roomPayments.filter((t) => t.source === "FOLIO_SETTLEMENT").reduce((s, t) => s + Number(t.amount), 0));
    const collected = round2(deposits + settlements);
    const byPaymentMethodMap = new Map<string, { name: string; count: number; total: number }>();
    for (const txn of roomPayments) {
      const key = txn.paymentMethodId ?? "unknown";
      const bucket = byPaymentMethodMap.get(key) ?? { name: txn.paymentMethod?.name ?? "Unknown", count: 0, total: 0 };
      bucket.count += 1;
      bucket.total += Number(txn.amount);
      byPaymentMethodMap.set(key, bucket);
    }

    res.json({
      range: { period, start: start.toISOString(), end: end.toISOString() },
      cards: {
        totalRooms: rooms.length,
        vacantRooms,
        occupiedRooms,
        outOfServiceRooms: outOfServiceRooms.length,
        dirtyRooms,
        occupancyRate,
        occupiedRoomNights,
        roomRevenue: round2(roomRevenue),
        roomDiscounts: round2(roomDiscounts),
        roomPayments: collected,
        deposits,
        settlements,
        currentGuests: guests.length,
        paidGuests,
        owingGuests,
        inHouseCharges: totalInHouseCharges,
        inHousePaid: totalInHousePaid,
        inHouseBalance: totalInHouseBalance,
        upcomingReservations: upcomingReservations.length,
      },
      topRooms,
      slowestRooms,
      salesByRoomType,
      outOfService: outOfServiceRooms.map((room) => ({ roomId: room.id, roomNumber: room.number, roomName: room.name, roomType: room.roomType.name, cleanliness: room.cleanliness, notes: room.notes })),
      currentGuests: guests,
      upcoming: upcomingReservations.map((stay) => ({
        reservationId: stay.id,
        reservationNo: stay.reservationNo,
        guestName: fullName(stay.customer),
        phone: stay.customer.phone,
        roomNumber: stay.room.number,
        roomName: stay.room.name,
        roomType: stay.room.roomType.name,
        locationName: stay.location?.name ?? "Unassigned",
        checkIn: stay.checkIn.toISOString(),
        checkOut: stay.checkOut.toISOString(),
        status: stay.status,
      })),
      byPaymentMethod: [...byPaymentMethodMap.values()].map((b) => ({ ...b, total: round2(b.total), percentOfTotal: collected ? round2((b.total / collected) * 100) : 0 })).sort((a, b) => b.total - a.total),
    });
  } catch (error) {
    next(error);
  }
});

reportsRouter.get("/tax", async (req, res, next) => {
  try {
    const query = salesQuerySchema.safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid report filters", details: query.error.flatten() }); return; }
    const { period, date, from, to, locationId } = query.data;
    const tid = tenantId(req);
    const { start, end } = resolveSalesRange(period, date, from, to, await businessDayStartHourFor(tid));

    const [tax, orders, roomRevenueFolios] = await Promise.all([
      taxSettingsFor(tid),
      prisma.posOrder.findMany({
        where: { tenantId: tid, status: "COMPLETED", completedAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) },
        include: {
          items: {
            include: {
              addons: { select: { quantity: true, unitPrice: true } },
              menuItem: { select: { id: true, name: true, sku: true, menuCategory: { select: { name: true } } } },
              variant: { select: { id: true, name: true, sku: true } },
              product: { select: { id: true, name: true, sku: true, category: { select: { name: true } } } },
              service: { select: { id: true, name: true, category: { select: { name: true } } } },
            },
          },
        },
      }),
      prisma.folioLineItem.findMany({
        where: {
          tenantId: tid,
          source: "ROOM",
          createdAt: { gte: start, lte: end },
          folio: { reservation: { status: { notIn: ["CANCELLED", "NO_SHOW"] }, ...(locationId ? { locationId } : {}) } },
        },
        distinct: ["folioId"],
        select: { folioId: true },
      }),
    ]);
    const roomRevenueFolioIds = roomRevenueFolios.map((f) => f.folioId);
    const roomLines = roomRevenueFolioIds.length ? await prisma.folioLineItem.findMany({
      where: { tenantId: tid, folioId: { in: roomRevenueFolioIds }, source: { in: ["ROOM", "DISCOUNT", "BREAKFAST"] } }, // breakfast is taxed with the stay it was billed to
      include: {
        folio: {
          select: {
            reservation: {
              select: {
                room: { select: { number: true, name: true, roomType: { select: { name: true } } } },
              },
            },
          },
        },
      },
    }) : [];

    const categories = new Map<string, {
      key: string;
      label: string;
      treatment: string;
      rate: number;
      mode: string;
      lines: number;
      net: number;
      tax: number;
      gross: number;
      items: Map<string, { itemId: string | null; name: string; sku: string | null; category: string | null; quantity: number; net: number; tax: number; gross: number }>;
    }>();

    let net = 0;
    let taxAmount = 0;
    let gross = 0;

    for (const order of orders) {
      const financials = computeOrderFinancials(order, tax);
      net += financials.net;
      taxAmount += financials.taxAmount;
      gross += financials.total;

      for (const line of financials.taxLineItems) {
        const orderItem = order.items[line.index];
        if (!orderItem) continue;
        const itemId = orderItem.variantId ?? orderItem.menuItemId ?? orderItem.productId ?? orderItem.serviceId ?? null;
        const sku = orderItem.variant?.sku ?? orderItem.menuItem?.sku ?? orderItem.product?.sku ?? null;
        const baseName = orderItem.menuItem?.name ?? orderItem.product?.name ?? orderItem.service?.name ?? "Unknown";
        const name = orderItem.variant ? `${baseName} (${orderItem.variant.name})` : baseName;
        const category = orderItem.menuItem?.menuCategory?.name ?? orderItem.product?.category?.name ?? orderItem.service?.category?.name ?? null;

        const bucket = categories.get(line.key) ?? {
          key: line.key,
          label: line.label,
          treatment: line.treatment,
          rate: line.rate,
          mode: line.mode,
          lines: 0,
          net: 0,
          tax: 0,
          gross: 0,
          items: new Map(),
        };
        bucket.lines += 1;
        bucket.net += line.net;
        bucket.tax += line.tax;
        bucket.gross += line.gross;
        const itemKey = `${line.key}|${itemId ?? name}`;
        const itemBucket = bucket.items.get(itemKey) ?? { itemId, name, sku, category, quantity: 0, net: 0, tax: 0, gross: 0 };
        itemBucket.quantity += line.quantity;
        itemBucket.net += line.net;
        itemBucket.tax += line.tax;
        itemBucket.gross += line.gross;
        bucket.items.set(itemKey, itemBucket);
        categories.set(line.key, bucket);
      }
    }

    for (const [folioId, lines] of linesByFolio(roomLines)) {
      const financials = folioLinesFinancials(lines, tax);
      net += financials.net;
      taxAmount += financials.taxAmount;
      gross += financials.total;
      const reservation = lines[0].folio.reservation;
      const room = reservation.room;
      const name = `Room ${room.number}${room.name ? ` - ${room.name}` : ""}`;
      const category = room.roomType.name;
      const quantity = round2(lines.filter((line) => line.source === "ROOM").reduce((s, line) => s + Number(line.quantity), 0));

      for (const line of financials.taxLines) {
        const bucket = categories.get(line.key) ?? {
          key: line.key,
          label: line.label,
          treatment: line.treatment,
          rate: line.rate,
          mode: line.mode,
          lines: 0,
          net: 0,
          tax: 0,
          gross: 0,
          items: new Map(),
        };
        bucket.lines += 1;
        bucket.net += line.net;
        bucket.tax += line.tax;
        bucket.gross += line.gross;
        const itemKey = `${line.key}|room|${folioId}`;
        const itemBucket = bucket.items.get(itemKey) ?? { itemId: folioId, name, sku: null, category, quantity: 0, net: 0, tax: 0, gross: 0 };
        itemBucket.quantity += quantity;
        itemBucket.net += line.net;
        itemBucket.tax += line.tax;
        itemBucket.gross += line.gross;
        bucket.items.set(itemKey, itemBucket);
        categories.set(line.key, bucket);
      }
    }

    const breakdown = [...categories.values()]
      .map((category) => ({
        key: category.key,
        label: category.label,
        treatment: category.treatment,
        rate: category.rate,
        mode: category.mode,
        lines: category.lines,
        net: round2(category.net),
        tax: round2(category.tax),
        gross: round2(category.gross),
        topItems: [...category.items.values()]
          .map((item) => ({ ...item, quantity: round2(item.quantity), net: round2(item.net), tax: round2(item.tax), gross: round2(item.gross) }))
          .sort((a, b) => b.tax - a.tax || b.gross - a.gross)
          .slice(0, 10),
      }))
      .sort((a, b) => b.tax - a.tax || b.gross - a.gross);

    res.json({
      range: { period, start: start.toISOString(), end: end.toISOString() },
      summary: { net: round2(net), tax: round2(taxAmount), gross: round2(gross), orders: orders.length + roomRevenueFolioIds.length, lines: breakdown.reduce((sum, b) => sum + b.lines, 0) },
      breakdown,
      topItems: breakdown
        .flatMap((b) => b.topItems.map((item) => ({ ...item, taxCategory: b.label })))
        .filter((item) => item.tax > 0)
        .sort((a, b) => b.tax - a.tax || b.gross - a.gross)
        .slice(0, 10),
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// Inventory Report — a live (or as-of-date) stock snapshot: what's on hand
// right now, its value by category, and a per-location breakdown. This is
// deliberately a different report from GET /inventory above (which is a
// movement-over-a-period reconstruction) — this one answers "what do we have
// on the shelf today", not "what moved this week".
// ============================================================================

type StockRow = {
  productId: string;
  name: string;
  sku: string | null;
  category: string | null;
  quantity: number;
  unit: string;
  unitCost: number;
  packSize: number | null;
  packLabel: string | null;
  packUnit: { id: string; name: string } | null;
  reorderLevel: number;
};

function summarizeStock(rows: StockRow[]) {
  const inventoryValue = round2(rows.reduce((s, r) => s + (stockValue(r.quantity, r.unitCost, r.packSize) ?? 0), 0));
  const byCategoryMap = new Map<string, { units: number; value: number }>();
  for (const r of rows) {
    const key = r.category ?? "Uncategorized";
    const bucket = byCategoryMap.get(key) ?? { units: 0, value: 0 };
    bucket.units += r.quantity;
    bucket.value += stockValue(r.quantity, r.unitCost, r.packSize) ?? 0;
    byCategoryMap.set(key, bucket);
  }
  const byCategory = [...byCategoryMap.entries()]
    .map(([category, v]) => ({ category, units: v.units, value: round2(v.value), percent: inventoryValue > 0 ? round2((v.value / inventoryValue) * 100) : 0 }))
    .sort((a, b) => b.value - a.value);
  return {
    totalProducts: rows.length,
    totalUnits: rows.reduce((s, r) => s + r.quantity, 0),
    lowStockCount: rows.filter((r) => r.quantity > 0 && r.quantity <= r.reorderLevel).length,
    outOfStockCount: rows.filter((r) => r.quantity === 0).length,
    stockValue: inventoryValue,
    byCategory,
  };
}

/** A selling price for products that have none of their own, taken from the menu: when exactly
 * one menu item or size sells the product on its own (a beer, a bottle of wine), its price,
 * turned into the report's unit (per pack for pack-tracked stock). A product sold several ways,
 * or only inside recipes (cocktails, food), gets none. Same stock rules as computeStockRequirements:
 * a size with its own product or recipe replaces the item's product. */
async function menuSellingPrices(tid: string, products: { id: string; packSize: Prisma.Decimal | null; unit: string }[]) {
  const ids = products.map((p) => p.id);
  const [items, variants] = await Promise.all([
    prisma.menuItem.findMany({
      where: { tenantId: tid, isActive: true, productId: { in: ids }, OR: [{ recipeId: null }, { recipe: { ingredients: { none: {} } } }] },
      select: { productId: true, price: true, stockQtyPerUnit: true, variants: { where: { isActive: true }, select: { price: true, stockProductId: true, recipeId: true } } },
    }),
    prisma.menuItemVariant.findMany({
      where: { tenantId: tid, isActive: true, stockProductId: { in: ids }, menuItem: { isActive: true } },
      select: { stockProductId: true, price: true, stockQtyPerUnit: true },
    }),
  ]);
  const sellers = new Map<string, { price: number; qty: number }[]>();
  const add = (productId: string, price: Prisma.Decimal, qty: Prisma.Decimal | null) => sellers.set(productId, [...(sellers.get(productId) ?? []), { price: Number(price), qty: Number(qty ?? 1) }]);
  for (const item of items) {
    if (!item.productId) continue;
    if (!item.variants.length) add(item.productId, item.price, item.stockQtyPerUnit);
    for (const v of item.variants) if (!v.stockProductId && !v.recipeId) add(item.productId, v.price, item.stockQtyPerUnit);
  }
  for (const v of variants) if (v.stockProductId) add(v.stockProductId, v.price, v.stockQtyPerUnit);
  const prices = new Map<string, number>();
  for (const p of products) {
    const only = sellers.get(p.id);
    if (only?.length !== 1 || !(only[0].qty > 0)) continue;
    const packSize = Number(p.packSize) || 0;
    prices.set(p.id, round2(only[0].price * (packSize > 0 ? packSize : 1) / only[0].qty));
  }
  return prices;
}

reportsRouter.get("/inventory-overview", async (req, res, next) => {
  try {
    // from: start of the printed period (opening stock); the period ends at asOfDate (or now).
    const query = z.object({ asOfDate: isoDate.optional(), from: isoDate.optional(), locationId: z.string().trim().optional(), tag: z.string().trim().optional() }).safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid filters", details: query.error.flatten() }); return; }
    const tid = tenantId(req);
    const { asOfDate, from, locationId, tag } = query.data;
    if (from && from > (asOfDate ?? localIsoToday())) { res.status(400).json({ error: "The period must start on or before its end date" }); return; }
    // A section (Bar, Store, Housekeeping...) shows only the products tagged for it.
    const tagged = tag ? { tags: { has: tag as never } } : {};
    const mode: "live" | "asOf" = asOfDate && asOfDate !== localIsoToday() ? "asOf" : "live";

    const locations = await prisma.location.findMany({
      where: { tenantId: tid, ...(locationId ? { id: locationId } : {}) },
      select: { id: true, name: true, type: true },
      orderBy: { name: "asc" },
    });

    // key: `${productId}::${locationId}` -> quantity on hand
    const balances = new Map<string, number>();
    if (mode === "live") {
      const stocks = await prisma.productStock.findMany({
        where: { tenantId: tid, ...(locationId ? { locationId } : {}) },
        select: { productId: true, locationId: true, quantity: true },
      });
      for (const s of stocks) balances.set(`${s.productId}::${s.locationId}`, Number(s.quantity));
    } else {
      const { end } = dayBounds(asOfDate, asOfDate);
      const movements = await prisma.inventoryMovement.findMany({
        where: { tenantId: tid, occurredAt: { lte: end }, ...(locationId ? { locationId } : {}) },
        select: { productId: true, locationId: true, quantity: true },
      });
      for (const m of movements) {
        const key = `${m.productId}::${m.locationId}`;
        balances.set(key, (balances.get(key) ?? 0) + Number(m.quantity));
      }
    }

    // The period: opening = closing minus everything that moved inside it, so the four
    // figures always agree with the live balances. Added = stock that really came in
    // (purchases, transfers in, opening stock, borrowed in, upward counts) - a return
    // never counts, it only puts back stock that was already here. Sold = what left
    // for customer orders (direct sales and dispatches for orders), net of voided ones.
    const periodStart = dayBounds(from ?? asOfDate ?? localIsoToday(), from ?? asOfDate ?? localIsoToday()).start;
    const periodEnd = mode === "asOf" ? dayBounds(asOfDate, asOfDate).end : new Date();
    const periodRows = await prisma.$queryRawUnsafe<{ productId: string; locationId: string; net: number | null; added: number | null; sold: number | null }[]>(
      `select "productId", "locationId", sum(quantity)::float8 as net,
        sum(quantity) filter (where quantity > 0 and type in ('PURCHASE', 'TRANSFER_IN', 'OPENING_STOCK', 'BORROWED_IN', 'ADJUSTMENT'))::float8 as added,
        (-sum(quantity) filter (where type = 'SALE' or (type = 'ISSUE' and "sourceType" = 'STOCK_DISPATCH') or (type = 'RETURN' and "sourceType" in ('POS_ORDER', 'POS_ORDER_REVERT', 'DISPATCH_REVERT'))))::float8 as sold
       from "InventoryMovement" where "tenantId" = $1 and "occurredAt" >= $2 and "occurredAt" <= $3 ${locationId ? `and "locationId" = $4` : ""}
       group by 1, 2`,
      tid, periodStart, periodEnd, ...(locationId ? [locationId] : []),
    );
    const period = new Map(periodRows.map((r) => [`${r.productId}::${r.locationId}`, { net: r.net ?? 0, added: r.added ?? 0, sold: r.sold ?? 0 }]));

    // Every active product, not just ones with a stock row anywhere — the
    // per-location breakdown lists all of them so "we don't carry this here"
    // is visible as an explicit zero row, not a silent gap in the table. An
    // inactive product that still has a tracked balance is fetched too (via
    // the OR below) so the overall summary further down never trips over a
    // balance with no matching product.
    const trackedProductIds = new Set([...balances.keys()].map((k) => k.split("::")[0]));
    const allProducts = await prisma.product.findMany({
      where: { tenantId: tid, ...tagged, OR: [{ isActive: true }, { id: { in: [...trackedProductIds] } }] },
      select: { id: true, name: true, sku: true, unit: true, unitCost: true, sellingPrice: true, packSize: true, packLabel: true, packUnit: { select: { id: true, name: true } }, reorderLevel: true, isActive: true, tags: true, category: { select: { name: true } } },
    });
    const productById = new Map(allProducts.map((p) => [p.id, p]));
    const menuPrices = await menuSellingPrices(tid, allProducts);

    // Each location section lists the products tagged for its operation (Main Bar ->
    // BAR, Restaurant -> RESTAURANT, ...) and every product actually held there,
    // whatever its tags - stock on the shelf never hides because a tag is missing
    // (Central Cafe's untagged products made Main Cafe read "no stock"). Same rule
    // as the stock take.
    const perLocation = locations.map((loc) => {
      const sectionProducts = allProducts.filter((p) => (p.isActive && p.tags.includes(loc.type)) || balances.has(`${p.id}::${loc.id}`));
      const rows: StockRow[] = sectionProducts.map((p) => ({
        productId: p.id,
        name: p.name,
        sku: p.sku,
        category: p.category?.name ?? null,
        quantity: balances.get(`${p.id}::${loc.id}`) ?? 0,
        unit: p.unit,
        unitCost: p.unitCost != null ? Number(p.unitCost) : 0,
        packSize: p.packSize == null ? null : Number(p.packSize),
        packLabel: p.packLabel,
        packUnit: p.packUnit,
        reorderLevel: Number(p.reorderLevel),
      }));
      rows.sort((a, b) => a.name.localeCompare(b.name));
      const summary = summarizeStock(rows);
      return {
        locationId: loc.id, name: loc.name, type: loc.type, ...summary,
        products: rows.map(({ reorderLevel, ...r }) => {
          const moved = period.get(`${r.productId}::${loc.id}`) ?? { net: 0, added: 0, sold: 0 };
          const sellingPrice = productById.get(r.productId)?.sellingPrice ?? menuPrices.get(r.productId) ?? null;
          return {
            ...r,
            value: round2(stockValue(r.quantity, r.unitCost, r.packSize) ?? 0),
            sellingPrice: sellingPrice != null ? Number(sellingPrice) : null,
            sellingValue: sellingPrice != null ? round2(stockValue(r.quantity, Number(sellingPrice), r.packSize) ?? 0) : null,
            opening: round3(r.quantity - moved.net), added: round3(moved.added), sold: round3(moved.sold),
            low: r.quantity > 0 && r.quantity <= reorderLevel, out: r.quantity === 0,
          };
        }),
      };
    });

    // Overall: one row per product, quantity summed across every location.
    const overallByProduct = new Map<string, number>();
    for (const [key, quantity] of balances) {
      const productId = key.split("::")[0];
      overallByProduct.set(productId, (overallByProduct.get(productId) ?? 0) + quantity);
    }
    const overallRows: StockRow[] = [...overallByProduct.entries()].map(([productId, quantity]) => {
      const p = productById.get(productId)!;
      return {
        productId,
        name: p.name,
        sku: p.sku,
        category: p.category?.name ?? null,
        quantity,
        unit: p.unit,
        unitCost: p.unitCost != null ? Number(p.unitCost) : 0,
        packSize: p.packSize == null ? null : Number(p.packSize),
        packLabel: p.packLabel,
        packUnit: p.packUnit,
        reorderLevel: Number(p.reorderLevel),
      };
    });

    res.json({ mode, asOfDate: asOfDate ?? localIsoToday(), from: from ?? asOfDate ?? localIsoToday(), overall: summarizeStock(overallRows), locations: perLocation });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// Products Report — best sellers and slow movers for a period, by quantity,
// revenue, or profit. The product universe is every active product (so a
// never-sold one still shows up among the slowest movers); "last sold" looks
// across all time, independent of the selected period.
// ============================================================================

reportsRouter.get("/products-overview", async (req, res, next) => {
  try {
    const query = z.object({
      from: isoDate.optional(),
      to: isoDate.optional(),
      locationId: z.string().trim().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(20),
    }).safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid filters", details: query.error.flatten() }); return; }
    const tid = tenantId(req);
    const { locationId, limit } = query.data;
    const { start, end } = dayBounds(query.data.from, query.data.to);

    const [products, completedOrders, lastSoldRows] = await Promise.all([
      prisma.product.findMany({ where: { tenantId: tid, isActive: true }, select: { id: true, name: true, sku: true, category: { select: { name: true } } } }),
      prisma.posOrder.findMany({
        where: { tenantId: tid, status: "COMPLETED", completedAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) },
        select: { items: { where: { productId: { not: null } }, select: { productId: true, quantity: true, unitPrice: true, product: { select: { unitCost: true, packSize: true } } } } },
      }),
      prisma.posOrderItem.groupBy({
        by: ["productId"],
        where: { productId: { not: null }, order: { tenantId: tid, status: "COMPLETED" } },
        _max: { createdAt: true },
      }),
    ]);

    const soldMap = new Map<string, { qty: number; revenue: number; cost: number }>();
    for (const order of completedOrders) {
      for (const item of order.items) {
        if (!item.productId) continue;
        const bucket = soldMap.get(item.productId) ?? { qty: 0, revenue: 0, cost: 0 };
        bucket.qty += item.quantity;
        bucket.revenue += Number(item.unitPrice) * item.quantity;
        bucket.cost += item.product?.unitCost != null ? Number(item.product.unitCost) * item.quantity : 0;
        soldMap.set(item.productId, bucket);
      }
    }
    const lastSoldMap = new Map(lastSoldRows.filter((r) => r.productId).map((r) => [r.productId as string, r._max.createdAt]));

    const rows = products.map((p) => {
      const sold = soldMap.get(p.id) ?? { qty: 0, revenue: 0, cost: 0 };
      const profit = sold.revenue - sold.cost;
      return {
        productId: p.id,
        name: p.name,
        sku: p.sku,
        category: p.category?.name ?? null,
        qty: sold.qty,
        revenue: round2(sold.revenue),
        profit: round2(profit),
        margin: sold.revenue > 0 ? round2((profit / sold.revenue) * 100) : 0,
        lastSoldAt: lastSoldMap.get(p.id)?.toISOString() ?? null,
      };
    });

    res.json({
      range: { from: start.toISOString(), to: end.toISOString() },
      bestSelling: {
        byQuantity: [...rows].sort((a, b) => b.qty - a.qty).slice(0, limit),
        byRevenue: [...rows].sort((a, b) => b.revenue - a.revenue).slice(0, limit),
        byProfit: [...rows].sort((a, b) => b.profit - a.profit).slice(0, limit),
      },
      slowest: [...rows].sort((a, b) => a.qty - b.qty).slice(0, limit),
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// Expenses Report - every real cash outflow across the business, in one
// place. Mirrors the Transaction ledger's own OUT-direction sources:
//   - Expenses (day-to-day, the Expenses tab) and Salaries paid are
//     OPERATING costs - they reduce Net Profit on the Sales Report.
//   - Supplier payments (stock) and Asset purchases (equipment) are CAPITAL
//     outflows - real cash out, but not a P&L expense (stock becomes COGS
//     when sold, equipment is a durable asset) - same "capital, not expense"
//     convention as the Assets Report's own Capital Invested card.
// Each of the 4 is queried from its own model (not the flat Transaction
// ledger) so this can show the real detail - category, department, supplier,
// asset - a plain Transaction row with a string sourceRefId can't give.
// ============================================================================
reportsRouter.get("/expenses", async (req, res, next) => {
  try {
    const query = salesQuerySchema.safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid report filters", details: query.error.flatten() }); return; }
    const { period, date, from, to, locationId } = query.data;
    const tid = tenantId(req);
    const startHour = await businessDayStartHourFor(tid);
    const { start, end } = resolveSalesRange(period, date, from, to, startHour);
    const trendAnchor = businessDateOnly(startHour, end);
    const trendStart = businessDayWindowForDateOnly(startHour, addBusinessDays(trendAnchor, -5)).start;
    const trendEnd = businessDayWindowForDateOnly(startHour, addBusinessDays(trendAnchor, 5)).end;
    // The reporting period (week/month) can be wider than the fixed 11-day
    // trend band, so the actual fetch has to cover the union of both -
    // fetching only the trend band would silently drop everything in the
    // period that falls outside it (e.g. the first three weeks of a month).
    // Fetched once over that union, then split in-memory three ways: the
    // period itself (cards/breakdowns/detail tables), and the narrower trend
    // band (the chart, always an 11-day window regardless of period).
    const fetchStart = start < trendStart ? start : trendStart;
    const fetchEnd = end > trendEnd ? end : trendEnd;
    const inPeriod = (d: Date) => d >= start && d <= end;
    const inTrendBand = (d: Date) => d >= trendStart && d <= trendEnd;

    const [expensesFetched, salariesFetched, inventoryConsumptionFetched, supplierPaymentsFetched, assetMovementsFetched] = await Promise.all([
      prisma.expense.findMany({
        where: { tenantId: tid, status: "ACTIVE", expenseDate: { gte: fetchStart, lte: fetchEnd }, ...(locationId ? { locationId } : {}) },
        include: { category: { select: { name: true } }, paymentMethod: { select: { name: true } }, location: { select: { name: true } }, createdByEmployee: { select: { firstName: true, lastName: true } } },
        orderBy: { expenseDate: "desc" },
      }),
      prisma.employeeSalary.findMany({
        where: { tenantId: tid, status: "COMPLETE", paidAt: { gte: fetchStart, lte: fetchEnd }, ...(locationId ? { employee: { defaultLocationId: locationId } } : {}) },
        include: { employee: { select: { firstName: true, lastName: true, department: { select: { name: true } }, defaultLocation: { select: { name: true } } } } },
        orderBy: { paidAt: "desc" },
      }),
      prisma.inventoryMovement.findMany({
        where: {
          tenantId: tid,
          type: { in: ["ISSUE", "USAGE", "ROOM_CONSUMPTION", "DAMAGE_LOSS"] },
          ...(await excludeVoidedStoreUsage(tid)),
          occurredAt: { gte: fetchStart, lte: fetchEnd },
          ...(locationId ? { locationId } : {}),
        },
        include: {
          product: { select: { name: true } },
          location: { select: { name: true } },
          employee: { select: { firstName: true, lastName: true } },
        },
        orderBy: { occurredAt: "desc" },
      }),
      prisma.supplierPayment.findMany({
        where: { tenantId: tid, paidAt: { gte: fetchStart, lte: fetchEnd }, ...(locationId ? { purchase: { locationId } } : {}) },
        include: { supplier: { select: { name: true } }, purchase: { select: { purchaseNo: true } }, paymentMethod: { select: { name: true } }, createdByEmployee: { select: { firstName: true, lastName: true } } },
        orderBy: { paidAt: "desc" },
      }),
      prisma.assetMovement.findMany({
        where: { tenantId: tid, type: "RECEIPT", paymentMethodId: { not: null }, occurredAt: { gte: fetchStart, lte: fetchEnd }, asset: locationId ? { locationId } : {} },
        include: { asset: { select: { name: true, assetNo: true, category: { select: { name: true } }, location: { select: { name: true } }, room: { select: { number: true } } } }, paymentMethod: { select: { name: true } }, employee: { select: { firstName: true, lastName: true } } },
        orderBy: { occurredAt: "desc" },
      }),
    ]);
    const expenses = expensesFetched.filter((e) => inPeriod(e.expenseDate));
    const salaries = salariesFetched.filter((s) => s.paidAt && inPeriod(s.paidAt));
    const inventoryConsumption = inventoryConsumptionFetched.filter((m) => inPeriod(m.occurredAt));
    const supplierPayments = supplierPaymentsFetched.filter((p) => inPeriod(p.paidAt));
    const assetMovements = assetMovementsFetched.filter((m) => inPeriod(m.occurredAt));
    const expensesInTrendBand = expensesFetched.filter((e) => inTrendBand(e.expenseDate));
    const salariesInTrendBand = salariesFetched.filter((s) => s.paidAt && inTrendBand(s.paidAt));
    const inventoryConsumptionInTrendBand = inventoryConsumptionFetched.filter((m) => inTrendBand(m.occurredAt));
    const supplierPaymentsInTrendBand = supplierPaymentsFetched.filter((p) => inTrendBand(p.paidAt));
    const assetMovementsInTrendBand = assetMovementsFetched.filter((m) => inTrendBand(m.occurredAt));

    const pct = (part: number, whole: number) => (whole > 0 ? round2((part / whole) * 100) : 0);
    const salaryMethodLabel: Record<string, string> = { BANK_TRANSFER: "Bank Transfer", MPESA: "M-Pesa", CASH: "Cash", CHEQUE: "Cheque", CARD: "Card" };

    // ---- Totals ----
    const expensesTotal = round2(expenses.reduce((s, e) => s + Number(e.amount), 0));
    const salariesTotal = round2(salaries.reduce((s, sal) => s + Number(sal.netPay), 0));
    const inventoryConsumptionTotal = round2(inventoryConsumption.reduce((s, m) => s + Number(m.value ?? 0), 0));
    const supplierPaymentsTotal = round2(supplierPayments.reduce((s, p) => s + Number(p.amount), 0));
    const assetMovementValue = (m: (typeof assetMovements)[number]) => Number(m.quantity) * Number(m.unitCost ?? 0);
    const assetPurchasesTotal = round2(assetMovements.reduce((s, m) => s + assetMovementValue(m), 0));
    const operatingExpenses = round2(expensesTotal + salariesTotal + inventoryConsumptionTotal);
    const capitalOutflows = round2(supplierPaymentsTotal + assetPurchasesTotal);
    const totalCashOut = round2(operatingExpenses + capitalOutflows);

    // ---- Breakdowns ----
    type NameBucket = { name: string; count: number; total: number; percentOfTotal: number };
    const bucketBy = <T,>(rows: T[], keyOf: (r: T) => { key: string; name: string }, amountOf: (r: T) => number, whole: number): NameBucket[] => {
      const map = new Map<string, { name: string; count: number; total: number }>();
      for (const r of rows) {
        const { key, name } = keyOf(r);
        const b = map.get(key) ?? { name, count: 0, total: 0 };
        b.count += 1; b.total += amountOf(r);
        map.set(key, b);
      }
      return [...map.values()].map((b) => ({ ...b, total: round2(b.total), percentOfTotal: pct(b.total, whole) })).sort((a, b) => b.total - a.total);
    };
    const expensesByCategory = bucketBy(expenses, (e) => ({ key: e.categoryId, name: e.category.name }), (e) => Number(e.amount), expensesTotal);
    const expensesByRecordedBy = bucketBy(
      expenses.filter((e) => e.createdByEmployee),
      (e) => ({ key: e.createdBy!, name: fullName(e.createdByEmployee!) }),
      (e) => Number(e.amount),
      expensesTotal,
    );
    const salariesByDepartment = bucketBy(salaries, (s) => ({ key: s.employee.department.name, name: s.employee.department.name }), (s) => Number(s.netPay), salariesTotal);
    const supplierPaymentsBySupplier = bucketBy(supplierPayments, (p) => ({ key: p.supplierId, name: p.supplier.name }), (p) => Number(p.amount), supplierPaymentsTotal);
    const assetPurchasesByCategory = bucketBy(assetMovements, (m) => ({ key: m.asset.category?.name ?? "none", name: m.asset.category?.name ?? "Uncategorised" }), (m) => assetMovementValue(m), assetPurchasesTotal);

    const methodMap = new Map<string, { name: string; count: number; total: number }>();
    const addMethod = (name: string, amount: number) => {
      const b = methodMap.get(name) ?? { name, count: 0, total: 0 };
      b.count += 1; b.total += amount;
      methodMap.set(name, b);
    };
    for (const e of expenses) addMethod(e.paymentMethod?.name ?? ACCRUED_LABEL, Number(e.amount));
    for (const s of salaries) addMethod(s.paymentMethod ? salaryMethodLabel[s.paymentMethod] ?? s.paymentMethod : "Not set", Number(s.netPay));
    for (const p of supplierPayments) addMethod(p.paymentMethod?.name ?? "Unknown", Number(p.amount));
    for (const m of assetMovements) addMethod(m.paymentMethod?.name ?? "Unknown", assetMovementValue(m));
    const byPaymentMethod = [...methodMap.values()].map((b) => ({ ...b, total: round2(b.total), percentOfTotal: pct(b.total, totalCashOut) })).sort((a, b) => b.total - a.total);

    // ---- Trend: cash out per business day, 11 days centered on the range's end ----
    const trendMap = new Map<string, number>();
    for (let d = trendStart; d <= trendEnd; d = addBusinessDays(d, 1)) trendMap.set(businessDayKey(startHour, d), 0);
    const addToTrend = (date: Date, amount: number) => trendMap.set(businessDayKey(startHour, date), (trendMap.get(businessDayKey(startHour, date)) ?? 0) + amount);
    for (const e of expensesInTrendBand) addToTrend(e.expenseDate, Number(e.amount));
    for (const s of salariesInTrendBand) if (s.paidAt) addToTrend(s.paidAt, Number(s.netPay));
    for (const m of inventoryConsumptionInTrendBand) addToTrend(m.occurredAt, Number(m.value ?? 0));
    for (const p of supplierPaymentsInTrendBand) addToTrend(p.paidAt, Number(p.amount));
    for (const m of assetMovementsInTrendBand) addToTrend(m.occurredAt, assetMovementValue(m));
    const trend = [...trendMap.entries()].map(([trendDate, value]) => ({ date: trendDate, total: round2(value) }));

    res.json({
      range: { period, start: start.toISOString(), end: end.toISOString() },
      cards: {
        totalCashOut, operatingExpenses, capitalOutflows,
        expensesTotal, expensesCount: expenses.length,
        salariesTotal, salariesCount: salaries.length,
        inventoryConsumptionTotal, inventoryConsumptionCount: inventoryConsumption.length,
        supplierPaymentsTotal, supplierPaymentsCount: supplierPayments.length,
        assetPurchasesTotal, assetPurchasesCount: assetMovements.length,
      },
      trend,
      expensesByCategory,
      expensesByRecordedBy,
      salariesByDepartment,
      supplierPaymentsBySupplier,
      assetPurchasesByCategory,
      byPaymentMethod,
      expensesList: expenses.map((e) => ({
        id: e.id, expenseNo: e.expenseNo, date: e.expenseDate.toISOString(), category: e.category.name,
        amount: round2(Number(e.amount)), paymentMethod: e.paymentMethod?.name ?? ACCRUED_LABEL, reference: e.reference, description: e.description,
        location: e.location?.name ?? null, recordedBy: e.createdByEmployee ? fullName(e.createdByEmployee) : null,
      })),
      salariesList: salaries.map((s) => ({
        id: s.id, payslipNo: s.payslipNo, payPeriod: s.payPeriod.toISOString(), employeeName: fullName(s.employee), department: s.employee.department.name,
        location: s.employee.defaultLocation?.name ?? null, grossPay: round2(Number(s.grossPay)), totalDeductions: round2(Number(s.totalDeductions)),
        netPay: round2(Number(s.netPay)), paymentMethod: s.paymentMethod ? salaryMethodLabel[s.paymentMethod] ?? s.paymentMethod : null, paidAt: s.paidAt?.toISOString() ?? null,
      })),
      inventoryConsumptionList: inventoryConsumption.map((m) => ({
        id: m.id, occurredAt: m.occurredAt.toISOString(), productName: m.product.name, type: m.type,
        quantity: Math.abs(Number(m.quantity)), value: round2(Number(m.value ?? 0)), location: m.location.name,
        note: m.note, recordedBy: m.employee ? fullName(m.employee) : null,
      })),
      supplierPaymentsList: supplierPayments.map((p) => ({
        id: p.id, paymentNo: p.paymentNo, supplier: p.supplier.name, purchaseNo: p.purchase?.purchaseNo ?? null,
        amount: round2(Number(p.amount)), paymentMethod: p.paymentMethod?.name ?? "Unknown", reference: p.reference,
        paidAt: p.paidAt.toISOString(), recordedBy: p.createdByEmployee ? fullName(p.createdByEmployee) : null,
      })),
      assetPurchasesList: assetMovements.map((m) => ({
        id: m.id, occurredAt: m.occurredAt.toISOString(), assetName: m.asset.name, assetNo: m.asset.assetNo, category: m.asset.category?.name ?? null,
        quantity: Number(m.quantity), unitCost: m.unitCost == null ? null : Number(m.unitCost), value: round2(assetMovementValue(m)),
        paymentMethod: m.paymentMethod?.name ?? "Unknown", reference: m.reference,
        placement: m.asset.room ? `Room ${m.asset.room.number}` : m.asset.location?.name ?? null,
        recordedBy: m.employee ? fullName(m.employee) : null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// Purchases Report - what was actually bought: by supplier, by product
// ("how much of X did I buy this month"), by category and by location.
// Built from GoodsReceiptItem, not PurchaseItem - stock (and the supplier's
// balance) only moves when goods are actually received, so a PO still
// sitting as DRAFT/ORDERED hasn't really been "bought" yet. Those still-open
// orders show up separately, in the live Awaiting Delivery snapshot below.
// Quantities are stored in base units (same convention as everywhere else
// stock is tracked) - the frontend's packAndUnit() converts to packs/bottles
// for display, same as the Purchases and Products pages already do.
// ============================================================================
reportsRouter.get("/purchases", async (req, res, next) => {
  try {
    const query = salesQuerySchema.safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid report filters", details: query.error.flatten() }); return; }
    const { period, date, from, to, locationId } = query.data;
    const tid = tenantId(req);
    const startHour = await businessDayStartHourFor(tid);
    const { start, end } = resolveSalesRange(period, date, from, to, startHour);
    const trendAnchor = businessDateOnly(startHour, end);
    const trendStart = businessDayWindowForDateOnly(startHour, addBusinessDays(trendAnchor, -5)).start;
    const trendEnd = businessDayWindowForDateOnly(startHour, addBusinessDays(trendAnchor, 5)).end;
    // See the Expenses Report for why this has to be a union, not just the
    // trend band - a week/month period is routinely wider than 11 days.
    const fetchStart = start < trendStart ? start : trendStart;
    const fetchEnd = end > trendEnd ? end : trendEnd;
    const inPeriod = (d: Date) => d >= start && d <= end;
    const inTrendBand = (d: Date) => d >= trendStart && d <= trendEnd;

    const [itemsFetched, openPurchases, creditorSuppliers] = await Promise.all([
      prisma.goodsReceiptItem.findMany({
        where: {
          goodsReceipt: { tenantId: tid, receivedAt: { gte: fetchStart, lte: fetchEnd }, ...(locationId ? { locationId } : {}) },
        },
        include: {
          product: { select: { id: true, name: true, sku: true, unit: true, packSize: true, packLabel: true, category: { select: { id: true, name: true } } } },
          goodsReceipt: {
            select: {
              receivedAt: true, locationId: true, location: { select: { name: true } }, createdByEmployee: { select: { firstName: true, lastName: true } },
              purchase: { select: { id: true, purchaseNo: true, paymentStatus: true, supplierId: true, supplier: { select: { name: true } } } },
            },
          },
        },
      }),
      // Live snapshot (not period-scoped) - purchases still waiting on
      // delivery, same convention as Debtors/Creditors on the Sales Report.
      prisma.purchase.findMany({
        where: { tenantId: tid, status: { in: ["ORDERED", "PARTIALLY_RECEIVED"] }, ...(locationId ? { locationId } : {}) },
        include: {
          supplier: { select: { name: true } },
          items: { select: { quantity: true, unitCost: true, receivedQuantity: true, product: { select: { name: true, packSize: true, packLabel: true, unit: true } } } },
        },
        orderBy: { orderDate: "asc" },
      }),
      prisma.supplier.findMany({ where: { tenantId: tid, balance: { gt: 0 } }, select: { id: true, name: true, balance: true }, orderBy: { balance: "desc" } }),
    ]);
    const items = itemsFetched.filter((i) => inPeriod(i.goodsReceipt.receivedAt));
    const itemsInTrendBand = itemsFetched.filter((i) => inTrendBand(i.goodsReceipt.receivedAt));

    const pct = (part: number, whole: number) => (whole > 0 ? round2((part / whole) * 100) : 0);
    const lineValue = (i: (typeof items)[number]) => stockValue(i.quantity, i.unitCost, i.product.packSize) ?? 0;

    // ---- Cards ----
    const totalPurchased = round2(items.reduce((s, i) => s + lineValue(i), 0));
    const receiptIds = new Set(items.map((i) => i.goodsReceiptId));
    const supplierIds = new Set(items.map((i) => i.goodsReceipt.purchase.supplierId));
    const productIds = new Set(items.map((i) => i.productId));
    const outstandingToSuppliers = round2(creditorSuppliers.reduce((s, sup) => s + Number(sup.balance), 0));
    const awaitingValue = (p: (typeof openPurchases)[number]) => p.items.reduce((s, it) => {
      const outstandingQty = Math.max(0, Number(it.quantity) - Number(it.receivedQuantity));
      return s + (stockValue(outstandingQty, it.unitCost, it.product.packSize) ?? 0);
    }, 0);
    const awaitingDeliveryValue = round2(openPurchases.reduce((s, p) => s + awaitingValue(p), 0));

    // ---- Breakdowns ----
    type NameBucket = { key: string; name: string; count: number; value: number; percentOfTotal: number };
    const bucketBy = (keyOf: (i: (typeof items)[number]) => { key: string; name: string }): NameBucket[] => {
      const map = new Map<string, { name: string; count: number; value: number }>();
      for (const i of items) {
        const { key, name } = keyOf(i);
        const b = map.get(key) ?? { name, count: 0, value: 0 };
        b.count += 1; b.value += lineValue(i);
        map.set(key, b);
      }
      return [...map.entries()].map(([key, b]) => ({ key, ...b, value: round2(b.value), percentOfTotal: pct(b.value, totalPurchased) })).sort((a, b) => b.value - a.value);
    };
    const bySupplier = bucketBy((i) => ({ key: i.goodsReceipt.purchase.supplierId, name: i.goodsReceipt.purchase.supplier.name }));
    const byCategory = bucketBy((i) => ({ key: i.product.category?.id ?? "none", name: i.product.category?.name ?? "Uncategorised" }));
    const byLocation = bucketBy((i) => ({ key: i.goodsReceipt.locationId, name: i.goodsReceipt.location.name }));

    // ---- By product - the one the client actually asked for: "how much of
    // this product did I buy this period". Quantity is a base-unit sum;
    // packSize/packLabel/unit ride along so the frontend can show it the
    // same pack-aware way the Purchases/Products pages already do. ----
    const productMap = new Map<string, { name: string; sku: string | null; category: string | null; unit: string; packSize: number | null; packLabel: string | null; quantity: number; value: number; count: number }>();
    for (const i of items) {
      const b = productMap.get(i.productId) ?? {
        name: i.product.name, sku: i.product.sku, category: i.product.category?.name ?? null,
        unit: i.product.unit, packSize: i.product.packSize == null ? null : Number(i.product.packSize), packLabel: i.product.packLabel,
        quantity: 0, value: 0, count: 0,
      };
      b.quantity += Number(i.quantity); b.value += lineValue(i); b.count += 1;
      productMap.set(i.productId, b);
    }
    const byProduct = [...productMap.entries()].map(([productId, b]) => ({
      productId, ...b, quantity: round2(b.quantity), value: round2(b.value), percentOfTotal: pct(b.value, totalPurchased),
      avgUnitCost: b.quantity > 0 ? round2(b.value / (b.packSize && b.packSize > 0 ? b.quantity / b.packSize : b.quantity)) : 0,
    })).sort((a, b) => b.value - a.value);

    // ---- By payment status - bucketed by purchase, not line, so a PO with
    // several product lines only counts once. ----
    const purchaseTotals = new Map<string, { paymentStatus: string; value: number }>();
    for (const i of items) {
      const p = i.goodsReceipt.purchase;
      const b = purchaseTotals.get(p.id) ?? { paymentStatus: p.paymentStatus, value: 0 };
      b.value += lineValue(i);
      purchaseTotals.set(p.id, b);
    }
    const paymentStatusMap = new Map<string, { count: number; value: number }>();
    for (const { paymentStatus, value } of purchaseTotals.values()) {
      const b = paymentStatusMap.get(paymentStatus) ?? { count: 0, value: 0 };
      b.count += 1; b.value += value;
      paymentStatusMap.set(paymentStatus, b);
    }
    const byPaymentStatus = [...paymentStatusMap.entries()].map(([status, b]) => ({ status, ...b, value: round2(b.value), percentOfTotal: pct(b.value, totalPurchased) })).sort((a, b) => b.value - a.value);

    // ---- Trend: value received per business day, 11 days centered on the range's end ----
    const trendMap = new Map<string, number>();
    for (let d = trendStart; d <= trendEnd; d = addBusinessDays(d, 1)) trendMap.set(businessDayKey(startHour, d), 0);
    for (const i of itemsInTrendBand) trendMap.set(businessDayKey(startHour, i.goodsReceipt.receivedAt), (trendMap.get(businessDayKey(startHour, i.goodsReceipt.receivedAt)) ?? 0) + lineValue(i));
    const trend = [...trendMap.entries()].map(([trendDate, value]) => ({ date: trendDate, value: round2(value) }));

    res.json({
      range: { period, start: start.toISOString(), end: end.toISOString() },
      cards: {
        totalPurchased, receiptsCount: receiptIds.size, lineItemsCount: items.length,
        suppliersCount: supplierIds.size, productsCount: productIds.size,
        avgReceiptValue: receiptIds.size ? round2(totalPurchased / receiptIds.size) : 0,
        outstandingToSuppliers, awaitingDeliveryValue, awaitingDeliveryCount: openPurchases.length,
      },
      trend,
      bySupplier,
      byProduct,
      byCategory,
      byLocation,
      byPaymentStatus,
      receiptLines: items.map((i) => ({
        id: i.id, receivedAt: i.goodsReceipt.receivedAt.toISOString(), purchaseNo: i.goodsReceipt.purchase.purchaseNo,
        supplier: i.goodsReceipt.purchase.supplier.name, productName: i.product.name, sku: i.product.sku,
        quantity: Number(i.quantity), unit: i.product.unit, packSize: i.product.packSize == null ? null : Number(i.product.packSize), packLabel: i.product.packLabel,
        unitCost: Number(i.unitCost), value: round2(lineValue(i)), location: i.goodsReceipt.location.name,
        recordedBy: i.goodsReceipt.createdByEmployee ? fullName(i.goodsReceipt.createdByEmployee) : null,
      })),
      awaitingDelivery: openPurchases.map((p) => ({
        id: p.id, purchaseNo: p.purchaseNo, supplier: p.supplier.name, status: p.status, orderDate: p.orderDate.toISOString(), expectedDate: p.expectedDate?.toISOString() ?? null,
        outstandingValue: round2(awaitingValue(p)),
        lines: p.items.filter((it) => Number(it.quantity) - Number(it.receivedQuantity) > 0.0005).map((it) => ({
          productName: it.product.name, outstandingQty: round2(Number(it.quantity) - Number(it.receivedQuantity)), unit: it.product.unit,
          packSize: it.product.packSize == null ? null : Number(it.product.packSize), packLabel: it.product.packLabel,
        })),
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// Stock Movement Summary - per product and location, for the period: opening
// stock, what came in, what went out, adjustments, net change and closing.
// Read straight from the stock ledger: each movement records the balance
// before and after it, so opening and closing are exact, and the summary
// checks itself (opening + net change must equal closing).
// ============================================================================
const STOCK_IN_TYPES = ["OPENING_STOCK", "PURCHASE", "TRANSFER_IN", "RETURN", "BORROWED_IN", "RETURNED_BORROWED_STOCK", "LOAN_RETURNED"];
const STOCK_OUT_TYPES = ["SALE", "TRANSFER_OUT", "ROOM_CONSUMPTION", "DAMAGE_LOSS", "LENT_OUT", "ISSUE", "USAGE"];
const STOCK_ADJUST_TYPES = ["ADJUSTMENT"];

reportsRouter.get("/stock-movements", async (req, res, next) => {
  try {
    const query = salesQuerySchema.safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid report filters", details: query.error.flatten() }); return; }
    const { period, date, from, to, locationId } = query.data;
    // Stock take (one location): list every product carried there, not only the ones that moved.
    const allProducts = req.query.allProducts === "true" && Boolean(locationId);
    const tid = tenantId(req);
    const startHour = await businessDayStartHourFor(tid);
    const { start, end } = resolveSalesRange(period, date, from, to, startHour);
    const scope = locationId ? { locationId } : {};

    const [inPeriod, beforePeriod] = await Promise.all([
      prisma.inventoryMovement.findMany({
        where: { tenantId: tid, occurredAt: { gte: start, lte: end }, ...scope },
        include: {
          product: { select: { id: true, name: true, sku: true, unit: true, unitCost: true, packSize: true, packLabel: true, category: { select: { name: true } } } },
          location: { select: { id: true, name: true } },
          employee: { select: { firstName: true, lastName: true } },
        },
        orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }],
      }),
      // The last balance of each product at each location before the period, for
      // the opening figure of anything that didn't move inside it.
      prisma.inventoryMovement.findMany({
        where: { tenantId: tid, occurredAt: { lt: start }, ...scope },
        select: { productId: true, locationId: true, balanceAfter: true },
        orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
        distinct: ["productId", "locationId"],
      }),
    ]);

    const lastBefore = new Map(beforePeriod.map((m) => [`${m.productId}|${m.locationId}`, Number(m.balanceAfter ?? 0)]));
    // added / removed: every increase / decrease whatever its type (a positive adjustment is
    // added, a negative one removed), so opening + added - removed = closing.
    type Row = {
      productId: string; name: string; sku: string | null; category: string | null; unit: string; unitCost: number; packSize: number | null; packLabel: string | null;
      locationId: string; locationName: string; opening: number; received: number; issued: number; adjustments: number;
      added: number; removed: number; net: number; closing: number; reconciles: boolean; movements: number;
    };
    const rows = new Map<string, { row: Row; firstBefore: number | null; lastAfter: number | null }>();
    for (const m of inPeriod) {
      const key = `${m.productId}|${m.locationId}`;
      const quantity = Number(m.quantity);
      const entry = rows.get(key) ?? {
        row: {
          productId: m.product.id, name: m.product.name, sku: m.product.sku, category: m.product.category?.name ?? null, unit: m.product.unit, unitCost: Number(m.product.unitCost ?? 0),
          packSize: m.product.packSize == null ? null : Number(m.product.packSize), packLabel: m.product.packLabel,
          locationId: m.location.id, locationName: m.location.name,
          opening: 0, received: 0, issued: 0, adjustments: 0, added: 0, removed: 0, net: 0, closing: 0, reconciles: true, movements: 0,
        },
        firstBefore: null,
        lastAfter: null,
      };
      if (entry.firstBefore == null && entry.row.movements === 0) {
        entry.firstBefore = m.balanceBefore != null ? Number(m.balanceBefore) : (lastBefore.get(key) ?? 0);
      }
      if (STOCK_IN_TYPES.includes(m.type)) entry.row.received += quantity;
      else if (STOCK_OUT_TYPES.includes(m.type)) entry.row.issued += quantity;
      else if (STOCK_ADJUST_TYPES.includes(m.type)) entry.row.adjustments += quantity;
      if (quantity >= 0) entry.row.added += quantity;
      else entry.row.removed += -quantity;
      entry.row.net += quantity;
      entry.row.movements += 1;
      entry.lastAfter = m.balanceAfter != null ? Number(m.balanceAfter) : null;
      rows.set(key, entry);
    }
    if (allProducts && locationId) {
      // Everything carried at this location that didn't move: the products tagged for its
      // operation (as the live stock view lists them) and every product held there
      // (a stock record at the location), whatever its tag. Opening = closing.
      const location = await prisma.location.findFirst({ where: { id: locationId, tenantId: tid }, select: { id: true, name: true, type: true } });
      if (location) {
        const held = await prisma.productStock.findMany({ where: { tenantId: tid, locationId: location.id }, select: { productId: true } });
        const carried = await prisma.product.findMany({
          where: { tenantId: tid, OR: [{ isActive: true, tags: { has: location.type } }, { id: { in: held.map((h) => h.productId) } }] },
          select: { id: true, name: true, sku: true, unit: true, unitCost: true, packSize: true, packLabel: true, category: { select: { name: true } } },
        });
        for (const p of carried) {
          const key = `${p.id}|${location.id}`;
          if (rows.has(key)) continue;
          const balance = lastBefore.get(key) ?? 0;
          rows.set(key, {
            row: {
              productId: p.id, name: p.name, sku: p.sku, category: p.category?.name ?? null, unit: p.unit, unitCost: Number(p.unitCost ?? 0),
              packSize: p.packSize == null ? null : Number(p.packSize), packLabel: p.packLabel,
              locationId: location.id, locationName: location.name,
              opening: 0, received: 0, issued: 0, adjustments: 0, added: 0, removed: 0, net: 0, closing: 0, reconciles: true, movements: 0,
            },
            firstBefore: balance,
            lastAfter: balance,
          });
        }
      }
    }
    const summary = [...rows.values()].map(({ row, firstBefore, lastAfter }) => {
      const opening = firstBefore ?? 0;
      const closing = lastAfter ?? round3(opening + row.net);
      return {
        ...row,
        opening: round3(opening), received: round3(row.received), issued: round3(row.issued), adjustments: round3(row.adjustments),
        added: round3(row.added), removed: round3(row.removed), net: round3(row.net), closing: round3(closing),
        // Closing stock at the product's current unit cost (packs priced per pack), as the live stock report values it.
        value: round2(stockValue(Math.max(0, closing), row.unitCost, row.packSize) ?? 0),
        reconciles: Math.abs(opening + row.net - closing) < 0.001,
      };
    }).sort((a, b) => a.name.localeCompare(b.name) || a.locationName.localeCompare(b.locationName));

    res.json({
      range: { period, start: start.toISOString(), end: end.toISOString() },
      cards: {
        products: new Set(summary.filter((r) => r.movements > 0).map((r) => r.productId)).size,
        listed: summary.length,
        stockValue: round2(summary.reduce((sum, r) => sum + r.value, 0)),
        locations: new Set(summary.map((r) => r.locationId)).size,
        movements: inPeriod.length,
        unreconciled: summary.filter((r) => !r.reconciles).length,
      },
      rows: summary,
      movements: inPeriod.map((m) => ({
        id: m.id, occurredAt: m.occurredAt.toISOString(), productName: m.product.name, sku: m.product.sku, unit: m.product.unit,
        packSize: m.product.packSize == null ? null : Number(m.product.packSize), packLabel: m.product.packLabel,
        locationName: m.location.name, type: m.type, quantity: Number(m.quantity),
        balanceAfter: m.balanceAfter == null ? null : Number(m.balanceAfter), note: m.note, by: m.employee ? fullName(m.employee) : null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

const round3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

// ============================================================================
// Assets Report - what the property owns and what it is worth (a snapshot of
// the register), plus what changed in the period: additions, purchases (capital
// invested, not expense), write-offs, count corrections, and data gaps.
// Book value = quantity x current unit value; period reconciliation values the
// movements at the asset's current value, so it is an estimate for old periods.
// ============================================================================

reportsRouter.get("/assets", async (req, res, next) => {
  try {
    const query = salesQuerySchema.safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid report filters", details: query.error.flatten() }); return; }
    const { period, date, from, to, locationId } = query.data;
    const tid = tenantId(req);
    const startHour = await businessDayStartHourFor(tid);
    const { start, end } = resolveSalesRange(period, date, from, to, startHour);
    const assetScope = locationId ? { locationId } : {};

    const [assets, movements, sinceStart, purchases, rooms] = await Promise.all([
      prisma.asset.findMany({
        where: { tenantId: tid, ...assetScope },
        include: {
          category: { select: { id: true, name: true } },
          location: { select: { id: true, name: true } },
          unitRef: { select: { name: true } },
          room: { select: { id: true, number: true, name: true, roomType: { select: { name: true } } } },
        },
      }),
      prisma.assetMovement.findMany({
        where: { tenantId: tid, occurredAt: { gte: start, lte: end }, asset: assetScope },
        include: {
          asset: { select: { id: true, assetNo: true, name: true, unitRef: { select: { name: true } }, unitCost: true, category: { select: { name: true } }, room: { select: { number: true } }, location: { select: { name: true } } } },
          paymentMethod: { select: { name: true } },
          employee: { select: { id: true, firstName: true, lastName: true } },
        },
        orderBy: { occurredAt: "desc" },
      }),
      prisma.assetMovement.groupBy({ by: ["assetId"], where: { tenantId: tid, occurredAt: { gte: start }, asset: assetScope }, _sum: { quantity: true } }),
      prisma.transaction.findMany({
        where: { tenantId: tid, source: "ASSET_PURCHASE", status: "COMPLETE", createdAt: { gte: start, lte: end }, ...(locationId ? { locationId } : {}) },
        include: { paymentMethod: { select: { name: true } } },
      }),
      prisma.room.findMany({ where: { tenantId: tid }, select: { id: true, number: true, name: true, roomType: { select: { name: true } } }, orderBy: { number: "asc" } }),
    ]);

    const value = (a: { quantity: unknown; unitCost: unknown }) => Number(a.quantity) * Number(a.unitCost ?? 0);
    const active = assets.filter((a) => a.isActive);
    const totalUnits = active.reduce((s, a) => s + Number(a.quantity), 0);
    const bookValue = active.reduce((s, a) => s + value(a), 0);
    const pct = (part: number, whole: number) => (whole > 0 ? round2((part / whole) * 100) : 0);

    // ---- where the value sits
    type Bucket = { key: string; name: string; assets: number; units: number; value: number };
    const bucketed = (keyOf: (a: (typeof active)[number]) => { key: string; name: string }) => {
      const map = new Map<string, Bucket>();
      for (const a of active) {
        const { key, name } = keyOf(a);
        const b = map.get(key) ?? { key, name, assets: 0, units: 0, value: 0 };
        b.assets += 1; b.units += Number(a.quantity); b.value += value(a);
        map.set(key, b);
      }
      return [...map.values()].map((b) => ({ ...b, units: round2(b.units), value: round2(b.value), percentOfValue: pct(b.value, bookValue) })).sort((a, b) => b.value - a.value);
    };
    const byCategory = bucketed((a) => ({ key: a.categoryId ?? "none", name: a.category?.name ?? "Uncategorised" }));
    const byPlacement = bucketed((a) => (a.roomId ? { key: "rooms", name: "In rooms" } : a.location ? { key: `loc:${a.location.id}`, name: a.location.name } : { key: "unassigned", name: "Not placed anywhere" }));

    // ---- rooms
    const roomMap = new Map<string, { roomId: string; roomNumber: string; roomName: string | null; roomType: string; assets: number; units: number; value: number }>();
    for (const a of active) {
      if (!a.room) continue;
      const r = roomMap.get(a.room.id) ?? { roomId: a.room.id, roomNumber: a.room.number, roomName: a.room.name, roomType: a.room.roomType.name, assets: 0, units: 0, value: 0 };
      r.assets += 1; r.units += Number(a.quantity); r.value += value(a);
      roomMap.set(a.room.id, r);
    }
    const roomRows = [...roomMap.values()].map((r) => ({ ...r, units: round2(r.units), value: round2(r.value) }));
    const roomsWithoutAssets = rooms.filter((r) => !roomMap.has(r.id)).map((r) => ({ roomId: r.id, roomNumber: r.number, roomName: r.name, roomType: r.roomType.name }));

    // ---- period activity
    const receipts = movements.filter((m) => m.type === "RECEIPT");
    const writeOffs = movements.filter((m) => m.type === "WRITE_OFF");
    const adjustments = movements.filter((m) => m.type === "ADJUSTMENT");
    const moveValue = (m: (typeof movements)[number]) => Math.abs(Number(m.quantity)) * Number(m.unitCost ?? m.asset.unitCost ?? 0);
    const recordedReceipts = receipts.filter((m) => !m.paymentMethodId);
    const unitsAdded = receipts.reduce((s, m) => s + Number(m.quantity), 0);
    const unitsWrittenOff = writeOffs.reduce((s, m) => s + Math.abs(Number(m.quantity)), 0);
    const adjustmentUnits = adjustments.reduce((s, m) => s + Number(m.quantity), 0);
    const valueAdded = receipts.reduce((s, m) => s + moveValue(m), 0);
    const valueWrittenOff = writeOffs.reduce((s, m) => s + moveValue(m), 0);
    const adjustmentValue = adjustments.reduce((s, m) => s + Number(m.quantity) * Number(m.unitCost ?? m.asset.unitCost ?? 0), 0);

    // ---- opening vs closing (units now, minus everything since the period began)
    const sinceByAsset = new Map(sinceStart.map((s) => [s.assetId, Number(s._sum.quantity ?? 0)]));
    let openingUnits = 0; let openingValue = 0;
    for (const a of active) {
      const opening = Number(a.quantity) - (sinceByAsset.get(a.id) ?? 0);
      openingUnits += opening; openingValue += opening * Number(a.unitCost ?? 0);
    }

    // ---- capital invested (purchases) - not an expense
    const capital = purchases.reduce((s, t) => s + Number(t.amount), 0);
    const methodMap = new Map<string, { name: string; count: number; total: number }>();
    for (const t of purchases) {
      const name = t.paymentMethod?.name ?? "Unknown";
      const m = methodMap.get(name) ?? { name, count: 0, total: 0 };
      m.count += 1; m.total += Number(t.amount); methodMap.set(name, m);
    }
    const capitalByMethod = [...methodMap.values()].map((m) => ({ ...m, total: round2(m.total), percentOfTotal: pct(m.total, capital) })).sort((a, b) => b.total - a.total);

    // ---- losses by category and who recorded what
    const lossMap = new Map<string, { name: string; units: number; value: number; events: number }>();
    for (const m of writeOffs) {
      const name = m.asset.category?.name ?? "Uncategorised";
      const l = lossMap.get(name) ?? { name, units: 0, value: 0, events: 0 };
      l.units += Math.abs(Number(m.quantity)); l.value += moveValue(m); l.events += 1; lossMap.set(name, l);
    }
    const lossesByCategory = [...lossMap.values()].map((l) => ({ ...l, units: round2(l.units), value: round2(l.value) })).sort((a, b) => b.value - a.value);
    const empMap = new Map<string, { employeeId: string; name: string; movements: number; added: number; writtenOff: number }>();
    for (const m of movements) {
      const key = m.employee?.id ?? "system";
      const e = empMap.get(key) ?? { employeeId: key, name: m.employee ? fullName(m.employee) : "System", movements: 0, added: 0, writtenOff: 0 };
      e.movements += 1;
      if (m.type === "RECEIPT") e.added += Number(m.quantity);
      if (m.type === "WRITE_OFF") e.writtenOff += Math.abs(Number(m.quantity));
      empMap.set(key, e);
    }
    const byEmployee = [...empMap.values()].sort((a, b) => b.movements - a.movements);

    // ---- the register itself: biggest holdings + things needing attention
    const row = (a: (typeof assets)[number]) => ({
      id: a.id, assetNo: a.assetNo, name: a.name, unit: a.unitRef.name, quantity: Number(a.quantity), unitCost: a.unitCost == null ? null : Number(a.unitCost), value: round2(value(a)),
      category: a.category?.name ?? null, placement: a.room ? `Room ${a.room.number}` : a.location?.name ?? null,
    });
    const topAssets = [...active].sort((a, b) => value(b) - value(a)).slice(0, 10).map(row);
    const noValue = active.filter((a) => Number(a.quantity) > 0 && !(Number(a.unitCost ?? 0) > 0));
    const noCategory = active.filter((a) => !a.categoryId);
    const notPlaced = active.filter((a) => !a.roomId && !a.locationId);
    const outOfStock = active.filter((a) => Number(a.quantity) <= 0);

    res.json({
      range: { period, start: start.toISOString(), end: end.toISOString() },
      cards: {
        assets: active.length, inactiveAssets: assets.length - active.length,
        totalUnits: round2(totalUnits), bookValue: round2(bookValue),
        roomAssets: active.filter((a) => a.roomId).length, roomsWithAssets: roomMap.size, roomsWithoutAssets: roomsWithoutAssets.length,
        unitsAdded: round2(unitsAdded), valueAdded: round2(valueAdded),
        unitsWrittenOff: round2(unitsWrittenOff), valueWrittenOff: round2(valueWrittenOff),
        capitalInvested: round2(capital), purchaseCount: purchases.length,
        recordedWithoutPurchase: round2(recordedReceipts.reduce((s, m) => s + moveValue(m), 0)),
        writeOffRate: pct(unitsWrittenOff, openingUnits + unitsAdded),
        movements: movements.length,
      },
      reconciliation: {
        openingUnits: round2(openingUnits), openingValue: round2(openingValue),
        added: round2(unitsAdded), addedValue: round2(valueAdded),
        writtenOff: round2(unitsWrittenOff), writtenOffValue: round2(valueWrittenOff),
        adjustments: round2(adjustmentUnits), adjustmentValue: round2(adjustmentValue),
        closingUnits: round2(totalUnits), closingValue: round2(bookValue),
      },
      byCategory, byPlacement,
      rooms: roomRows.sort((a, b) => b.value - a.value), roomsWithoutAssets,
      topAssets,
      attention: {
        counts: { noValue: noValue.length, noCategory: noCategory.length, notPlaced: notPlaced.length, outOfStock: outOfStock.length },
        noValue: noValue.slice(0, 50).map(row), noCategory: noCategory.slice(0, 50).map(row),
        notPlaced: notPlaced.slice(0, 50).map(row), outOfStock: outOfStock.slice(0, 50).map(row),
      },
      capitalByMethod, lossesByCategory, byEmployee,
      acquisitions: receipts.slice(0, 100).map((m) => ({
        id: m.id, occurredAt: m.occurredAt, assetNo: m.asset.assetNo, name: m.asset.name, quantity: Number(m.quantity), unit: m.asset.unitRef.name,
        unitCost: m.unitCost == null ? null : Number(m.unitCost), value: round2(moveValue(m)), how: m.paymentMethodId ? "Purchased" : "Recorded",
        paymentMethod: m.paymentMethod?.name ?? null, reference: m.reference, placement: m.asset.room ? `Room ${m.asset.room.number}` : m.asset.location?.name ?? null,
        by: m.employee ? fullName(m.employee) : null,
      })),
      writeOffs: writeOffs.slice(0, 100).map((m) => ({
        id: m.id, occurredAt: m.occurredAt, assetNo: m.asset.assetNo, name: m.asset.name, quantity: Math.abs(Number(m.quantity)), unit: m.asset.unitRef.name,
        value: round2(moveValue(m)), note: m.note, placement: m.asset.room ? `Room ${m.asset.room.number}` : m.asset.location?.name ?? null, by: m.employee ? fullName(m.employee) : null,
      })),
      adjustments: adjustments.slice(0, 100).map((m) => ({
        id: m.id, occurredAt: m.occurredAt, assetNo: m.asset.assetNo, name: m.asset.name, quantity: Number(m.quantity), unit: m.asset.unitRef.name,
        note: m.note, by: m.employee ? fullName(m.employee) : null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// Dashboard day - the owner's full picture of one business day, by location:
// what each selling location sold (every menu item, service and product, with
// totals, payment status and payment methods), reception's stays active that
// day with their money, new memberships, plus who owes money and the day's
// purchases. Sales use the sales report's rule: orders completed in the day.
// ============================================================================
reportsRouter.get("/dashboard-day", async (req, res, next) => {
  try {
    const query = z.object({ date: isoDate.optional() }).safeParse(req.query);
    if (!query.success) { res.status(400).json({ error: "Invalid date", details: query.error.flatten() }); return; }
    const tid = tenantId(req);
    const startHour = await businessDayStartHourFor(tid);
    const { start, end } = resolveSalesRange("day", query.data.date, undefined, undefined, startHour);

    const [tax, locations, orders, reservations, newMemberships, membershipPayments, debtors, purchases] = await Promise.all([
      taxSettingsFor(tid),
      prisma.location.findMany({
        where: { tenantId: tid, isActive: true },
        select: { id: true, name: true, type: true, canSellMenu: true, canSellServices: true, canSellProducts: true, canSellRooms: true },
        orderBy: { name: "asc" },
      }),
      prisma.posOrder.findMany({ where: { tenantId: tid, status: "COMPLETED", completedAt: { gte: start, lte: end } }, include: posOrderInclude }),
      // Every stay active in the day: arriving, in-house or departing.
      prisma.reservation.findMany({
        where: { tenantId: tid, status: { notIn: ["CANCELLED", "NO_SHOW"] }, checkIn: { lte: end }, checkOut: { gte: start } },
        include: {
          customer: { select: { firstName: true, lastName: true, phone: true } },
          room: { select: { number: true, roomType: { select: { name: true } } } },
          folio: { include: { lineItems: true, payments: true } },
        },
        orderBy: { checkIn: "asc" },
      }),
      prisma.membership.findMany({
        where: { tenantId: tid, createdAt: { gte: start, lte: end } },
        include: { customer: { select: { firstName: true, lastName: true, phone: true } }, payments: { select: { amount: true, status: true } } },
        orderBy: { createdAt: "asc" },
      }),
      prisma.membershipPayment.findMany({ where: { tenantId: tid, status: "PAID", createdAt: { gte: start, lte: end } }, select: { amount: true, locationId: true } }),
      prisma.customer.findMany({ where: { tenantId: tid, balance: { gt: 0 } }, select: { id: true, firstName: true, lastName: true, businessName: true, phone: true, balance: true }, orderBy: { balance: "desc" } }),
      prisma.purchase.findMany({
        where: { tenantId: tid, orderDate: { gte: start, lte: end } },
        select: { id: true, purchaseNo: true, status: true, paymentStatus: true, total: true, reference: true, supplier: { select: { name: true } }, location: { select: { name: true } } },
        orderBy: { orderDate: "asc" },
      }),
    ]);

    type ItemRow = { key: string; kind: "MENU" | "SERVICE" | "PRODUCT"; name: string; quantity: number; complimentaryQuantity: number; value: number };
    type Bucket = { orders: number; sales: number; paid: number; credit: number; roomBills: number; complimentary: number; methods: Map<string, number>; items: Map<string, ItemRow> };
    const buckets = new Map<string, Bucket>();
    const bucketFor = (key: string): Bucket => {
      const found = buckets.get(key);
      if (found) return found;
      const fresh: Bucket = { orders: 0, sales: 0, paid: 0, credit: 0, roomBills: 0, complimentary: 0, methods: new Map(), items: new Map() };
      buckets.set(key, fresh);
      return fresh;
    };
    for (const order of orders) {
      const fin = withFinancials(order, tax);
      const b = bucketFor(order.locationId ?? "none");
      const comp = order.saleType === "COMPLIMENTARY";
      b.orders += 1;
      if (comp) b.complimentary += fin.financials.complimentaryValue ?? 0;
      else {
        b.sales += fin.total;
        const paid = Math.min(fin.paid, fin.total);
        if (order.billedToRoomAt) b.roomBills += fin.total;
        else { b.paid += paid; b.credit += Math.max(0, fin.total - paid); }
      }
      for (const p of order.payments) b.methods.set(p.paymentMethod.name, (b.methods.get(p.paymentMethod.name) ?? 0) + Number(p.amount));
      order.items.forEach((item, index) => {
        const kind: ItemRow["kind"] = item.serviceId ? "SERVICE" : item.menuItemId ? "MENU" : "PRODUCT";
        const base = item.menuItem?.name ?? item.service?.name ?? item.product?.name ?? "Item";
        const variant = item.variant?.name ?? item.serviceVariant?.name ?? null;
        const name = variant ? `${base} (${variant})` : base;
        const key = `${kind}:${name}`;
        const row = b.items.get(key) ?? { key, kind, name, quantity: 0, complimentaryQuantity: 0, value: 0 };
        row.quantity += item.quantity;
        if (comp) row.complimentaryQuantity += item.quantity;
        else row.value += fin.financials.taxLineItems?.[index]?.gross ?? 0;
        b.items.set(key, row);
      });
    }

    const fallback = tax;
    const dayMs = 24 * 60 * 60 * 1000;
    const stays = reservations.map((r) => {
      const t = folioTotals(r.folio, fallback);
      const stage = r.checkIn >= start && r.checkIn <= end ? "ARRIVING" : r.checkOut >= start && r.checkOut <= end ? "DEPARTING" : "IN_HOUSE";
      return {
        id: r.id, reservationNo: r.reservationNo, locationId: r.locationId, status: r.status, stage,
        room: `${r.room.number} - ${r.room.roomType.name}`,
        guest: `${r.customer.firstName} ${r.customer.lastName ?? ""}`.trim(), phone: r.customer.phone,
        checkIn: r.checkIn.toISOString(), checkOut: r.checkOut.toISOString(),
        nights: Math.max(1, Math.round((r.checkOut.getTime() - r.checkIn.getTime()) / dayMs)),
        charges: round2(t.charges), paid: round2(t.paid), balance: round2(t.balance),
        paymentStatus: t.charges <= 0.01 ? "NO_CHARGES" : t.balance <= 0.01 ? "PAID" : t.paid > 0.01 ? "PARTIAL" : "UNPAID",
      };
    });
    // A stay with no location of its own goes under the first reception location.
    const receptionId = locations.find((l) => l.type === "RECEPTION")?.id ?? locations.find((l) => l.canSellRooms)?.id ?? null;
    const membershipRows = newMemberships.map((m) => ({
      id: m.id, locationId: m.locationId, member: `${m.customer.firstName} ${m.customer.lastName ?? ""}`.trim(), phone: m.customer.phone,
      plan: m.planName, price: round2(Number(m.planPrice)), startsAt: m.startsAt.toISOString(), endsAt: m.endsAt.toISOString(), status: m.status,
      paid: round2(m.payments.filter((p) => p.status === "PAID").reduce((s, p) => s + Number(p.amount), 0)),
    }));

    const noLocation = buckets.has("none") ? [{ id: "none", name: "No location", type: "OTHER", canSellMenu: true, canSellServices: true, canSellProducts: true, canSellRooms: false }] : [];
    const sections = [...locations, ...noLocation].map((loc) => {
      const b = buckets.get(loc.id);
      const locStays = stays.filter((s) => (s.locationId ?? receptionId) === loc.id);
      const locMemberships = membershipRows.filter((m) => m.locationId === loc.id);
      const membershipMoney = round2(membershipPayments.filter((p) => p.locationId === loc.id).reduce((s, p) => s + Number(p.amount), 0));
      return {
        locationId: loc.id, name: loc.name, type: String(loc.type),
        sells: { menu: loc.canSellMenu, services: loc.canSellServices, products: loc.canSellProducts, rooms: loc.canSellRooms },
        totals: {
          orders: b?.orders ?? 0, sales: round2(b?.sales ?? 0), paid: round2(b?.paid ?? 0), credit: round2(b?.credit ?? 0),
          roomBills: round2(b?.roomBills ?? 0), complimentary: round2(b?.complimentary ?? 0), membershipPayments: membershipMoney,
          roomCharges: round2(locStays.reduce((s, x) => s + x.charges, 0)), roomPaid: round2(locStays.reduce((s, x) => s + x.paid, 0)), roomBalance: round2(locStays.reduce((s, x) => s + x.balance, 0)),
        },
        paymentMethods: [...(b?.methods ?? new Map<string, number>())].map(([name, amount]) => ({ name, amount: round2(amount) })).sort((x, y) => y.amount - x.amount),
        items: [...(b?.items.values() ?? [])].map((i) => ({ ...i, value: round2(i.value) })).sort((x, y) => y.value - x.value || y.quantity - x.quantity),
        stays: locStays,
        memberships: locMemberships,
      };
    }).filter((s) => s.sells.menu || s.sells.services || s.sells.products || s.sells.rooms || s.totals.orders > 0 || s.stays.length > 0 || s.memberships.length > 0);

    const debtorRows = debtors.map((c) => ({ id: c.id, name: c.businessName || `${c.firstName} ${c.lastName ?? ""}`.trim(), phone: c.phone, balance: round2(Number(c.balance)) }));
    const livePurchases = purchases.filter((p) => p.status !== "CANCELLED");
    res.json({
      range: { start: start.toISOString(), end: end.toISOString() },
      locations: sections,
      credit: { count: debtorRows.length, total: round2(debtorRows.reduce((s, d) => s + d.balance, 0)), debtors: debtorRows.slice(0, 15) },
      purchases: {
        count: livePurchases.length,
        total: round2(livePurchases.reduce((s, p) => s + Number(p.total), 0)),
        rows: purchases.map((p) => ({ id: p.id, purchaseNo: p.purchaseNo, supplier: p.supplier?.name ?? "No supplier", location: p.location?.name ?? null, status: p.status, paymentStatus: p.paymentStatus, total: round2(Number(p.total)), reference: p.reference })),
      },
    });
  } catch (error) {
    next(error);
  }
});
