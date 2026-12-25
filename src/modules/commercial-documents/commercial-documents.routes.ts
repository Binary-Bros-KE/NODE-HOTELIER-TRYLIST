import { Router } from "express";
import { syncRoomBilledOrderPayments } from "../../lib/roomBilledOrders.js";
import { z } from "zod";

import { prisma } from "../../lib/prisma.js";
import { computeOrderFinancials } from "../../lib/orderTotals.js";
import { resolveEffectiveLocation } from "../../lib/location.js";
import { nextCommercialDocumentPaymentNo, nextCustomerNo, nextInvoiceNo, nextQuotationNo, nextTransactionNo } from "../../lib/sequence.js";
import { isSuperAdminUser, orderInclude, taxSettingsFor, withFinancials } from "../pos/pos.routes.js";
import { checkedPaymentReference } from "../../lib/paymentReferences.js";
import { logActivity } from "../../lib/activity.js";

const docTypes = ["QUOTATION", "INVOICE"] as const;
const docStatuses = ["DRAFT", "SENT", "ACCEPTED", "REJECTED", "EXPIRED", "CANCELLED", "CONVERTED", "ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE", "VOID"] as const;
const lineSources = ["CUSTOM", "ROOM", "ROOM_STAY", "FOLIO", "SERVICE", "SERVICE_MEMBERSHIP", "POS_ORDER"] as const;
const docSources = ["MANUAL", "QUOTATION", "HOTEL_STAY", "SERVICE_SALE", "RESTAURANT_ORDER"] as const;
const taxModes = ["INCLUSIVE", "EXCLUSIVE"] as const;
const taxTreatments = ["STANDARD", "ZERO_RATED", "EXEMPT"] as const;
const paymentKinds = ["DEPOSIT", "PAYMENT"] as const;

const optionalText = (max = 500) => z.string().trim().max(max).nullable().optional();
const docType = z.enum(docTypes);
const docStatus = z.enum(docStatuses);

const lineSchema = z.object({
  id: z.string().cuid().optional(),
  source: z.enum(lineSources).default("CUSTOM"),
  sourceRefId: optionalText(120),
  description: z.string().trim().min(1).max(500),
  details: optionalText(1000),
  quantity: z.coerce.number().positive().max(1_000_000).default(1),
  unitLabel: optionalText(60),
  unitPrice: z.coerce.number().min(0).max(100_000_000),
  discount: z.coerce.number().min(0).max(100_000_000).default(0),
  taxRate: z.coerce.number().min(0).max(100).default(16),
  taxMode: z.enum(taxModes).default("INCLUSIVE"),
  taxTreatment: z.enum(taxTreatments).default("STANDARD"),
});

const documentSchema = z.object({
  type: docType,
  status: docStatus.optional(),
  customerId: z.string().cuid().nullable().optional(),
  prospectName: optionalText(120),
  prospectPhone: optionalText(40),
  prospectEmail: optionalText(120),
  prospectAddress: optionalText(1000),
  locationId: z.string().cuid().nullable().optional(),
  title: optionalText(140),
  intro: optionalText(2000),
  expiresAt: z.coerce.date().nullable().optional(),
  dueAt: z.coerce.date().nullable().optional(),
  depositRequired: z.coerce.number().min(0).max(100_000_000).default(0),
  lines: z.array(lineSchema).min(1, "Add at least one line"),
});

const statusSchema = z.object({ status: docStatus });
const paymentSchema = z.object({
  kind: z.enum(paymentKinds).default("PAYMENT"),
  paymentMethodId: z.string().trim().min(1),
  amount: z.coerce.number().positive().max(100_000_000),
  reference: z.string().trim().max(120).nullable().optional(),
  note: optionalText(500),
  paidAt: z.coerce.date().optional(),
});
const sourceFolioSchema = z.object({
  reservationId: z.string().cuid().optional(),
  folioId: z.string().cuid().optional(),
  dueAt: z.coerce.date().nullable().optional(),
  title: optionalText(140),
  intro: optionalText(2000),
}).refine((value) => value.reservationId || value.folioId, { message: "Choose a stay to invoice" });
const sourceOrderSchema = z.object({
  orderId: z.string().cuid(),
  dueAt: z.coerce.date().nullable().optional(),
  title: optionalText(140),
  intro: optionalText(2000),
});
const sourceLinksQuery = z.object({
  source: z.enum(docSources),
  sourceRefId: z.string().trim().min(1),
});

const include = {
  customer: true,
  location: true,
  sourceDocument: { select: { id: true, documentNo: true, type: true, status: true } },
  convertedDocuments: { select: { id: true, documentNo: true, type: true, status: true } },
  lines: { orderBy: { sortOrder: "asc" as const } },
  payments: { include: { paymentMethod: { select: { id: true, name: true, requiresReference: true } } }, orderBy: { paidAt: "asc" as const } },
} as const;

type Tx = typeof prisma;

export const commercialDocumentsRouter = Router();

function tenantId(req: { tenantId?: string }) {
  if (!req.tenantId) throw new Error("Tenant context is required");
  return req.tenantId;
}

function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

async function taxDefaults(tid: string) {
  const profile = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: { taxRate: true, taxMode: true, taxTreatment: true } });
  return {
    taxRate: profile?.taxRate ?? 16,
    taxMode: profile?.taxMode ?? "INCLUSIVE",
    taxTreatment: profile?.taxTreatment ?? "STANDARD",
  } as const;
}

function computeLines(lines: z.infer<typeof lineSchema>[], fallback: Awaited<ReturnType<typeof taxDefaults>>) {
  const order = {
    discount: 0,
    items: lines.map((line) => ({
      quantity: line.quantity,
      unitPrice: Math.max(0, line.quantity * line.unitPrice - line.discount) / line.quantity,
      addons: [],
      taxRate: line.taxRate,
      taxMode: line.taxMode,
      taxTreatment: line.taxTreatment,
    })),
  };
  const financials = computeOrderFinancials(order, fallback);
  const computedLines = lines.map((line, index) => {
    const subtotal = round2(line.quantity * line.unitPrice);
    const effective = Math.max(0, subtotal - line.discount);
    const taxLine = financials.taxLineItems[index];
    return {
      ...line,
      lineSubtotal: subtotal,
      netAmount: taxLine?.net ?? effective,
      taxAmount: taxLine?.tax ?? 0,
      lineTotal: taxLine?.gross ?? effective,
      sortOrder: index,
    };
  });
  // The subtotal is the full charge, and the discount sits below it, the way
  // an invoice shows it: subtotal, less discount, net, tax, total. The
  // financials already give the right total and tax after line discounts.
  const computed = computedLines;
  const totals = {
    ...financials,
    subtotal: round2(computed.reduce((sum, line) => sum + line.lineSubtotal, 0)),
    discount: round2(computed.reduce((sum, line) => sum + line.discount, 0)),
    net: round2(financials.total - financials.taxAmount),
  };
  return { lines: computed, totals };
}

function customerLabel(customer: { firstName: string; lastName: string | null; businessName?: string | null }) {
  return customer.businessName || `${customer.firstName} ${customer.lastName ?? ""}`.trim();
}

function folioLineGross(line: { amount: unknown; quantity: unknown; taxRate?: any; taxMode?: any; taxTreatment?: any }, fallback: Awaited<ReturnType<typeof taxDefaults>>) {
  const result = computeOrderFinancials({
    discount: 0,
    items: [{
      quantity: Number(line.quantity) || 1,
      unitPrice: Number(line.amount) || 0,
      addons: [],
      taxRate: line.taxRate ?? null,
      taxMode: line.taxMode ?? null,
      taxTreatment: line.taxTreatment ?? null,
    }],
  }, fallback);
  return result.total;
}

const isCancelled = (status: string) => status === "CANCELLED" || status === "VOID";

function paymentSum(payments: { amount: unknown }[]) {
  return round2(payments.reduce((sum, payment) => sum + Number(payment.amount), 0));
}

function sourcePaymentKind(kind?: string | null): "DEPOSIT" | "PAYMENT" {
  return kind === "DEPOSIT" ? "DEPOSIT" : "PAYMENT";
}

function nextStatus(type: "QUOTATION" | "INVOICE", total: number, paid: number, dueAt: Date | null | undefined, current?: (typeof docStatuses)[number]): (typeof docStatuses)[number] {
  if (type === "QUOTATION") return current ?? "DRAFT";
  if (current === "VOID" || current === "CANCELLED" || current === "DRAFT") return current;
  if (paid >= total - 0.01) return "PAID";
  if (paid > 0.01) return "PARTIALLY_PAID";
  if (dueAt && dueAt < new Date()) return "OVERDUE";
  return current === "ISSUED" || current === "OVERDUE" ? current : "ISSUED";
}

async function syncTemporalStatuses(tid: string) {
  const now = new Date();
  await prisma.$transaction([
    prisma.commercialDocument.updateMany({
      where: {
        tenantId: tid,
        type: "INVOICE",
        status: { in: ["ISSUED", "PARTIALLY_PAID"] },
        balance: { gt: 0 },
        dueAt: { lt: now },
      },
      data: { status: "OVERDUE" },
    }),
    prisma.commercialDocument.updateMany({
      where: {
        tenantId: tid,
        type: "QUOTATION",
        status: { in: ["DRAFT", "SENT"] },
        expiresAt: { lt: now },
      },
      data: { status: "EXPIRED" },
    }),
  ]);
}

async function headerFooter(type: "QUOTATION" | "INVOICE", locationId: string | null | undefined) {
  if (!locationId) return { headerText: null, footerText: null };
  const location = await prisma.location.findUnique({ where: { id: locationId }, select: { invoiceHeader: true, invoiceFooter: true, quotationHeader: true, quotationFooter: true } });
  return type === "INVOICE"
    ? { headerText: location?.invoiceHeader ?? null, footerText: location?.invoiceFooter ?? null }
    : { headerText: location?.quotationHeader ?? null, footerText: location?.quotationFooter ?? null };
}

async function validateDocument(tid: string, userId: string | undefined, data: z.infer<typeof documentSchema>) {
  const customerId = data.customerId ?? null;
  if (data.type === "INVOICE" && !customerId) return { error: "Choose a customer before creating an invoice" } as const;
  if (data.type === "QUOTATION" && !customerId && !data.prospectName?.trim()) return { error: "Choose a customer or enter the prospect name" } as const;
  if (customerId) {
    const customer = await prisma.customer.findFirst({ where: { id: customerId, tenantId: tid, status: { not: "BLOCKED" } }, select: { id: true } });
    if (!customer) return { error: "Choose a valid customer" } as const;
  }
  if (data.type === "QUOTATION") {
    if (!data.locationId) return { location: null } as const;
    const location = await prisma.location.findFirst({ where: { id: data.locationId, tenantId: tid } });
    if (!location) return { error: "Choose a valid location" } as const;
    return { location } as const;
  }
  const resolved = await resolveEffectiveLocation(tid, userId, data.locationId ?? null);
  if ("error" in resolved) return resolved;
  return { location: resolved.location } as const;
}

async function refreshDocumentTotals(tx: Tx, documentId: string) {
  const doc = await tx.commercialDocument.findUniqueOrThrow({ where: { id: documentId }, include: { payments: true } });
  const paidAmount = round2(doc.payments.reduce((sum, p) => sum + Number(p.amount), 0));
  const balance = Math.max(0, round2(Number(doc.total) - paidAmount));
  const status = nextStatus(doc.type, Number(doc.total), paidAmount, doc.dueAt, doc.status);
  return tx.commercialDocument.update({
    where: { id: doc.id },
    data: { paidAmount, balance, status },
    include,
  });
}

/** A stay invoice takes its money from its folio: the folio's payments are
 * the invoice's payments, so paid, balance, status and the payments list
 * always agree with the stay, whichever side a payment was taken on. */
type StayClient = Pick<typeof prisma, "commercialDocument" | "commercialDocumentLine" | "folio" | "folioPayment">;

async function refreshStayInvoicePaid(client: StayClient, documentId: string) {
  const doc = await client.commercialDocument.findUnique({ where: { id: documentId } });
  if (!doc || doc.source !== "HOTEL_STAY" || !doc.sourceRefId) return;
  const sum = await client.folioPayment.aggregate({ where: { folioId: doc.sourceRefId }, _sum: { amount: true } });
  const paidAmount = round2(Number(sum._sum.amount ?? 0));
  const balance = Math.max(0, round2(Number(doc.total) - paidAmount));
  const status = nextStatus(doc.type, Number(doc.total), paidAmount, doc.dueAt, doc.status);
  await client.commercialDocument.update({ where: { id: doc.id }, data: { paidAmount, balance, status } });
}

/** Brings every active stay invoice of a folio up to date with its payments. Call inside
 * the transaction that records a folio payment, so the invoice is right the moment it's read. */
export async function syncStayInvoicesForFolio(client: StayClient, folioId: string) {
  const docs = await client.commercialDocument.findMany({ where: { source: "HOTEL_STAY", type: "INVOICE", sourceRefId: folioId, status: { notIn: ["CANCELLED", "VOID"] } }, select: { id: true } });
  if (docs.length === 0) return;
  const folio = await client.folio.findUnique({
    where: { id: folioId },
    include: { lineItems: { orderBy: { createdAt: "asc" } }, reservation: { include: { room: { include: { roomType: true } } } } },
  });
  if (!folio) return;
  const fallback = await taxDefaults(folio.tenantId);
  const computed = stayInvoiceLines(folio.reservation, folio, fallback);
  for (const d of docs) {
    await client.commercialDocumentLine.deleteMany({ where: { documentId: d.id } });
    await client.commercialDocumentLine.createMany({
      data: computed.lines.map((line) => ({ tenantId: folio.tenantId, documentId: d.id, source: line.source, sourceRefId: line.sourceRefId, description: line.description, details: line.details, quantity: line.quantity, unitLabel: line.unitLabel, unitPrice: line.unitPrice, discount: line.discount, taxRate: line.taxRate, taxMode: line.taxMode, taxTreatment: line.taxTreatment, lineSubtotal: line.lineSubtotal, netAmount: line.netAmount, taxAmount: line.taxAmount, lineTotal: line.lineTotal, sortOrder: line.sortOrder })),
    });
    await client.commercialDocument.update({
      where: { id: d.id },
      data: { subtotal: computed.totals.subtotal, discount: computed.totals.discount, net: computed.totals.net, taxAmount: computed.totals.taxAmount, total: computed.totals.total },
    });
    await refreshStayInvoicePaid(client, d.id);
  }
}

async function refreshStayInvoices(tid: string, documentId?: string) {
  const stay = await prisma.commercialDocument.findMany({
    where: { tenantId: tid, source: "HOTEL_STAY", type: "INVOICE", ...(documentId ? { id: documentId } : {}) },
    select: { id: true },
  });
  for (const d of stay) await refreshStayInvoicePaid(prisma, d.id);
}

/** Shows a stay invoice's payments from its folio, and says which stay it's for. */
async function presentStayDocuments<T extends { source: string; sourceRefId: string | null; payments: unknown[] }>(documents: T[]) {
  const folioIds = documents.filter((d) => d.source === "HOTEL_STAY" && d.sourceRefId).map((d) => d.sourceRefId as string);
  const folios = folioIds.length ? await prisma.folio.findMany({
    where: { id: { in: folioIds } },
    select: {
      id: true,
      folioNo: true,
      reservation: { select: { id: true, reservationNo: true, checkIn: true, checkOut: true, room: { select: { number: true } }, customer: { select: { firstName: true, lastName: true } } } },
      payments: { orderBy: { createdAt: "asc" }, include: { paymentMethod: { select: { id: true, name: true, requiresReference: true } } } },
    },
  }) : [];
  const byId = new Map(folios.map((f) => [f.id, f]));
  return documents.map((d) => {
    const folio = d.source === "HOTEL_STAY" && d.sourceRefId ? byId.get(d.sourceRefId) : undefined;
    if (!folio) return { ...d, linkedStay: null };
    const r = folio.reservation;
    return {
      ...d,
      payments: folio.payments.map((p) => ({
        id: p.id,
        paymentNo: folio.folioNo,
        kind: p.kind === "DEPOSIT" ? "DEPOSIT" : "PAYMENT",
        paymentMethodId: p.paymentMethodId,
        amount: p.amount,
        reference: p.reference,
        note: null,
        paidAt: p.createdAt,
        createdBy: p.createdBy,
        transactionId: null,
        paymentMethod: p.paymentMethod,
      })),
      linkedStay: {
        reservationId: r.id,
        reservationNo: r.reservationNo,
        roomNumber: r.room.number,
        folioNo: folio.folioNo,
        checkIn: r.checkIn,
        checkOut: r.checkOut,
        guestName: `${r.customer.firstName} ${r.customer.lastName ?? ""}`.trim(),
      },
    };
  });
}

type StayLine = { id: string; source: string; sourceRefId?: string | null; label: string; amount: unknown; quantity: unknown; taxRate: unknown; taxMode: "INCLUSIVE" | "EXCLUSIVE" | null; taxTreatment: "STANDARD" | "ZERO_RATED" | "EXEMPT" | null };
type StayReservation = { discountType: string | null; discountBasis: string; room: { number: string; roomType: { name: string } } };

/** The invoice lines and totals for a stay, from its folio. Used both when an
 * invoice is first made and whenever the folio changes, so they always match. */
export function stayInvoiceLines(reservation: StayReservation, folio: { lineItems: StayLine[] }, fallback: Awaited<ReturnType<typeof taxDefaults>>) {
  // A room discount is not a line of its own on the invoice: it comes off the
  // room charge it belongs to, so the subtotal shows the full charge and the
  // discount sits between subtotal and net, the way discounts always do.
  const discountLines = folio.lineItems.filter((line) => line.source === "DISCOUNT");
  const discountTotal = Math.abs(discountLines.reduce((sum, line) => sum + Number(line.amount) * Number(line.quantity), 0));
  // A B&B rate's breakfast line is part of the rate the terms apply to, so it shares the discount.
  const roomLines = folio.lineItems.filter((line) => line.source === "ROOM" || (line.source === "BREAKFAST" && Boolean(line.sourceRefId?.startsWith("RATE_BREAKFAST:"))));
  const roomSubtotal = roomLines.reduce((sum, line) => sum + Number(line.amount) * Number(line.quantity), 0);
  // Shares are worked out once, in order, so the last room line absorbs any
  // rounding and the shares always add up to exactly the discount given.
  const discountCap = Math.min(discountTotal, roomSubtotal);
  const roomShares: number[] = [];
  let allocated = 0;
  roomLines.forEach((line, index) => {
    const share = index === roomLines.length - 1
      ? round2(discountCap - allocated)
      : roomSubtotal > 0 ? round2(discountCap * (Number(line.amount) * Number(line.quantity)) / roomSubtotal) : 0;
    allocated += share;
    roomShares.push(share);
  });
  const discountReason = discountLines.map((line) => line.label.replace(/^Room discount — /, "")).join("; ");
  // A per-unit discount is a lower unit price: the room line shows the
  // discounted price and the list price it came from. Anything else is a
  // whole-stay discount, shown under the subtotal.
  const perUnitDiscount = reservation.discountType === "AMOUNT" && reservation.discountBasis === "PER_UNIT" && discountTotal > 0;
  const lines = folio.lineItems.filter((line) => line.source !== "DISCOUNT").map((line) => {
    const roomIndex = roomLines.indexOf(line);
    const quantity = Number(line.quantity) || 1;
    const listPrice = Number(line.amount) || 0;
    const unitOff = perUnitDiscount && roomIndex >= 0 ? roomShares[roomIndex] / quantity : 0;
    const unitPrice = perUnitDiscount && roomIndex >= 0 ? Math.max(0, round2(listPrice - unitOff)) : listPrice;
    const discount = !perUnitDiscount && roomIndex >= 0 ? roomShares[roomIndex] : 0;
    const roomDetail = `${reservation.room.number} - ${reservation.room.roomType.name}`;
    const detail = line.source !== "ROOM"
      ? null
      : perUnitDiscount
        ? `${roomDetail} · list price KSh ${listPrice.toLocaleString("en-KE")} per unit`
        : `${roomDetail}${discount > 0 && discountReason ? ` · discount ${discountReason}` : ""}`;
    return {
      source: line.source === "ROOM" ? "ROOM_STAY" as const : line.source === "SERVICE" ? "SERVICE" as const : line.source === "POS_ORDER" ? "POS_ORDER" as const : "FOLIO" as const,
      sourceRefId: line.id,
      description: line.label,
      details: detail,
      quantity,
      unitLabel: null,
      unitPrice,
      discount,
      taxRate: Number(line.taxRate ?? fallback.taxRate),
      taxMode: line.taxMode ?? fallback.taxMode,
      taxTreatment: line.taxTreatment ?? fallback.taxTreatment,
    };
  });
  return computeLines(lines, fallback);
}

commercialDocumentsRouter.get("/", async (req, res) => {
  const tid = tenantId(req);
  const query = z.object({
    type: docType.optional(),
    status: docStatus.optional(),
    search: z.string().trim().optional(),
  }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid query", details: query.error.flatten() }); return; }
  await syncTemporalStatuses(tid);
  const { type, status, search } = query.data;
  const where = {
    tenantId: tid,
    ...(type ? { type } : {}),
    ...(status ? { status } : {}),
    ...(search ? {
      OR: [
        { documentNo: { contains: search, mode: "insensitive" as const } },
        { prospectName: { contains: search, mode: "insensitive" as const } },
        { customer: { is: { OR: [
          { firstName: { contains: search, mode: "insensitive" as const } },
          { lastName: { contains: search, mode: "insensitive" as const } },
          { businessName: { contains: search, mode: "insensitive" as const } },
        ] } } },
      ],
    } : {}),
  };
  await refreshStayInvoices(tid);
  const documents = await presentStayDocuments(await prisma.commercialDocument.findMany({ where, include, orderBy: { createdAt: "desc" } }));
  // A cancelled document stays listed for the record but no longer counts towards the totals.
  const live = documents.filter((d) => !isCancelled(d.status));
  const summary = {
    total: documents.length,
    value: round2(live.reduce((sum, d) => sum + Number(d.total), 0)),
    paid: round2(live.reduce((sum, d) => sum + Number(d.paidAmount), 0)),
    balance: round2(live.reduce((sum, d) => sum + Number(d.balance), 0)),
    overdue: documents.filter((d) => d.status === "OVERDUE").length,
  };
  res.json({ documents, summary });
});

commercialDocumentsRouter.get("/options", async (req, res) => {
  const tid = tenantId(req);
  const [customers, locations, paymentMethods, tax, units] = await Promise.all([
    prisma.customer.findMany({ where: { tenantId: tid, status: { not: "BLOCKED" } }, orderBy: [{ firstName: "asc" }, { lastName: "asc" }] }),
    prisma.location.findMany({ where: { tenantId: tid, isActive: true }, orderBy: { name: "asc" } }),
    prisma.paymentMethod.findMany({ where: { tenantId: tid, isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    taxDefaults(tid),
    prisma.unitOfMeasure.findMany({ where: { tenantId: tid }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  res.json({ customers, locations, paymentMethods, tax, units });
});

commercialDocumentsRouter.get("/source-options", async (req, res) => {
  const tid = tenantId(req);
  const [fallback, roomTypes, services] = await Promise.all([
    taxDefaults(tid),
    prisma.roomType.findMany({
      where: { tenantId: tid, isActive: true },
      include: { priceUnit: true, rates: { include: { unit: true }, orderBy: { name: "asc" } } },
      orderBy: { name: "asc" },
    }),
    prisma.service.findMany({
      where: { tenantId: tid, isActive: true },
      include: { unit: true, variants: { where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] } },
      orderBy: { name: "asc" },
    }),
  ]);

  const roomRateLines = roomTypes.flatMap((roomType) => {
    const tax = {
      taxRate: roomType.taxRate ?? fallback.taxRate,
      taxMode: roomType.taxMode ?? fallback.taxMode,
      taxTreatment: roomType.taxTreatment ?? fallback.taxTreatment,
    };
    const base = Number(roomType.baseRate) > 0 ? [{
      id: roomType.id,
      kind: "room-type" as const,
      label: roomType.name,
      description: roomType.description,
      price: Number(roomType.baseRate),
      unitLabel: roomType.priceUnit?.name ?? "Night",
      source: "ROOM" as const,
      sourceRefId: roomType.id,
      ...tax,
    }] : [];
    return [...base, ...roomType.rates.map((rate) => ({
      id: rate.id,
      kind: "room-rate" as const,
      label: `${roomType.name} - ${rate.name}`,
      description: roomType.description,
      price: Number(rate.price),
      unitLabel: rate.unit?.name ?? roomType.priceUnit?.name ?? "Night",
      source: "ROOM" as const,
      sourceRefId: rate.id,
      ...tax,
    }))];
  });

  const serviceLines = services.flatMap((service) => {
    const tax = {
      taxRate: service.taxRate ?? fallback.taxRate,
      taxMode: service.taxMode ?? fallback.taxMode,
      taxTreatment: service.taxTreatment ?? fallback.taxTreatment,
    };
    const base = [{
      id: service.id,
      kind: "service" as const,
      label: service.name,
      description: service.description,
      price: Number(service.price),
      unitLabel: service.unit.name,
      source: "SERVICE" as const,
      sourceRefId: service.id,
      ...tax,
    }];
    return [...base, ...service.variants.map((variant) => ({
      id: variant.id,
      kind: "service-variant" as const,
      label: `${service.name} - ${variant.name}`,
      description: service.description,
      price: Number(variant.price),
      unitLabel: service.unit.name,
      source: "SERVICE" as const,
      sourceRefId: variant.id,
      ...tax,
    }))];
  });

  res.json({ roomRates: roomRateLines, services: serviceLines });
});

const sourceSearchSchema = z.object({
  kind: z.enum(["order", "folio"]),
  search: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().max(60).optional()),
  page: z.coerce.number().int().min(1).default(1),
});
const SOURCE_PAGE_SIZE = 25;

/** What an invoice can be generated from, searched across EVERY stay or completed
 * sale (not just the latest 100), newest first, a page at a time. Sales: an order
 * number matches exactly, a customer name/phone by text. Stays (only those still
 * owing, as before): reservation or folio number, customer, room. */
commercialDocumentsRouter.get("/source-search", async (req, res) => {
  const parsed = sourceSearchSchema.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: "Invalid search" }); return; }
  const tid = tenantId(req);
  const { kind, search: term, page } = parsed.data;
  const contains = (value: string) => ({ contains: value, mode: "insensitive" as const });

  if (kind === "order") {
    const where = {
      tenantId: tid, status: "COMPLETED" as const, customerId: { not: null }, billedToRoomAt: null, saleType: { not: "COMPLIMENTARY" as const },
      ...(term ? { OR: [
        ...(/^#?\d+$/.test(term) ? [{ orderNumber: Number(term.replace("#", "")) }] : []),
        { customer: { firstName: contains(term) } },
        { customer: { lastName: contains(term) } },
        { customer: { phone: { contains: term } } },
      ] } : {}),
    };
    const [total, rawOrders, tax] = await Promise.all([
      prisma.posOrder.count({ where }),
      prisma.posOrder.findMany({ where, include: orderInclude, orderBy: { orderNumber: "desc" }, skip: (page - 1) * SOURCE_PAGE_SIZE, take: SOURCE_PAGE_SIZE }),
      taxSettingsFor(tid),
    ]);
    const items = rawOrders.map((order) => withFinancials(order, tax)).map((order) => ({
      id: order.id,
      orderNumber: order.orderNumber,
      channel: order.channel,
      customerName: order.customer ? customerLabel(order.customer) : "Customer",
      locationName: order.location?.name ?? null,
      total: order.total,
      paid: order.paid,
      balance: Math.max(0, round2(order.total - order.paid)),
      createdAt: order.createdAt,
    }));
    res.json({ items, total, page, pageSize: SOURCE_PAGE_SIZE });
    return;
  }

  // Stays: what's owing is worked out from the folio's lines, so match first, then keep the unpaid ones.
  const fallback = await taxDefaults(tid);
  const reservations = await prisma.reservation.findMany({
    where: {
      tenantId: tid, folio: { isNot: null }, status: { in: ["CHECKED_IN", "CHECKED_OUT"] },
      ...(term ? { OR: [
        { reservationNo: contains(term) },
        { folio: { folioNo: contains(term) } },
        { room: { number: contains(term) } },
        { customer: { firstName: contains(term) } },
        { customer: { lastName: contains(term) } },
        { customer: { phone: { contains: term } } },
      ] } : {}),
    },
    include: {
      customer: true,
      room: { include: { roomType: true } },
      location: true,
      folio: { include: { lineItems: true, payments: { select: { amount: true } } } },
    },
    orderBy: { checkIn: "desc" },
  });
  const owing = reservations.flatMap((reservation) => {
    if (!reservation.folio) return [];
    const charges = round2(reservation.folio.lineItems.reduce((sum, line) => sum + folioLineGross(line, fallback), 0));
    const paid = paymentSum(reservation.folio.payments);
    const balance = Math.max(0, round2(charges - paid));
    if (balance <= 0.01) return [];
    return [{
      reservationId: reservation.id,
      folioId: reservation.folio.id,
      reservationNo: reservation.reservationNo,
      folioNo: reservation.folio.folioNo,
      customerName: customerLabel(reservation.customer),
      locationName: reservation.location?.name ?? null,
      roomLabel: `${reservation.room.number} - ${reservation.room.roomType.name}`,
      checkIn: reservation.checkIn,
      checkOut: reservation.checkOut,
      total: charges,
      paid,
      balance,
    }];
  });
  res.json({ items: owing.slice((page - 1) * SOURCE_PAGE_SIZE, page * SOURCE_PAGE_SIZE), total: owing.length, page, pageSize: SOURCE_PAGE_SIZE });
});

commercialDocumentsRouter.get("/source-links", async (req, res) => {
  const parsed = sourceLinksQuery.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: "Invalid source query", details: parsed.error.flatten() }); return; }
  const tid = tenantId(req);
  await syncTemporalStatuses(tid);
  await refreshStayInvoices(tid);
  const documents = await presentStayDocuments(await prisma.commercialDocument.findMany({
    where: { tenantId: tid, source: parsed.data.source, sourceRefId: parsed.data.sourceRefId },
    include,
    orderBy: { createdAt: "desc" },
  }));
  res.json({ documents });
});

commercialDocumentsRouter.post("/from-folio", async (req, res) => {
  const parsed = sourceFolioSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid stay source", details: parsed.error.flatten() }); return; }
  const tid = tenantId(req);
  const reservation = await prisma.reservation.findFirst({
    where: { tenantId: tid, ...(parsed.data.reservationId ? { id: parsed.data.reservationId } : { folio: { id: parsed.data.folioId } }) },
    include: {
      customer: true,
      room: { include: { roomType: true } },
      location: true,
      folio: { include: { lineItems: { orderBy: { createdAt: "asc" } }, payments: true } },
    },
  });
  if (!reservation?.folio) { res.status(404).json({ error: "Stay folio not found" }); return; }
  const folio = reservation.folio;
  const existing = await prisma.commercialDocument.findFirst({
    where: { tenantId: tid, type: "INVOICE", source: "HOTEL_STAY", sourceRefId: folio.id, status: { notIn: ["CANCELLED", "VOID"] } },
    select: { documentNo: true },
  });
  if (existing) { res.status(409).json({ error: `This stay already has invoice ${existing.documentNo}` }); return; }
  if (folio.lineItems.length === 0) { res.status(400).json({ error: "This stay has no charges to invoice" }); return; }

  const fallback = await taxDefaults(tid);
  const computed = stayInvoiceLines(reservation, folio, fallback);
  const docNo = await nextInvoiceNo(tid);
  const paymentNos = await Promise.all(folio.payments.map(() => nextCommercialDocumentPaymentNo(tid)));
  const text = await headerFooter("INVOICE", reservation.locationId);

  const document = await prisma.$transaction(async (tx) => {
    const created = await tx.commercialDocument.create({
      data: {
        tenantId: tid,
        documentNo: docNo,
        type: "INVOICE",
        status: "ISSUED",
        source: "HOTEL_STAY",
        sourceRefId: folio.id,
        customerId: reservation.customerId,
        locationId: reservation.locationId,
        title: parsed.data.title ?? `Stay invoice ${reservation.reservationNo}`,
        intro: parsed.data.intro ?? null,
        headerText: text.headerText,
        footerText: text.footerText,
        issuedAt: new Date(),
        dueAt: parsed.data.dueAt ?? folio.creditExpectedAt ?? null,
        subtotal: computed.totals.subtotal,
        discount: computed.totals.discount,
        net: computed.totals.net,
        taxAmount: computed.totals.taxAmount,
        total: computed.totals.total,
        balance: computed.totals.total,
        createdBy: req.userId,
        updatedBy: req.userId,
        lines: { create: computed.lines.map((line) => ({ tenantId: tid, source: line.source, sourceRefId: line.sourceRefId, description: line.description, details: line.details, quantity: line.quantity, unitLabel: line.unitLabel, unitPrice: line.unitPrice, discount: line.discount, taxRate: line.taxRate, taxMode: line.taxMode, taxTreatment: line.taxTreatment, lineSubtotal: line.lineSubtotal, netAmount: line.netAmount, taxAmount: line.taxAmount, lineTotal: line.lineTotal, sortOrder: line.sortOrder })) },
      },
    });
    for (const [index, payment] of folio.payments.entries()) {
      await tx.commercialDocumentPayment.create({
        data: {
          tenantId: tid,
          documentId: created.id,
          paymentNo: paymentNos[index],
          kind: sourcePaymentKind(payment.kind),
          paymentMethodId: payment.paymentMethodId,
          amount: payment.amount,
          reference: payment.reference,
          note: `Carried from folio ${folio.folioNo}`,
          paidAt: payment.createdAt,
          createdBy: req.userId,
        },
      });
    }
    return refreshDocumentTotals(tx as Tx, created.id);
  });
  res.status(201).json({ document });
});

commercialDocumentsRouter.post("/from-order", async (req, res) => {
  const parsed = sourceOrderSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid order source", details: parsed.error.flatten() }); return; }
  const tid = tenantId(req);
  const order = await prisma.posOrder.findFirst({ where: { id: parsed.data.orderId, tenantId: tid }, include: orderInclude });
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (order.status !== "COMPLETED") { res.status(400).json({ error: "Only completed orders can be invoiced" }); return; }
  if (order.billedToRoomAt) { res.status(409).json({ error: "This bill is charged to a room. Invoice the stay from its folio instead." }); return; }
  if (!order.customerId) { res.status(400).json({ error: "Attach a customer before generating an invoice" }); return; }
  const existing = await prisma.commercialDocument.findFirst({
    where: { tenantId: tid, type: "INVOICE", sourceRefId: order.id, source: { in: ["SERVICE_SALE", "RESTAURANT_ORDER"] }, status: { notIn: ["CANCELLED", "VOID"] } },
    select: { documentNo: true },
  });
  if (existing) { res.status(409).json({ error: `This order already has invoice ${existing.documentNo}` }); return; }

  const fallback = await taxDefaults(tid);
  const source = order.channel === "SERVICES" ? "SERVICE_SALE" : "RESTAURANT_ORDER";
  const lines = order.items.map((item) => {
    const addonPrice = item.addons.reduce((sum, addon) => sum + Number(addon.unitPrice) * Number(addon.quantity), 0);
    const baseName = item.menuItem?.name ?? item.product?.name ?? item.service?.name ?? "Sale item";
    const variantName = item.variant?.name ?? item.serviceVariant?.name ?? null;
    const addonNames = item.addons.map((addon) => `${addon.addon.name} x ${addon.quantity}`).join(", ");
    return {
      source: item.serviceId ? "SERVICE" as const : "POS_ORDER" as const,
      sourceRefId: item.id,
      description: variantName ? `${baseName} - ${variantName}` : baseName,
      details: addonNames || null,
      quantity: item.quantity,
      unitLabel: item.service?.unit?.name ?? item.product?.unit ?? null,
      unitPrice: Number(item.unitPrice) + addonPrice,
      discount: 0,
      taxRate: Number(item.taxRate ?? fallback.taxRate),
      taxMode: item.taxMode ?? fallback.taxMode,
      taxTreatment: item.taxTreatment ?? fallback.taxTreatment,
    };
  });
  if (lines.length === 0) { res.status(400).json({ error: "This order has no items to invoice" }); return; }
  const computed = computeLines(lines, fallback);
  const docNo = await nextInvoiceNo(tid);
  const paymentNos = await Promise.all(order.payments.map(() => nextCommercialDocumentPaymentNo(tid)));
  const text = await headerFooter("INVOICE", order.locationId);
  const document = await prisma.$transaction(async (tx) => {
    const created = await tx.commercialDocument.create({
      data: {
        tenantId: tid,
        documentNo: docNo,
        type: "INVOICE",
        status: "ISSUED",
        source,
        sourceRefId: order.id,
        customerId: order.customerId,
        locationId: order.locationId,
        title: parsed.data.title ?? `Order #${order.orderNumber}`,
        intro: parsed.data.intro ?? null,
        headerText: text.headerText,
        footerText: text.footerText,
        issuedAt: new Date(),
        dueAt: parsed.data.dueAt ?? null,
        subtotal: computed.totals.subtotal,
        discount: computed.totals.discount,
        net: computed.totals.net,
        taxAmount: computed.totals.taxAmount,
        total: computed.totals.total,
        balance: computed.totals.total,
        createdBy: req.userId,
        updatedBy: req.userId,
        lines: { create: computed.lines.map((line) => ({ tenantId: tid, source: line.source, sourceRefId: line.sourceRefId, description: line.description, details: line.details, quantity: line.quantity, unitLabel: line.unitLabel, unitPrice: line.unitPrice, discount: line.discount, taxRate: line.taxRate, taxMode: line.taxMode, taxTreatment: line.taxTreatment, lineSubtotal: line.lineSubtotal, netAmount: line.netAmount, taxAmount: line.taxAmount, lineTotal: line.lineTotal, sortOrder: line.sortOrder })) },
      },
    });
    for (const [index, payment] of order.payments.entries()) {
      await tx.commercialDocumentPayment.create({
        data: { tenantId: tid, documentId: created.id, paymentNo: paymentNos[index], kind: "PAYMENT", paymentMethodId: payment.paymentMethodId, amount: payment.amount, reference: payment.reference, note: `Carried from order #${order.orderNumber}`, paidAt: payment.createdAt, createdBy: req.userId },
      });
    }
    return refreshDocumentTotals(tx as Tx, created.id);
  });
  res.status(201).json({ document });
});

commercialDocumentsRouter.get("/:id", async (req, res) => {
  const tid = tenantId(req);
  await syncTemporalStatuses(tid);
  await refreshStayInvoices(tid, req.params.id);
  const document = await prisma.commercialDocument.findFirst({ where: { id: req.params.id, tenantId: tid }, include });
  if (!document) { res.status(404).json({ error: "Document not found" }); return; }
  res.json({ document: (await presentStayDocuments([document]))[0] });
});

commercialDocumentsRouter.post("/", async (req, res) => {
  const parsed = documentSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid document", details: parsed.error.flatten() }); return; }
  const tid = tenantId(req);
  const valid = await validateDocument(tid, req.userId, parsed.data);
  if ("error" in valid) { res.status(400).json({ error: valid.error }); return; }
  const fallback = await taxDefaults(tid);
  const computed = computeLines(parsed.data.lines, fallback);
  const docNo = parsed.data.type === "INVOICE" ? await nextInvoiceNo(tid) : await nextQuotationNo(tid);
  const locationId = valid.location?.id ?? null;
  const text = await headerFooter(parsed.data.type, locationId);
  const status = parsed.data.status ?? (parsed.data.type === "INVOICE" ? "DRAFT" : "DRAFT");
  const document = await prisma.commercialDocument.create({
    data: {
      tenantId: tid,
      documentNo: docNo,
      type: parsed.data.type,
      status,
      source: "MANUAL",
      customerId: parsed.data.customerId ?? null,
      prospectName: parsed.data.type === "QUOTATION" ? parsed.data.prospectName ?? null : null,
      prospectPhone: parsed.data.type === "QUOTATION" ? parsed.data.prospectPhone ?? null : null,
      prospectEmail: parsed.data.type === "QUOTATION" ? parsed.data.prospectEmail ?? null : null,
      prospectAddress: parsed.data.type === "QUOTATION" ? parsed.data.prospectAddress ?? null : null,
      locationId,
      title: parsed.data.title ?? null,
      intro: parsed.data.intro ?? null,
      expiresAt: parsed.data.expiresAt ?? null,
      dueAt: parsed.data.dueAt ?? null,
      depositRequired: parsed.data.type === "QUOTATION" ? parsed.data.depositRequired : 0,
      subtotal: computed.totals.subtotal,
      discount: computed.totals.discount,
      net: computed.totals.net,
      taxAmount: computed.totals.taxAmount,
      total: computed.totals.total,
      balance: computed.totals.total,
      headerText: text.headerText,
      footerText: text.footerText,
      createdBy: req.userId,
      updatedBy: req.userId,
      lines: {
        create: computed.lines.map((line) => ({
          tenantId: tid,
          source: line.source,
          sourceRefId: line.sourceRefId ?? null,
          description: line.description,
          details: line.details ?? null,
          quantity: line.quantity,
          unitLabel: line.unitLabel ?? null,
          unitPrice: line.unitPrice,
          discount: line.discount,
          taxRate: line.taxRate,
          taxMode: line.taxMode,
          taxTreatment: line.taxTreatment,
          lineSubtotal: line.lineSubtotal,
          netAmount: line.netAmount,
          taxAmount: line.taxAmount,
          lineTotal: line.lineTotal,
          sortOrder: line.sortOrder,
        })),
      },
    },
    include,
  });
  res.status(201).json({ document });
});

commercialDocumentsRouter.patch("/:id", async (req, res) => {
  const tid = tenantId(req);
  const current = await prisma.commercialDocument.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { payments: true } });
  if (!current) { res.status(404).json({ error: "Document not found" }); return; }
  if (!["DRAFT", "SENT", "ISSUED"].includes(current.status)) { res.status(409).json({ error: "Only draft/open documents can be edited" }); return; }
  if (current.source === "HOTEL_STAY") { res.status(409).json({ error: "This invoice follows its stay. Change the stay's charges, rooms, rates or guests and the invoice updates with it." }); return; }
  if (current.payments.length) { res.status(409).json({ error: "Documents with payments cannot be edited; void and reissue instead" }); return; }
  const parsed = documentSchema.partial({ type: true, lines: true }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid document", details: parsed.error.flatten() }); return; }
  const merged = { ...current, ...parsed.data, type: current.type, lines: parsed.data.lines ?? [] } as z.infer<typeof documentSchema>;
  if (!parsed.data.lines) { res.status(400).json({ error: "Send the full document lines when editing" }); return; }
  const valid = await validateDocument(tid, req.userId, merged);
  if ("error" in valid) { res.status(400).json({ error: valid.error }); return; }
  const fallback = await taxDefaults(tid);
  const computed = computeLines(parsed.data.lines, fallback);
  const locationId = valid.location?.id ?? null;
  const text = await headerFooter(current.type, locationId);
  const document = await prisma.$transaction(async (tx) => {
    await tx.commercialDocumentLine.deleteMany({ where: { documentId: current.id, tenantId: tid } });
    await tx.commercialDocument.update({
      where: { id: current.id },
      data: {
        customerId: parsed.data.customerId ?? null,
        prospectName: current.type === "QUOTATION" ? parsed.data.prospectName ?? null : null,
        prospectPhone: current.type === "QUOTATION" ? parsed.data.prospectPhone ?? null : null,
        prospectEmail: current.type === "QUOTATION" ? parsed.data.prospectEmail ?? null : null,
        prospectAddress: current.type === "QUOTATION" ? parsed.data.prospectAddress ?? null : null,
        locationId,
        title: parsed.data.title ?? null,
        intro: parsed.data.intro ?? null,
        expiresAt: parsed.data.expiresAt ?? null,
        dueAt: parsed.data.dueAt ?? null,
        depositRequired: current.type === "QUOTATION" ? parsed.data.depositRequired ?? 0 : 0,
        subtotal: computed.totals.subtotal,
        discount: computed.totals.discount,
        net: computed.totals.net,
        taxAmount: computed.totals.taxAmount,
        total: computed.totals.total,
        balance: computed.totals.total,
        headerText: text.headerText,
        footerText: text.footerText,
        updatedBy: req.userId,
        lines: { create: computed.lines.map((line) => ({ tenantId: tid, source: line.source, sourceRefId: line.sourceRefId ?? null, description: line.description, details: line.details ?? null, quantity: line.quantity, unitLabel: line.unitLabel ?? null, unitPrice: line.unitPrice, discount: line.discount, taxRate: line.taxRate, taxMode: line.taxMode, taxTreatment: line.taxTreatment, lineSubtotal: line.lineSubtotal, netAmount: line.netAmount, taxAmount: line.taxAmount, lineTotal: line.lineTotal, sortOrder: line.sortOrder })) },
      },
    });
    return tx.commercialDocument.findUniqueOrThrow({ where: { id: current.id }, include });
  });
  res.json({ document });
});

commercialDocumentsRouter.post("/:id/status", async (req, res) => {
  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid status", details: parsed.error.flatten() }); return; }
  const tid = tenantId(req);
  const current = await prisma.commercialDocument.findFirst({ where: { id: req.params.id, tenantId: tid } });
  if (!current) { res.status(404).json({ error: "Document not found" }); return; }
  if (isCancelled(parsed.data.status)) { res.status(400).json({ error: `Use Cancel to cancel this ${current.type.toLowerCase()} - it records who cancelled it and why` }); return; }
  if (isCancelled(current.status)) { res.status(409).json({ error: `This ${current.type.toLowerCase()} is cancelled` }); return; }
  const allowed = current.type === "QUOTATION"
    ? ["DRAFT", "SENT", "ACCEPTED", "REJECTED", "EXPIRED"]
    : ["DRAFT", "ISSUED"];
  if (!allowed.includes(parsed.data.status)) { res.status(400).json({ error: `That status is not valid for ${current.type.toLowerCase()}s` }); return; }
  const now = new Date();
  const document = await prisma.commercialDocument.update({
    where: { id: current.id },
    data: {
      status: parsed.data.status,
      issuedAt: ["SENT", "ISSUED"].includes(parsed.data.status) ? (current.issuedAt ?? now) : current.issuedAt,
      acceptedAt: parsed.data.status === "ACCEPTED" ? (current.acceptedAt ?? now) : current.acceptedAt,
      updatedBy: req.userId,
    },
    include,
  });
  res.json({ document });
});

const convertSchema = z.object({
  customerId: z.string().cuid().optional(),
  createCustomerFromProspect: z.boolean().optional(),
});

/** The customer an unlinked quotation is converted for. Either an existing customer is
 * picked, or one is created from the prospect's details (the phone number is required
 * for a customer, so a prospect without one can't be converted that way). */
async function customerForConversion(
  tid: string,
  quote: { prospectName: string | null; prospectPhone: string | null; prospectEmail: string | null; prospectAddress: string | null },
  options: { customerId?: string; createCustomerFromProspect?: boolean },
): Promise<{ customerId: string } | { error: string; status: number; code?: string }> {
  if (options.customerId) {
    const customer = await prisma.customer.findFirst({ where: { id: options.customerId, tenantId: tid, status: { not: "BLOCKED" } }, select: { id: true } });
    if (!customer) return { error: "Customer not found", status: 400 };
    return { customerId: customer.id };
  }
  if (options.createCustomerFromProspect) {
    const name = quote.prospectName?.trim();
    if (!name) return { error: "This quotation has no prospect name to create a customer from", status: 400 };
    const phone = quote.prospectPhone?.trim();
    if (!phone) return { error: "Add the prospect's phone number to the quotation, or choose an existing customer", status: 400 };
    const [firstName, ...rest] = name.split(/\s+/);
    const customer = await prisma.customer.create({
      data: {
        tenantId: tid,
        customerNo: await nextCustomerNo(tid),
        firstName,
        lastName: rest.join(" ") || null,
        phone,
        email: quote.prospectEmail?.trim() || null,
        address: quote.prospectAddress?.trim() || null,
      },
      select: { id: true },
    });
    return { customerId: customer.id };
  }
  return { error: "Attach a customer before converting this quotation to an invoice", status: 409, code: "CUSTOMER_REQUIRED" };
}

commercialDocumentsRouter.post("/:id/convert-to-invoice", async (req, res) => {
  const convertBody = convertSchema.safeParse(req.body ?? {});
  if (!convertBody.success) { res.status(400).json({ error: "Invalid conversion", details: convertBody.error.flatten() }); return; }
  const tid = tenantId(req);
  await syncTemporalStatuses(tid);
  const quote = await prisma.commercialDocument.findFirst({ where: { id: req.params.id, tenantId: tid, type: "QUOTATION" }, include });
  if (!quote) { res.status(404).json({ error: "Quotation not found" }); return; }
  if (quote.status !== "ACCEPTED") { res.status(409).json({ error: "Only accepted quotations can be converted to invoices" }); return; }
  if (!quote.customerId) {
    const attached = await customerForConversion(tid, quote, convertBody.data);
    if ("error" in attached) { res.status(attached.status).json({ error: attached.error, ...(attached.code ? { code: attached.code } : {}) }); return; }
    await prisma.commercialDocument.update({ where: { id: quote.id }, data: { customerId: attached.customerId } });
    quote.customerId = attached.customerId;
  }
  const existing = quote.convertedDocuments.find((d) => d.type === "INVOICE" && !isCancelled(d.status));
  if (existing) { res.status(409).json({ error: `Already converted to ${existing.documentNo}` }); return; }
  const invoiceNo = await nextInvoiceNo(tid);
  const invoice = await prisma.$transaction(async (tx) => {
    const created = await tx.commercialDocument.create({
      data: {
        tenantId: tid,
        documentNo: invoiceNo,
        type: "INVOICE",
        status: "ISSUED",
        source: "QUOTATION",
        sourceDocumentId: quote.id,
        customerId: quote.customerId,
        locationId: quote.locationId,
        title: quote.title,
        intro: quote.intro,
        headerText: quote.location?.invoiceHeader ?? null,
        footerText: quote.location?.invoiceFooter ?? null,
        issuedAt: new Date(),
        dueAt: quote.dueAt,
        subtotal: quote.subtotal,
        discount: quote.discount,
        net: quote.net,
        taxAmount: quote.taxAmount,
        total: quote.total,
        paidAmount: quote.paidAmount,
        balance: quote.balance,
        createdBy: req.userId,
        updatedBy: req.userId,
        lines: { create: quote.lines.map((l) => ({ tenantId: tid, source: l.source, sourceRefId: l.sourceRefId, description: l.description, details: l.details, quantity: l.quantity, unitLabel: l.unitLabel, unitPrice: l.unitPrice, discount: l.discount, taxRate: l.taxRate, taxMode: l.taxMode, taxTreatment: l.taxTreatment, lineSubtotal: l.lineSubtotal, netAmount: l.netAmount, taxAmount: l.taxAmount, lineTotal: l.lineTotal, sortOrder: l.sortOrder })) },
      },
    });
    await tx.commercialDocument.update({ where: { id: quote.id }, data: { status: "CONVERTED", updatedBy: req.userId } });
    for (const p of quote.payments) {
      await tx.commercialDocumentPayment.create({
        data: { tenantId: tid, documentId: created.id, paymentNo: await nextCommercialDocumentPaymentNo(tid), kind: "DEPOSIT", paymentMethodId: p.paymentMethodId, amount: p.amount, reference: p.reference, note: `Deposit carried from ${quote.documentNo}`, paidAt: p.paidAt, createdBy: req.userId },
      });
    }
    return refreshDocumentTotals(tx as Tx, created.id);
  });
  res.status(201).json({ document: invoice });
});

commercialDocumentsRouter.post("/:id/payments", async (req, res) => {
  const parsed = paymentSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid payment", details: parsed.error.flatten() }); return; }
  const tid = tenantId(req);
  await syncTemporalStatuses(tid);
  const document = await prisma.commercialDocument.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { customer: true } });
  if (!document) { res.status(404).json({ error: "Document not found" }); return; }
  if (["CANCELLED", "VOID", "REJECTED", "EXPIRED"].includes(document.status)) { res.status(409).json({ error: "This document cannot receive payments" }); return; }
  if (document.type === "INVOICE" && document.status === "DRAFT") { res.status(409).json({ error: "Issue this invoice before recording payment" }); return; }
  const method = await prisma.paymentMethod.findFirst({ where: { id: parsed.data.paymentMethodId, tenantId: tid, isActive: true } });
  if (!method) { res.status(400).json({ error: "Choose an active payment method" }); return; }
  const reference = await checkedPaymentReference(prisma, tid, method, parsed.data.reference);
  if (document.type === "INVOICE" && Number(document.balance) > 0 && parsed.data.amount > Number(document.balance) + 0.01) {
    res.status(400).json({ error: "Payment cannot exceed the invoice balance" }); return;
  }
  if (document.source === "HOTEL_STAY" && document.sourceRefId) {
    await refreshStayInvoicePaid(prisma, document.id);
    const fresh = await prisma.commercialDocument.findUniqueOrThrow({ where: { id: document.id } });
    if (parsed.data.amount > Number(fresh.balance) + 0.01) { res.status(400).json({ error: "Payment cannot exceed the invoice balance" }); return; }
    const isDeposit = parsed.data.kind === "DEPOSIT";
    const stayTransactionNo = await nextTransactionNo(tid);
    await prisma.$transaction(async (tx) => {
      const created = await tx.folioPayment.create({
        data: { tenantId: tid, folioId: document.sourceRefId!, kind: isDeposit ? "DEPOSIT" : "SETTLEMENT", paymentMethodId: method.id, amount: parsed.data.amount, reference: reference ?? null, createdBy: req.userId },
      });
      await syncRoomBilledOrderPayments(tx, document.sourceRefId!);
      await tx.transaction.create({
        data: {
          tenantId: tid,
          transactionNo: stayTransactionNo,
          direction: "IN",
          source: isDeposit ? "FOLIO_DEPOSIT" : "FOLIO_SETTLEMENT",
          amount: parsed.data.amount,
          paymentMethodId: method.id,
          reference: reference ?? null,
          customerId: document.customerId,
          locationId: document.locationId,
          employeeId: req.userId,
          description: `${document.documentNo} ${isDeposit ? "deposit" : "payment"} (stay)`,
          sourceRefId: created.id,
        },
      });
      await refreshStayInvoicePaid(tx as Tx, document.id);
    });
    const stayDocument = await prisma.commercialDocument.findUniqueOrThrow({ where: { id: document.id }, include });
    res.status(201).json({ document: (await presentStayDocuments([stayDocument]))[0] });
    return;
  }
  const paymentNo = await nextCommercialDocumentPaymentNo(tid);
  const transactionNo = await nextTransactionNo(tid);
  const updated = await prisma.$transaction(async (tx) => {
    const payment = await tx.commercialDocumentPayment.create({
      data: { tenantId: tid, documentId: document.id, paymentNo, kind: parsed.data.kind, paymentMethodId: method.id, amount: parsed.data.amount, reference: reference ?? null, note: parsed.data.note ?? null, paidAt: parsed.data.paidAt ?? new Date(), createdBy: req.userId },
    });
    const transaction = await tx.transaction.create({
      data: {
        tenantId: tid,
        transactionNo,
        direction: "IN",
        source: "COMMERCIAL_DOCUMENT_PAYMENT",
        amount: parsed.data.amount,
        paymentMethodId: method.id,
        reference: reference ?? null,
        customerId: document.customerId,
        locationId: document.locationId,
        employeeId: req.userId,
        description: `${document.documentNo} ${parsed.data.kind === "DEPOSIT" ? "deposit" : "payment"}`,
        sourceRefId: payment.id,
      },
    });
    await tx.commercialDocumentPayment.update({ where: { id: payment.id }, data: { transactionId: transaction.id } });
    return refreshDocumentTotals(tx as Tx, document.id);
  });
  res.status(201).json({ document: updated });
});

/**
 * Cancels an invoice or quotation (Super Admin only). Nothing is deleted: the document stays
 * in its register as CANCELLED, with who cancelled it, when and why. Money is handled as follows:
 *  - Payments recorded on the document itself (manual invoices, quotation
 *    deposits, payments taken on a converted invoice) have their transactions
 *    VOIDED, so they drop out of every report, cash-up and the payment-code
 *    check, and stay visible in Transactions as voided.
 *  - A stay invoice's payments are the folio's (FolioPayment + FOLIO_*
 *    transactions) and an order invoice's are the order's: those belong to the
 *    stay / sale, not the invoice, so they are left untouched, and the stay or
 *    order can be invoiced again.
 *  - An invoice converted from a quotation returns that quotation to ACCEPTED
 *    (the deposits it carried live on the quotation's own payments), so it can
 *    be converted again.
 *  - A converted quotation can't be cancelled while its invoice is live - the
 *    invoice shows its deposits.
 */
commercialDocumentsRouter.post("/:id/cancel", async (req, res) => {
  const parsed = z.object({ reason: z.string().trim().min(3, "Give a reason for cancelling").max(500) }).safeParse(req.body ?? {});
  if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Give a reason for cancelling" }); return; }
  const tid = tenantId(req);
  if (!(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "Only a Super Admin can cancel invoices and quotations" }); return; }
  const doc = await prisma.commercialDocument.findFirst({
    where: { id: req.params.id, tenantId: tid },
    include: {
      payments: { select: { transactionId: true } },
      convertedDocuments: { select: { documentNo: true, type: true, status: true } },
    },
  });
  if (!doc) { res.status(404).json({ error: "Document not found" }); return; }
  if (isCancelled(doc.status)) { res.status(409).json({ error: `${doc.documentNo} is already cancelled` }); return; }
  const invoice = doc.convertedDocuments.find((d) => d.type === "INVOICE" && !isCancelled(d.status));
  if (doc.type === "QUOTATION" && invoice) {
    res.status(409).json({ error: `This quotation was converted to invoice ${invoice.documentNo}. Cancel that invoice first.` });
    return;
  }
  const by = req.userId ? await prisma.employee.findFirst({ where: { id: req.userId, tenantId: tid }, select: { firstName: true, lastName: true } }) : null;

  const transactionIds = doc.payments.map((p) => p.transactionId).filter((id): id is string => Boolean(id));
  const result = await prisma.$transaction(async (tx) => {
    const transactions = transactionIds.length
      ? await tx.transaction.findMany({ where: { tenantId: tid, id: { in: transactionIds }, status: "COMPLETE" }, select: { id: true, description: true } })
      : [];
    for (const t of transactions) {
      await tx.transaction.update({
        where: { id: t.id },
        data: { status: "VOIDED", description: `${t.description ?? doc.documentNo} - voided: ${doc.documentNo} cancelled` },
      });
    }
    if (doc.type === "INVOICE" && doc.source === "QUOTATION" && doc.sourceDocumentId) {
      await tx.commercialDocument.updateMany({
        where: { id: doc.sourceDocumentId, tenantId: tid, status: "CONVERTED" },
        data: { status: "ACCEPTED", updatedBy: req.userId },
      });
    }
    await tx.commercialDocument.update({
      where: { id: doc.id },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        cancelledBy: req.userId ?? null,
        cancelledByName: by ? `${by.firstName} ${by.lastName ?? ""}`.trim() : null,
        cancelReason: parsed.data.reason,
        updatedBy: req.userId,
      },
    });
    const kind = doc.type === "INVOICE" ? "invoice" : "quotation";
    await logActivity(tx, req, {
      area: "DOCUMENTS", action: `${kind}.cancel`, target: { type: "CommercialDocument", id: doc.id, label: doc.documentNo }, locationId: doc.locationId, reason: parsed.data.reason,
      summary: `Cancelled ${kind} ${doc.documentNo} (KSh ${Number(doc.total).toLocaleString("en-KE", { maximumFractionDigits: 2 })})${transactions.length ? ` - ${transactions.length} payment${transactions.length === 1 ? "" : "s"} voided` : ""}`,
    });
    return { voidedPayments: transactions.length };
  });
  const document = await prisma.commercialDocument.findUniqueOrThrow({ where: { id: doc.id }, include });
  res.json({ document: (await presentStayDocuments([document]))[0], ...result });
});

// Deleting left no trace of the document or who removed it, so it's gone; an old screen still calling it is told why.
commercialDocumentsRouter.delete("/:id", (_req, res) => {
  res.status(405).json({ error: "Invoices and quotations can't be deleted. Cancel it instead - it stays on record." });
});
