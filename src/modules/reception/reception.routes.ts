import { syncStayInvoicesForFolio } from "../commercial-documents/commercial-documents.routes.js";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Prisma, ReservationActivityAction } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { assertCustomerRules, normalizeIdNumber } from "../../lib/customerRules.js";
import { syncRoomBilledOrderPayments } from "../../lib/roomBilledOrders.js";
import { allocateFolio, ROOM_POT } from "../../lib/folioAllocation.js";
import { requireModule, hasPermission } from "../../middleware/tenantContext.js";
import { nextCustomerNo, nextReservationNo, nextFolioNo, nextTransactionNo, nextGroupNo } from "../../lib/sequence.js";
import { resolveActorLocationWithHint } from "../../lib/location.js";
import { resolveRoomCharge, type RoomCharge, type TaxFallback } from "../../lib/roomCharge.js";
import { partialNoDefaults } from "../../lib/zod.js";
import { applyCustomerBalance, folioCreditOutstanding } from "../../lib/customerCredit.js";
import { createRoomTask } from "../../lib/housekeeping.js";
import { computeOrderFinancials } from "../../lib/orderTotals.js";
import { checkedPaymentReference } from "../../lib/paymentReferences.js";
import { nairobiParts } from "../../lib/shifts.js";
import { roomIsAvailable } from "../../lib/roomAvailability.js";
import { notify, roomBookingConfirmed } from "../../lib/websiteNotifications.js";
import { logActivity as writeActivity, changedFields, type ActivityChange } from "../../lib/activity.js";

export const receptionRouter = Router();

/** The location a folio's stay belongs to, so its money rows report under that location. */
async function folioLocationId(client: Pick<typeof prisma, "folio">, folioId: string): Promise<string | null> {
  const folio = await client.folio.findUnique({ where: { id: folioId }, select: { reservation: { select: { locationId: true } } } });
  return folio?.reservation.locationId ?? null;
}
receptionRouter.use(requireModule("RESERVATIONS"));

const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optionalText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().max(max).optional());

const RESERVATION_SOURCES = ["WALK_IN", "PHONE", "WEBSITE", "BOOKING_ENGINE", "TRAVEL_AGENT", "OTA", "CORPORATE", "OTHER"] as const;
const CANCELLATION_REASONS = ["CHANGED_MIND", "NO_SHOW", "FOUND_ALTERNATIVE", "DUPLICATE_BOOKING", "HOTEL_CANCELLED", "OTHER"] as const;
const MEAL_PLANS = ["ROOM_ONLY", "BED_AND_BREAKFAST", "HALF_BOARD", "FULL_BOARD"] as const;
// A stay sold under a rate takes that rate's meal plan (what the breakfast list reads),
// never a guess from the rate's name. A rate with none set counts as room only.
const rateMealPlan = (charge: { rateId: string | null; mealPlan: (typeof MEAL_PLANS)[number] | null }) => (charge.rateId ? { mealPlan: charge.mealPlan ?? "ROOM_ONLY" as const } : {});

const CUSTOMER_TYPES = ["PERSONAL", "BUSINESS"] as const;
// Personal fields apply to any guest; the business fields only matter when
// customerType is BUSINESS, but are accepted either way (same as the full
// Customers screen) so a personal guest can still carry a company on file.
const customerSchema = z.object({
  customerType: z.enum(CUSTOMER_TYPES).default("PERSONAL"),
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1).optional(),
  email: z.email().optional(),
  // Required only when the property says so - see lib/customerRules.
  phone: z.string().trim().max(30).default(""),
  idNumber: optionalText(40),
  businessName: optionalText(160),
  registrationNumber: optionalText(80),
  kraPin: optionalText(40),
  contactPerson: optionalText(120),
  billingPhone: optionalText(30),
  billingEmail: z.preprocess(blankToUndefined, z.email().optional()),
});

// How a room is sold. PAID is the default; COMPLIMENTARY gives the room free
// (its value stays on the folio, written off by a matching discount line). A
// discount is either a percentage of the room charges or a fixed amount off
// the whole stay.
const roomTermsFields = {
  roomSaleType: z.enum(["PAID", "COMPLIMENTARY"]).default("PAID"),
  complimentaryReason: optionalText(255),
  discountType: z.preprocess(blankToUndefined, z.enum(["PERCENT", "AMOUNT"]).optional()),
  discountValue: z.preprocess(blankToUndefined, z.coerce.number().min(0).default(0)),
  // Whether a fixed-amount discount comes off the whole stay or once per
  // unit (per person, per night) - only meaningful for AMOUNT.
  discountBasis: z.preprocess(blankToUndefined, z.enum(["TOTAL", "PER_UNIT"]).default("TOTAL")),
  discountReason: optionalText(255),
};
const roomTermsSchema = z.object(roomTermsFields).refine((v) => v.discountType !== "PERCENT" || v.discountValue <= 100, { message: "A percentage discount can't exceed 100%", path: ["discountValue"] });

const reservationCreateFields = z.object({
  customerId: z.string().cuid(),
  roomId: z.string().cuid(),
  source: z.enum(RESERVATION_SOURCES).default("WALK_IN"),
  bookingDate: z.coerce.date().optional(),
  checkIn: z.coerce.date(),
  checkOut: z.coerce.date(),
  adults: z.coerce.number().int().min(1).default(1),
  children: z.coerce.number().int().min(0).default(0),
  mealPlan: z.enum(MEAL_PLANS).default("ROOM_ONLY"),
  // Required (server-checked) when the room type is sold by rate variant.
  rateId: z.string().trim().min(1).optional(),
  // The rate's auto-calculated quantity (elapsed hours/days, or headcount)
  // is only ever a starting suggestion — this replaces it outright when set,
  // e.g. rounding a 4.3-hour stay to 4 or 5, or a headcount rate to the
  // actual number of attendees rather than just "adults".
  quantityOverride: z.coerce.number().positive().optional(),
  // Kids having breakfast every morning of the stay, billed at the kids' breakfast price (walk-in check-in only).
  kidsBreakfast: z.coerce.number().int().min(0).max(20).optional(),
  notes: optionalText(500),
  // Walk-ins submit CHECKED_IN directly to skip the Pending→Confirmed hop.
  status: z.enum(["PENDING", "CONFIRMED", "CHECKED_IN"]).default("PENDING"),
  ...roomTermsFields,
});
const reservationSchema = reservationCreateFields
  .refine((v) => v.checkOut > v.checkIn, { message: "Check-out must be after check-in", path: ["checkOut"] })
  .refine((v) => v.discountType !== "PERCENT" || v.discountValue <= 100, { message: "A percentage discount can't exceed 100%", path: ["discountValue"] });

const reservationUpdateSchema = z.object({
  customerId: z.string().cuid().optional(),
  roomId: z.string().cuid().optional(),
  source: z.enum(RESERVATION_SOURCES).optional(),
  bookingDate: z.coerce.date().optional(),
  checkIn: z.coerce.date().optional(),
  checkOut: z.coerce.date().optional(),
  adults: z.coerce.number().int().min(1).optional(),
  children: z.coerce.number().int().min(0).optional(),
  mealPlan: z.enum(MEAL_PLANS).optional(),
  // The rate the stay is sold at: required when the (new) room's type is sold by rate, null for a type without rates.
  rateId: z.string().trim().min(1).nullable().optional(),
  notes: optionalText(500),
});

const cancelSchema = z.object({ cancellationReason: z.enum(CANCELLATION_REASONS), cancellationNotes: optionalText(500) });
const checkInSchema = z.object({
  // An early arrival: the day the guest actually arrives (YYYY-MM-DD), earlier than the booked check-in.
  // The stay then starts that day and the extra nights are charged.
  arrivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  mealPlan: z.enum(MEAL_PLANS).optional(), rateId: z.string().trim().min(1).optional(), quantityOverride: z.coerce.number().positive().optional(), adults: z.coerce.number().int().min(1).optional(), children: z.coerce.number().int().min(0).optional(),
  // Kids having breakfast every morning of the stay, billed at the kids' breakfast price.
  kidsBreakfast: z.coerce.number().int().min(0).max(20).optional() }).default({});
const extendSchema = z.object({ checkOut: z.coerce.date(), quantityOverride: z.coerce.number().positive().optional() });
const shortenSchema = z.object({ checkOut: z.coerce.date() });
const roomChargeSchema = z.object({ roomId: z.string().cuid().optional(), rateId: z.string().trim().min(1).optional(), quantityOverride: z.coerce.number().positive().optional() }).default({});
const roomChangeSchema = z.object({
  roomId: z.string().cuid(),
  effectiveAt: z.coerce.date(),
  rateId: z.string().trim().min(1).optional(),
  quantityOverride: z.coerce.number().positive().optional(),
});
const optionalDate = z.preprocess(blankToUndefined, z.coerce.date().optional());
// What a checkout can carry beyond a payment: if a balance is left, why it's
// being left and when it's expected (checkout on credit).
const creditFields = { creditReason: optionalText(255), creditExpectedAt: optionalDate };
const guestSchema = z.object({ name: z.string().trim().min(1).max(120), idNumber: optionalText(40), notes: optionalText(255), extraChargeAmount: z.coerce.number().nonnegative().optional() });
const chargeSchema = z.object({
  source: z.enum(["SERVICE", "AD_HOC"]),
  label: z.string().trim().min(1).max(120).optional(),
  amount: z.coerce.number().nonnegative().optional(),
  quantity: z.coerce.number().int().min(1).default(1),
  sourceRefId: z.string().cuid().optional(),
}).refine((v) => v.source !== "AD_HOC" || (v.label && v.amount !== undefined), { message: "Ad-hoc charges need a label and amount", path: ["label"] })
  .refine((v) => v.source !== "SERVICE" || v.sourceRefId, { message: "Choose a service", path: ["sourceRefId"] });
const paymentSchema = z.object({ paymentMethodId: z.string().trim().min(1), amount: z.coerce.number().positive(), reference: optionalText(60) });

async function resolvePaymentMethod(tid: string, paymentMethodId: string, reference: string | undefined) {
  const method = await prisma.paymentMethod.findFirst({ where: { id: paymentMethodId, tenantId: tid, isActive: true } });
  if (!method) throw Object.assign(new Error("Choose a valid, active payment method"), { status: 400 });
  const cleanReference = await checkedPaymentReference(prisma, tid, method, reference);
  return { method, reference: cleanReference };
}

async function isSuperAdminUser(tid: string, userId: string | undefined) {
  if (!userId) return false;
  const employee = await prisma.employee.findFirst({ where: { id: userId, tenantId: tid, status: "ACTIVE" }, select: { role: { select: { name: true } } } });
  return employee?.role?.name === "Super Admin";
}

function tenantId(req: { tenantId?: string }): string { if (!req.tenantId) throw new Error("Tenant context is required"); return req.tenantId; }

/** The tenant's tax defaults, for resolving a room/service's own null tax
 * fields at charge time (same convention as POS's taxSettingsFor). */
async function taxDefaults(tid: string): Promise<TaxFallback> {
  const profile = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: { taxRate: true, taxMode: true, taxTreatment: true } });
  return profile ?? null;
}
function invalid(res: { status: (code: number) => { json: (value: unknown) => unknown } }, label: string, details: unknown) { return res.status(400).json({ error: `Invalid ${label}`, details }); }

type ActorContext = { locationId: string | null; performedBy: string | undefined; name: string; ip?: string };

// Best-effort "who/where" for the activity log — an employee's fixed
// location (RECEP1 -> RECEPTION, etc.) when known, null otherwise. Never
// blocks the action: forcing every receptionist to pick a location on every
// click would be new friction nobody asked for, unlike POS where a sale's
// location is load-bearing for stock/sales logic.
async function resolveActor(tid: string, req: { userId?: string; ip?: string; header?: (name: string) => string | undefined }): Promise<ActorContext> {
  if (!req.userId) return { locationId: null, performedBy: undefined, name: "System", ip: req.ip };
  const employee = await prisma.employee.findFirst({ where: { id: req.userId, tenantId: tid }, select: { firstName: true, lastName: true } });
  if (!employee) return { locationId: null, performedBy: req.userId, name: "System", ip: req.ip };
  return { locationId: await resolveActorLocationWithHint(tid, req.userId, req.header?.("x-location-id") || undefined), performedBy: req.userId, name: `${employee.firstName} ${employee.lastName}`, ip: req.ip };
}

// Stay actions that change someone's booking or bill also go to the Activity Log; the
// routine desk work (booking, checking in, taking a deposit) stays in the stay's own history.
const LOGGED_STAY_ACTIONS: ReservationActivityAction[] = ["UPDATED", "CANCELLED", "NO_SHOW", "EXTENDED", "CHARGE_REMOVED", "GUEST_REMOVED", "ROOM_TERMS_CHANGED", "ROOM_CHARGE_CHANGED", "ROOM_CHANGED", "CREDIT_PAYMENT"];
type StayLogExtra = { reason?: string | null; changes?: ActivityChange[]; alwaysLog?: boolean };

async function logActivity(
  tx: Prisma.TransactionClient,
  tid: string,
  reservationId: string,
  action: ReservationActivityAction,
  label: string,
  actor: ActorContext,
  extra: StayLogExtra = {},
) {
  await tx.reservationActivity.create({
    data: { tenantId: tid, reservationId, action, summary: `${label} by ${actor.name}`, performedBy: actor.performedBy, locationId: actor.locationId },
  });
  if (!extra.alwaysLog && !LOGGED_STAY_ACTIONS.includes(action)) return;
  const stay = await tx.reservation.findUnique({ where: { id: reservationId }, select: { reservationNo: true, room: { select: { number: true } }, customer: { select: { firstName: true, lastName: true } } } });
  const who = stay ? `${stay.customer.firstName} ${stay.customer.lastName ?? ""}`.trim() : null;
  await writeActivity(tx, { tenantId: tid, userId: actor.performedBy, ip: actor.ip }, {
    area: "STAYS", action: `stay.${action.toLowerCase()}`, target: { type: "Reservation", id: reservationId, label: stay?.reservationNo ?? null }, locationId: actor.locationId,
    summary: `${stay?.reservationNo ?? "Stay"}${who ? ` (${who}${stay?.room ? `, room ${stay.room.number}` : ""})` : ""}: ${label}`,
    reason: extra.reason ?? null, changes: extra.changes,
  });
}

const STAY_FIELDS = { agreedPrice: "Agreed price", checkIn: "Check-in", checkOut: "Check-out", roomId: "Room", customerId: "Guest", adults: "Adults", children: "Children", mealPlan: "Meal plan", source: "Source", bookingDate: "Booking date", notes: "Notes", rateName: "Rate" } as const;
const TERMS_FIELDS = { roomSaleType: "Room sale", complimentaryReason: "Complimentary reason", discountType: "Discount type", discountValue: "Discount", discountBasis: "Discount applies to", discountReason: "Discount reason" } as const;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
function paymentStatusFor(paid: number, total: number): "UNPAID" | "PARTIAL" | "PAID" {
  if (paid >= total - 0.01) return "PAID";
  return paid > 0.01 ? "PARTIAL" : "UNPAID";
}
function sameNairobiDay(a: Date, b: Date) {
  const x = nairobiParts(a);
  const y = nairobiParts(b);
  return x.year === y.year && x.month === y.month && x.day === y.day;
}

/** Terms as stored: complimentary ignores any discount, a paid room ignores
 * the complimentary reason, and a zero discount is no discount. */
function normalizeTerms(t: { roomSaleType: "PAID" | "COMPLIMENTARY"; complimentaryReason?: string; discountType?: "PERCENT" | "AMOUNT"; discountValue: number; discountBasis?: "TOTAL" | "PER_UNIT"; discountReason?: string }) {
  if (t.roomSaleType === "COMPLIMENTARY") {
    return { roomSaleType: "COMPLIMENTARY" as const, complimentaryReason: t.complimentaryReason ?? null, discountType: null, discountValue: 0, discountBasis: "TOTAL" as const, discountReason: null };
  }
  const discounted = Boolean(t.discountType) && t.discountValue > 0;
  return {
    roomSaleType: "PAID" as const,
    complimentaryReason: null,
    discountType: discounted ? t.discountType! : null,
    discountValue: discounted ? t.discountValue : 0,
    discountBasis: discounted ? (t.discountBasis ?? "TOTAL") : "TOTAL" as const,
    discountReason: discounted ? t.discountReason ?? null : null,
  };
}

const ROOM_ADJUSTMENT_REFS = ["ROOM_DISCOUNT", "ROOM_COMPLIMENTARY"];

// A B&B rate's breakfast share sits on its own line beside the room line it came from
// (sourceRefId RATE_BREAKFAST:<room line id>): same nights, same date, restaurant revenue.
const RATE_BREAKFAST = "RATE_BREAKFAST:";
const isRateBreakfast = (line: { source: string; sourceRefId: string | null }) => line.source === "BREAKFAST" && Boolean(line.sourceRefId?.startsWith(RATE_BREAKFAST));

/** Posts a room charge: the room line, plus the rate's breakfast line when it has one. */
async function addRoomLine(
  tx: Prisma.TransactionClient,
  charge: RoomCharge,
  line: { tenantId: string; folioId: string; label: string; quantity: number; createdBy: string | undefined; sourceRefId?: string; createdAt?: Date },
) {
  const tax = { taxRate: charge.taxRate, taxMode: charge.taxMode, taxTreatment: charge.taxTreatment };
  const room = await tx.folioLineItem.create({ data: { ...line, source: "ROOM", amount: charge.amount, ...tax } });
  if (charge.breakfast) {
    await tx.folioLineItem.create({
      data: {
        tenantId: line.tenantId, folioId: line.folioId, source: "BREAKFAST", label: charge.breakfast.label, amount: charge.breakfast.amount, quantity: line.quantity, ...tax,
        sourceRefId: `${RATE_BREAKFAST}${room.id}`, revenueLocationId: charge.breakfast.locationId, createdAt: line.createdAt, createdBy: line.createdBy,
      },
    });
  }
  return room;
}

/** Removes the breakfast lines that came with these room lines. */
async function dropRateBreakfast(tx: Prisma.TransactionClient, folioId: string, roomLineIds?: string[]) {
  await tx.folioLineItem.deleteMany({
    where: { folioId, source: "BREAKFAST", ...(roomLineIds ? { sourceRefId: { in: roomLineIds.map((id) => `${RATE_BREAKFAST}${id}`) } } : { sourceRefId: { startsWith: RATE_BREAKFAST } }) },
  });
}

/** Recomputes the single write-off line for a stay's room charges from the
 * reservation's terms: a complimentary room is written off in full, a
 * discount takes a percentage (or a fixed amount) off. Idempotent — it
 * replaces its own previous line, so it can run after check-in, an
 * extension, or an edit of the terms without stacking. */
async function syncRoomAdjustment(tx: Prisma.TransactionClient, tid: string, reservationId: string, by: string | undefined) {
  await applyRoomAdjustment(tx, tid, reservationId, by);
  const reservation = await tx.reservation.findUnique({ where: { id: reservationId }, select: { folio: { select: { id: true } } } });
  if (reservation?.folio) await syncStayInvoicesForFolio(tx, reservation.folio.id);
}

type RoomTerms = Pick<Prisma.ReservationGetPayload<{}>, "roomSaleType" | "discountType" | "discountValue" | "discountBasis">;

/** What the room's terms take off its room total: all of it when complimentary, else the discount. */
function roomTermsOff(terms: RoomTerms, roomTotal: number, units: number) {
  if (roomTotal <= 0) return 0;
  if (terms.roomSaleType === "COMPLIMENTARY") return roomTotal;
  const value = Number(terms.discountValue);
  if (!terms.discountType || !(value > 0)) return 0;
  const perUnit = terms.discountType === "AMOUNT" && terms.discountBasis === "PER_UNIT";
  return terms.discountType === "PERCENT" ? round2(roomTotal * Math.min(value, 100) / 100) : Math.min(round2(perUnit ? value * units : value), roomTotal);
}

/** Before check-in the folio carries no room charge yet, so what's still owed is the stay as
 * booked: its room charge (rate x nights, or the unit it's sold by), less its discount or
 * complimentary terms, plus anything already on the folio, less what's been paid. Caps a
 * deposit taken ahead of arrival. */
async function expectedStayBalance(
  db: Prisma.TransactionClient | typeof prisma,
  reservation: RoomTerms & { room: Parameters<typeof resolveRoomCharge>[1]; rateId: string | null; agreedPrice?: Prisma.Decimal | number | null; mealPlan: string | null; adults: number; children: number; checkIn: Date; checkOut: Date },
  folio: { lineItems: FolioLineForTax[]; payments: { amount: unknown }[] },
  tax: TaxFallback | undefined,
) {
  const charge = await resolveRoomCharge(db, reservation.room, { rateId: reservation.rateId, mealPlan: reservation.rateId ? undefined : reservation.mealPlan, headcount: reservation.adults + reservation.children, agreedPrice: reservation.agreedPrice }, reservation.checkIn, reservation.checkOut, tax);
  const roomTax = { taxRate: charge.taxRate, taxMode: charge.taxMode, taxTreatment: charge.taxTreatment };
  const breakfast = charge.breakfast?.amount ?? 0;
  const off = roomTermsOff(reservation, round2((charge.amount + breakfast) * charge.quantity), charge.quantity);
  const lines: FolioLineForTax[] = [
    ...folio.lineItems,
    { amount: charge.amount, quantity: charge.quantity, ...roomTax },
    ...(breakfast > 0 ? [{ amount: breakfast, quantity: charge.quantity, ...roomTax }] : []),
    ...(off > 0 ? [{ amount: -off, quantity: 1, ...roomTax }] : []),
  ];
  return folioTotals({ lineItems: lines, payments: folio.payments }, tax).balance;
}

async function applyRoomAdjustment(tx: Prisma.TransactionClient, tid: string, reservationId: string, by: string | undefined) {
  const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId }, include: { room: true, folio: { include: { lineItems: true } } } });
  if (!reservation.folio) return;
  const roomLines = reservation.folio.lineItems.filter((l) => l.source === "ROOM");
  // The terms apply to the rate as sold, so a B&B rate's breakfast share counts too.
  const rateLines = [...roomLines, ...reservation.folio.lineItems.filter(isRateBreakfast)];
  const roomTotal = round2(rateLines.reduce((sum, l) => sum + Number(l.amount) * Number(l.quantity), 0));
  const units = roomLines.reduce((sum, l) => sum + Number(l.quantity), 0);
  // The write-off is netted at the same tax settings as the room charges it
  // offsets (they're all the same room/type in the near-universal case), so
  // folioTotals' per-line tax math cancels the discounted share correctly
  // instead of treating it as its own separately-taxed line.
  const roomTax = roomLines[0];
  let off = 0;
  let label = "";
  let ref = "ROOM_DISCOUNT";
  if (roomTotal > 0) {
    if (reservation.roomSaleType === "COMPLIMENTARY") {
      off = roomTermsOff(reservation, roomTotal, units);
      ref = "ROOM_COMPLIMENTARY";
      label = `Complimentary room ${reservation.room.number}${reservation.complimentaryReason ? ` — ${reservation.complimentaryReason}` : ""}`;
    } else if (reservation.discountType && Number(reservation.discountValue) > 0) {
      const value = Number(reservation.discountValue);
      const perUnit = reservation.discountType === "AMOUNT" && reservation.discountBasis === "PER_UNIT";
      off = roomTermsOff(reservation, roomTotal, units);
      const amountText = `KSh ${value.toLocaleString("en-KE")}${perUnit ? " per unit" : ""}`;
      label = `Room discount — ${reservation.discountType === "PERCENT" ? `${value}%` : amountText}${reservation.discountReason ? ` (${reservation.discountReason})` : ""}`;
    }
  }
  // Posted as the change from what the folio already carries, on the day the
  // change happens. Rewriting the whole discount would date the entire stay's
  // write-off to today and make a complimentary extension look like a negative sale.
  const existing = await tx.folioLineItem.findMany({ where: { folioId: reservation.folio.id, source: "DISCOUNT", sourceRefId: { in: ROOM_ADJUSTMENT_REFS } }, select: { amount: true, quantity: true } });
  const currentOff = round2(-existing.reduce((sum, l) => sum + Number(l.amount) * Number(l.quantity), 0));
  const delta = round2(off - currentOff);
  if (Math.abs(delta) < 0.01 || !roomTax) return;
  await tx.folioLineItem.create({
    data: {
      tenantId: tid, folioId: reservation.folio.id, source: "DISCOUNT", label: off > 0 ? label : "Room discount adjusted", amount: -delta, quantity: 1, sourceRefId: ref, createdBy: by,
      taxRate: roomTax.taxRate, taxMode: roomTax.taxMode, taxTreatment: roomTax.taxTreatment,
    },
  });
}

/** Adds each settled stay's outstanding credit to its folio, for display. */
async function withCreditOutstanding<T extends { folio: { id: string; creditAmount: unknown } | null }>(tid: string, reservations: T[]) {
  const ids = reservations.flatMap((r) => (r.folio && Number(r.folio.creditAmount) > 0 ? [r.folio.id] : []));
  const outstanding = await folioCreditOutstanding(prisma, tid, ids);
  return reservations.map((r) => (r.folio ? { ...r, folio: { ...r.folio, creditOutstanding: outstanding.get(r.folio.id) ?? 0 } } : r));
}

/** A booking not checked in yet carries no room charge, so its folio balance reads 0. The lists
 * show what the guest will still have to pay instead: the stay as booked, less any deposit
 * (expectedBalance; null once checked in, or when it can't be priced). */
async function withExpectedBalance<T extends Parameters<typeof expectedStayBalance>[1] & { status: string; folio: { lineItems: FolioLineForTax[]; payments: { amount: unknown }[] } | null }>(tid: string, reservations: T[]) {
  if (!reservations.some((r) => r.status === "PENDING" || r.status === "CONFIRMED")) return reservations.map((r) => ({ ...r, expectedBalance: null as number | null }));
  const tax = await taxDefaults(tid);
  return Promise.all(reservations.map(async (r) => {
    if ((r.status !== "PENDING" && r.status !== "CONFIRMED") || !r.folio) return { ...r, expectedBalance: null as number | null };
    const expectedBalance = await expectedStayBalance(prisma, r, r.folio, tax).catch(() => null);
    return { ...r, expectedBalance };
  }));
}

receptionRouter.get("/customers", async (req, res) => res.json({ customers: await prisma.customer.findMany({ where: { tenantId: tenantId(req) }, orderBy: [{ lastName: "asc" }, { firstName: "asc" }] }) }));
receptionRouter.post("/customers", async (req, res) => { const data = customerSchema.safeParse(req.body); if (!data.success) { invalid(res, "customer", data.error.flatten()); return; } const tid = tenantId(req); await assertCustomerRules(prisma, tid, data.data, { checkPhone: true, checkIdNumber: true }); const customerNo = await nextCustomerNo(tid); const actor = await resolveActor(tid, req); res.status(201).json({ customer: await prisma.customer.create({ data: { tenantId: tid, customerNo, createdBy: actor.performedBy, locationId: actor.locationId, ...data.data } }) }); });
receptionRouter.patch("/customers/:id", async (req, res) => { const data = partialNoDefaults(customerSchema).safeParse(req.body); if (!data.success) { invalid(res, "customer", data.error.flatten()); return; } const current = await prisma.customer.findFirst({ where: { id: req.params.id, tenantId: tenantId(req) }, select: { idNumber: true, phone: true } }); if (current) await assertCustomerRules(prisma, tenantId(req), data.data, { excludeCustomerId: req.params.id, checkPhone: data.data.phone !== undefined && data.data.phone.trim() !== current.phone.trim(), checkIdNumber: data.data.idNumber !== undefined && normalizeIdNumber(data.data.idNumber ?? "") !== normalizeIdNumber(current.idNumber ?? "") }); const customer = await prisma.customer.updateMany({ where: { id: req.params.id, tenantId: tenantId(req) }, data: { ...data.data, updatedBy: req.userId } }); if (!customer.count) { res.status(404).json({ error: "Customer not found" }); return; } res.json({ customer: await prisma.customer.findUniqueOrThrow({ where: { id: req.params.id } }) }); });
receptionRouter.delete("/customers/:id", async (req, res) => {
  const gone = await prisma.customer.findFirst({ where: { id: req.params.id, tenantId: tenantId(req) }, select: { id: true, firstName: true, lastName: true, phone: true } });
  const customer = await prisma.customer.deleteMany({ where: { id: req.params.id, tenantId: tenantId(req) } });
  if (!customer.count || !gone) { res.status(404).json({ error: "Customer not found" }); return; }
  await writeActivity(prisma, req, { area: "PEOPLE", action: "customer.delete", target: { type: "Customer", id: gone.id, label: `${gone.firstName} ${gone.lastName ?? ""}`.trim() }, summary: `Deleted customer ${gone.firstName} ${gone.lastName ?? ""}${gone.phone ? ` (${gone.phone})` : ""}`.replace(/\s+/g, " ") }).catch(() => {});
  res.status(204).send();
});

// Full Room/RoomType CRUD lives in rooms.routes.ts (mounted at /rooms) — this
// is read-only, kept here only for the reservation form's room picker.
receptionRouter.get("/rooms", async (req, res) => res.json({ rooms: await prisma.room.findMany({ where: { tenantId: tenantId(req) }, include: { roomType: true }, orderBy: { number: "asc" } }) }));

const reservationInclude = {
  customer: true,
  group: { select: { id: true, name: true, groupNo: true } },
  room: { include: { roomType: true } },
  location: { select: { id: true, name: true } },
  additionalGuests: { orderBy: { addedAt: "asc" as const } },
  activities: {
    orderBy: { occurredAt: "desc" as const },
    include: {
      employee: { select: { id: true, firstName: true, lastName: true } },
      location: { select: { id: true, name: true } },
    },
  },
  folio: {
    include: {
      lineItems: { orderBy: { createdAt: "asc" as const } },
      payments: { include: { paymentMethod: { select: { id: true, name: true, requiresReference: true } } }, orderBy: { createdAt: "asc" as const } },
    },
  },
};

type FolioLineForTax = { amount: unknown; quantity: unknown; taxRate?: unknown; taxMode?: string | null; taxTreatment?: string | null };

// Reuses the POS money engine: each folio line is its own "item" (ROOM,
// SERVICE, AD_HOC positive; DISCOUNT negative), carrying its own resolved tax
// snapshot, with the order-level discount left at 0 since folios already
// model a discount as its own explicit line rather than an order-wide field.
// `charges` (== fin.total) matches the old flat sum exactly for INCLUSIVE-tax
// lines (the schema default) and only grows for EXCLUSIVE-tax lines, which is
// the point: an exclusive-VAT room rate must add tax on top at the till.
/** One folio line on its own, keeping its sign: priced alone, a credit line (a room-change
 * adjustment of -2,000) would otherwise clamp to 0 and over-state what the room owes. */
function lineCharge(line: FolioLineForTax, fallbackTax?: TaxFallback) {
  const sign = Number(line.amount) < 0 ? -1 : 1;
  return sign * folioTotals({ lineItems: [{ ...line, amount: Math.abs(Number(line.amount)) }], payments: [] }, fallbackTax).charges;
}

export function folioTotals(folio: { lineItems: FolioLineForTax[]; payments: { amount: unknown }[] } | null, fallbackTax?: TaxFallback) {
  if (!folio) return { charges: 0, paid: 0, balance: 0, tax: null };
  const fin = computeOrderFinancials(
    {
      discount: 0,
      items: folio.lineItems.map((item) => ({
        quantity: Number(item.quantity),
        unitPrice: Number(item.amount),
        addons: [],
        taxRate: item.taxRate as never,
        taxMode: (item.taxMode ?? null) as never,
        taxTreatment: (item.taxTreatment ?? null) as never,
      })),
    },
    (fallbackTax as never) ?? null,
  );
  const paid = folio.payments.reduce((sum, payment) => sum + Number(payment.amount), 0);
  const charges = fin.total;
  return { charges, paid, balance: round2(charges - paid), tax: fin };
}

/** A folio's pots (each charged bill, plus room & stay) with what's paid and owing on each. */
async function folioPots(db: Prisma.TransactionClient | typeof prisma, folioId: string, fallbackTax: TaxFallback | undefined) {
  const folio = await db.folio.findUnique({
    where: { id: folioId },
    select: {
      lineItems: { orderBy: { createdAt: "asc" }, select: { id: true, createdAt: true, label: true, source: true, sourceRefId: true, amount: true, quantity: true, taxRate: true, taxMode: true, taxTreatment: true } },
      payments: { orderBy: { createdAt: "asc" }, select: { amount: true, appliesToLineId: true, appliesToRoom: true } },
    },
  });
  if (!folio) return null;
  return {
    lines: folio.lineItems,
    ...allocateFolio(
      folio.lineItems.map((line) => ({ id: line.id, source: line.source, sourceRefId: line.sourceRefId, createdAt: line.createdAt, total: lineCharge(line, fallbackTax) })),
      folio.payments.map((payment) => ({ amount: Number(payment.amount), appliesToLineId: payment.appliesToLineId, appliesToRoom: payment.appliesToRoom })),
    ),
  };
}

/** Resolves what a new payment says it pays for ("ROOM" or a charged-bill line id) and
 * checks the amount fits what's owing there. Nothing given = the whole folio. */
async function paymentTarget(db: Prisma.TransactionClient | typeof prisma, folioId: string, appliesTo: string | undefined, amount: number, fallbackTax: TaxFallback | undefined) {
  if (!appliesTo) return { appliesToLineId: null as string | null, appliesToRoom: false };
  const state = await folioPots(db, folioId, fallbackTax);
  const pot = state?.pots.get(appliesTo === ROOM_POT ? ROOM_POT : appliesTo);
  if (!state || !pot || (appliesTo !== ROOM_POT && !pot.orderId)) throw Object.assign(new Error("Choose what this payment is for from this folio"), { status: 400 });
  const owing = state.owing(pot);
  const what = appliesTo === ROOM_POT ? "the room & stay charges" : "that bill";
  if (owing <= 0.01) throw Object.assign(new Error(`${what === "that bill" ? "That bill" : "The room & stay charges"} ${what === "that bill" ? "is" : "are"} already paid`), { status: 409 });
  if (amount > owing + 0.01) throw Object.assign(new Error(`Amount exceeds the ${owing.toFixed(2)} owing on ${what}`), { status: 400 });
  return appliesTo === ROOM_POT ? { appliesToLineId: null as string | null, appliesToRoom: true } : { appliesToLineId: appliesTo as string | null, appliesToRoom: false };
}

export async function reconcileRoomBilledPosPayments(
  tx: Prisma.TransactionClient,
  tid: string,
  folioId: string,
  fallbackTax: TaxFallback | undefined,
  by: string | undefined,
) {
  const folio = await tx.folio.findUnique({
    where: { id: folioId },
    select: {
      lineItems: { orderBy: { createdAt: "asc" }, select: { id: true, createdAt: true, source: true, sourceRefId: true, amount: true, quantity: true, taxRate: true, taxMode: true, taxTreatment: true } },
      payments: { orderBy: { createdAt: "asc" }, select: { paymentMethodId: true, amount: true, reference: true, appliesToLineId: true, appliesToRoom: true, paymentMethod: { select: { name: true } } } },
      reservation: { select: { location: { select: { name: true } } } },
    },
  });
  if (!folio || folio.payments.length === 0) return;
  // Which charged bills the payments cover - the shared folio allocation rule.
  const { pots } = allocateFolio(
    folio.lineItems.map((line) => ({ id: line.id, source: line.source, sourceRefId: line.sourceRefId, createdAt: line.createdAt, total: lineCharge(line, fallbackTax) })),
    folio.payments.map((payment) => ({ amount: Number(payment.amount), appliesToLineId: payment.appliesToLineId, appliesToRoom: payment.appliesToRoom })),
  );
  const desiredByOrder = new Map<string, number>();
  const potOfOrder = new Map<string, string>();
  for (const pot of pots.values()) {
    if (!pot.orderId || pot.paid <= 0.01) continue;
    desiredByOrder.set(pot.orderId, round2((desiredByOrder.get(pot.orderId) ?? 0) + pot.paid));
    potOfOrder.set(pot.orderId, pot.key);
  }
  // The order's receipt names the payment aimed at its bill, else the latest one.
  const paymentFor = (orderId: string) => [...folio.payments].reverse().find((p) => p.appliesToLineId === potOfOrder.get(orderId)) ?? folio.payments[folio.payments.length - 1];
  const orderIds = [...desiredByOrder.keys()];
  if (orderIds.length === 0) return;
  const orders = await tx.posOrder.findMany({
    where: { tenantId: tid, id: { in: orderIds } },
    include: { items: { include: { addons: { select: { quantity: true, unitPrice: true } } } }, payments: true },
  });
  for (const order of orders) {
    const paymentForReceipt = paymentFor(order.id);
    const total = computeOrderFinancials(order, fallbackTax as never).total;
    const desiredPaid = Math.min(desiredByOrder.get(order.id) ?? 0, total);
    const alreadyPaid = order.payments.reduce((sum, payment) => sum + Number(payment.amount), 0);
    const delta = round2(desiredPaid - alreadyPaid);
    if (delta > 0.01) {
      await tx.payment.create({
        data: {
          tenantId: tid,
          orderId: order.id,
          paymentMethodId: paymentForReceipt.paymentMethodId,
          amount: delta,
          reference: paymentForReceipt.reference,
          receivedBy: by,
        },
      });
    }
    const paidAfter = round2(alreadyPaid + Math.max(0, delta));
    await tx.posOrder.update({
      where: { id: order.id },
      data: {
        paymentStatus: paymentStatusFor(paidAfter, total),
        ...(paidAfter >= total - 0.01
          ? {
              roomBillSettledAt: new Date(),
              roomBillSettledBy: by,
              roomBillSettlementLocation: folio.reservation.location?.name ?? null,
              roomBillSettlementMethod: paymentForReceipt.paymentMethod.name,
              roomBillSettlementReference: paymentForReceipt.reference,
            }
          : {}),
      },
    });
  }
}

// Checkout frees the room and opens an unassigned turnover task for the housekeeping supervisor.
async function freeRoom(tx: Prisma.TransactionClient, tenantId: string, roomId: string, customerName: string, reason: string, reservationId: string, actor?: { id: string; name: string } | null) {
  await tx.room.update({ where: { id: roomId }, data: { status: "VACANT" } });
  await createRoomTask(tx, { tenantId, roomId, source: "CHECKOUT", reservationId, notes: `Turnover after ${customerName} ${reason}`, actor });
}

receptionRouter.get("/reservations", async (req, res) => {
  const query = z.object({
    status: z.enum(["PENDING", "CONFIRMED", "CHECKED_IN", "CHECKED_OUT", "CANCELLED", "NO_SHOW"]).optional(),
    search: optionalText(120),
    // A payment code: stays with a folio payment whose reference starts with it (see the POS register).
    code: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().min(4).max(60).optional()),
    // Guest Stays date picker: stays whose stay starts that day (the first date of "Stay").
    // Not when the desk pressed Check In - receptionists sometimes record it after the guest left.
    // checkIn is a plain date (UTC midnight), so the day is matched exactly.
    stayFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    // Guest Stays reads in stay order: newest check-in date first (ties: newest booking first).
    // Other callers (room pickers, dashboard) keep the last-changed order.
    sort: z.enum(["checkIn"]).optional(),
    // Morning guest report for a day: everyone who slept here the night before it (arrived
    // before that day, leaving that day or later) - the guests at that morning's breakfast.
    // Only stays that actually happened: checked in now, or checked out since.
    breakfastOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid query" }); return; }
  const { status, search, stayFrom, sort, breakfastOn, code } = query.data;
  const stayFromDay = stayFrom ? new Date(`${stayFrom}T00:00:00.000Z`) : null;
  const breakfastDay = breakfastOn ? new Date(`${breakfastOn}T00:00:00.000Z`) : null;
  const reservations = await prisma.reservation.findMany({
    where: {
      tenantId: tenantId(req),
      status,
      ...(stayFromDay ? { checkIn: { gte: stayFromDay, lt: new Date(stayFromDay.getTime() + 86_400_000) } } : {}),
      // checkOut stays the booked date when a guest leaves early, so a stay checked out before
      // that morning began (Nairobi midnight) did not sleep here the night before.
      ...(breakfastDay ? {
        status: { in: ["CHECKED_IN", "CHECKED_OUT"] }, checkIn: { lt: breakfastDay }, checkOut: { gte: breakfastDay },
        NOT: { activities: { some: { action: "CHECKED_OUT", occurredAt: { lt: new Date(breakfastDay.getTime() - 3 * 3_600_000) } } } },
      } : {}),
      ...(search
        ? {
            OR: [
              { reservationNo: { contains: search, mode: "insensitive" } },
              { room: { number: { contains: search, mode: "insensitive" } } },
              { customer: { firstName: { contains: search, mode: "insensitive" } } },
              { customer: { lastName: { contains: search, mode: "insensitive" } } },
              { customer: { phone: { contains: search, mode: "insensitive" } } },
              { customer: { customerNo: { contains: search, mode: "insensitive" } } },
            ],
          }
        : {}),
      ...(code ? { folio: { payments: { some: { reference: { startsWith: code, mode: "insensitive" } } } } } : {}),
    },
    include: reservationInclude,
    orderBy: sort === "checkIn" ? [{ checkIn: "desc" }, { createdAt: "desc" }] : [{ updatedAt: "desc" }],
  });
  res.json({ reservations: await withExpectedBalance(tenantId(req), await withCreditOutstanding(tenantId(req), reservations)) });
});

receptionRouter.get("/reservations/:id", async (req, res) => {
  const reservation = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tenantId(req) }, include: reservationInclude });
  if (!reservation) { res.status(404).json({ error: "Reservation not found" }); return; }
  const [withCredit] = await withCreditOutstanding(tenantId(req), [reservation]);
  res.json({ reservation: withCredit, totals: folioTotals(reservation.folio, await taxDefaults(tenantId(req))) });
});

// A desk whose location is switched off for room sales (Can Sell Rooms) can't
// take a room booking, even when the signed-in employee is also assigned to
// a location that can. Returns the message to show, or null when fine.
async function deskSellsRoomsError(tid: string, locationId: string | null): Promise<string | null> {
  if (!locationId) return null;
  const location = await prisma.location.findFirst({ where: { id: locationId, tenantId: tid }, select: { name: true, canSellRooms: true } });
  if (!location || location.canSellRooms) return null;
  return `${location.name} isn't set up to sell rooms. Switch to a desk that does (such as Reception) before booking a guest.`;
}

receptionRouter.post("/reservations", async (req, res) => {
  const data = reservationSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "reservation", data.error.flatten()); return; }
  const tid = tenantId(req);
  const { status, roomSaleType, complimentaryReason, discountType, discountValue, discountBasis, discountReason, quantityOverride, kidsBreakfast, ...fields } = data.data;
  const terms = normalizeTerms({ roomSaleType, complimentaryReason, discountType, discountValue, discountBasis, discountReason });
  const [customer, room, available, actor] = await Promise.all([
    prisma.customer.findFirst({ where: { id: fields.customerId, tenantId: tid } }),
    prisma.room.findFirst({ where: { id: fields.roomId, tenantId: tid, status: "VACANT", cleanliness: "CLEAN" }, include: { roomType: true } }),
    roomIsAvailable({ tenantId: tid, ...fields }),
    resolveActor(tid, req),
  ]);
  if (!customer || !room) { res.status(400).json({ error: "Choose a clean, vacant room and a customer from this property" }); return; }
  if (!available) { res.status(409).json({ error: "This room is already booked for those dates" }); return; }
  const deskError = await deskSellsRoomsError(tid, actor.locationId);
  if (deskError) { res.status(409).json({ error: deskError }); return; }

  const tax = await taxDefaults(tid);
  const charge = await resolveRoomCharge(prisma, room, { rateId: fields.rateId, headcount: fields.adults + fields.children, quantityOverride }, fields.checkIn, fields.checkOut, tax);
  const kids = status === "CHECKED_IN" && kidsBreakfast ? await stayKidsBreakfast(tid, kidsBreakfast, fields.checkIn, fields.checkOut) : null;
  if (kids && "error" in kids) { res.status(409).json({ error: kids.error }); return; }
  // A deposit taken with the booking (optional): checked up front, then saved with the booking - both or neither.
  const depositParsed = req.body?.deposit == null ? null : paymentSchema.safeParse(req.body.deposit);
  if (depositParsed && !depositParsed.success) { invalid(res, "deposit", depositParsed.error.flatten()); return; }
  const deposit = depositParsed?.success
    ? { input: depositParsed.data, reference: (await resolvePaymentMethod(tid, depositParsed.data.paymentMethodId, depositParsed.data.reference)).reference, transactionNo: await nextTransactionNo(tid) }
    : null;
  const reservation = await prisma.$transaction(async (tx) => {
    const reservationNo = await nextReservationNo(tid);
    const created = await tx.reservation.create({
      data: { tenantId: tid, reservationNo, status, createdBy: req.userId, locationId: actor.locationId, ...fields, rateId: charge.rateId, rateName: charge.rateName, agreedPrice: charge.unitPrice, ...rateMealPlan(charge), ...terms },
    });
    const folioNo = await nextFolioNo(tid);
    const folio = await tx.folio.create({ data: { tenantId: tid, folioNo, reservationId: created.id } });
    await logActivity(tx, tid, created.id, "CREATED", "Reservation created", actor);
    if (status === "CHECKED_IN") {
      await tx.room.update({ where: { id: room.id }, data: { status: "OCCUPIED" } });
      await addRoomLine(tx, charge, { tenantId: tid, folioId: folio.id, label: charge.label, quantity: charge.quantity, createdBy: req.userId });
      await syncRoomAdjustment(tx, tid, created.id, req.userId);
      await logActivity(tx, tid, created.id, "CHECKED_IN", "Checked in", actor);
      if (kids) {
        const labels = await postBreakfast(tx, { tenantId: tid, folioId: folio.id, adults: 0, ...kids, tax, createdBy: req.userId });
        await logActivity(tx, tid, created.id, "CHARGE_ADDED", `Breakfast added - ${labels.join(", ")}`, actor);
      }
    }
    if (deposit) await writeStayDeposit(tx, tid, { ...created, room }, folio.id, deposit.input, { reference: deposit.reference, transactionNo: deposit.transactionNo, tax, actor, userId: req.userId });
    return tx.reservation.findUniqueOrThrow({ where: { id: created.id }, include: reservationInclude });
  });
  res.status(201).json({ reservation });
});

receptionRouter.patch("/reservations/:id", async (req, res) => {
  const data = reservationUpdateSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "reservation", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { room: { select: { roomTypeId: true } } } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (!["PENDING", "CONFIRMED"].includes(current.status)) {
    res.status(409).json({ error: "This reservation can no longer be edited — it has already checked in, checked out, or been cancelled" });
    return;
  }
  const next = { ...current, ...data.data };
  if (next.checkOut <= next.checkIn) { res.status(400).json({ error: "Check-out must be after check-in" }); return; }
  if (!(await roomIsAvailable({ tenantId: tid, roomId: next.roomId, checkIn: next.checkIn, checkOut: next.checkOut, excludeId: current.id }))) {
    res.status(409).json({ error: "This room is already booked for those dates" });
    return;
  }
  // Re-price the booking as changed: a new room or rate must be one the room is sold at, and a
  // deposit already taken can never end up larger than what the changed stay costs.
  const { rateId: rateChoice, ...fields } = data.data;
  const pricingChanged = fields.roomId !== undefined || fields.checkIn !== undefined || fields.checkOut !== undefined || fields.adults !== undefined || fields.children !== undefined || rateChoice !== undefined;
  let priced: { rateId: string | null; rateName: string | null; agreedPrice: number; mealPlan?: (typeof MEAL_PLANS)[number] } | null = null;
  if (pricingChanged) {
    const room = await prisma.room.findFirst({ where: { id: next.roomId, tenantId: tid } });
    if (!room) { res.status(400).json({ error: "Choose a room from this property" }); return; }
    const rateId = rateChoice !== undefined ? rateChoice : next.roomId === current.roomId ? current.rateId : null;
    const tax = await taxDefaults(tid);
    // The booked price stays unless the room type or rate changes.
    const keepsPrice = room.roomTypeId === current.room.roomTypeId && rateId === current.rateId;
    const agreedPrice = keepsPrice ? current.agreedPrice : null;
    const charge = await resolveRoomCharge(prisma, room, { rateId, mealPlan: rateId ? undefined : next.mealPlan, headcount: next.adults + next.children, agreedPrice }, next.checkIn, next.checkOut, tax);
    priced = { rateId: charge.rateId, rateName: charge.rateName, agreedPrice: charge.unitPrice, ...rateMealPlan(charge) };
    const folio = await prisma.folio.findUnique({ where: { reservationId: current.id }, include: { lineItems: true, payments: true } });
    if (folio && folio.payments.length > 0) {
      const balance = await expectedStayBalance(prisma, { ...next, ...priced, room }, folio, tax);
      if (balance < -0.01) {
        const paid = folio.payments.reduce((sum, p) => sum + Number(p.amount), 0);
        res.status(409).json({ error: `The deposit already paid (KSh ${paid.toLocaleString("en-KE")}) is more than this booking would cost after the change (KSh ${round2(paid + balance).toLocaleString("en-KE")}). Choose dates or a room that cost at least the deposit.` });
        return;
      }
    }
  }
  const actor = await resolveActor(tid, req);
  const reservation = await prisma.$transaction(async (tx) => {
    const updates = { ...fields, ...(priced ?? {}) };
    await tx.reservation.update({ where: { id: current.id }, data: { ...updates, updatedBy: req.userId } });
    await logActivity(tx, tid, current.id, "UPDATED", "Reservation details updated", actor, { changes: changedFields(current as unknown as Record<string, unknown>, updates as Record<string, unknown>, STAY_FIELDS) });
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation });
});

receptionRouter.patch("/reservations/:id/guests-count", async (req, res) => {
  const data = z.object({ adults: z.coerce.number().int().min(1), children: z.coerce.number().int().min(0).default(0) }).safeParse(req.body);
  if (!data.success) { invalid(res, "guests", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({
    where: { id: req.params.id, tenantId: tid },
    include: { room: { include: { roomType: true } }, folio: { include: { lineItems: true } } },
  });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (!["PENDING", "CONFIRMED", "CHECKED_IN"].includes(current.status)) { res.status(409).json({ error: "The guest count can only change before checkout" }); return; }
  const roomLines = current.folio?.lineItems.filter((line) => line.source === "ROOM") ?? [];
  if (roomLines.length > 1) { res.status(409).json({ error: "This stay has more than one room charge, so the guest count can't be changed in one step. Change the room on the stay first." }); return; }
  const headcount = data.data.adults + data.data.children;
  const charge = await resolveRoomCharge(prisma, current.room, { rateId: current.rateId, mealPlan: current.rateId ? undefined : current.mealPlan, headcount, agreedPrice: current.agreedPrice }, current.checkIn, current.checkOut, await taxDefaults(tid));
  const actor = await resolveActor(tid, req);
  const reservation = await prisma.$transaction(async (tx) => {
    await tx.reservation.update({ where: { id: current.id }, data: { adults: data.data.adults, children: data.data.children, updatedBy: req.userId } });
    if (roomLines.length === 1 && current.folio) {
      await tx.folioLineItem.update({ where: { id: roomLines[0].id }, data: { quantity: charge.quantity } });
      await tx.folioLineItem.updateMany({ where: { folioId: current.folio.id, source: "BREAKFAST", sourceRefId: `${RATE_BREAKFAST}${roomLines[0].id}` }, data: { quantity: charge.quantity } });
      await syncRoomAdjustment(tx, tid, current.id, req.userId);
    }
    await logActivity(tx, tid, current.id, "UPDATED", `Guests changed to ${data.data.adults} adult(s), ${data.data.children} child(ren)`, actor, { changes: changedFields(current as unknown as Record<string, unknown>, data.data as Record<string, unknown>, { adults: "Adults", children: "Children" }) });
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation });
});

receptionRouter.patch("/reservations/:id/check-in", async (req, res) => {
  const data = checkInSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "check-in", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { customer: true, room: { include: { roomType: true } }, folio: { include: { lineItems: { orderBy: { createdAt: "asc" } } } } } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (!["PENDING", "CONFIRMED"].includes(current.status)) { res.status(409).json({ error: "Only a pending or confirmed reservation can be checked in" }); return; }
  let checkIn = current.checkIn;
  if (data.data.arrivedOn) {
    const arrived = new Date(`${data.data.arrivedOn}T00:00:00.000Z`);
    // Only a nightly booking (stored at midnight) moves by whole days; an hourly one is re-booked instead.
    const nightly = current.checkIn.toISOString().endsWith("T00:00:00.000Z");
    // The arrival day comes from the desk's own calendar: never more than a day off the server's.
    if (!nightly) { res.status(409).json({ error: "This booking is by the hour - edit its start time instead" }); return; }
    if (Math.abs(arrived.getTime() - Date.now()) > 36 * 3_600_000) { res.status(400).json({ error: "The arrival day must be today" }); return; }
    if (arrived >= current.checkIn) { res.status(400).json({ error: "This guest isn't arriving early" }); return; }
    if (!(await roomIsAvailable({ tenantId: tid, roomId: current.roomId, checkIn: arrived, checkOut: current.checkOut, excludeId: current.id }))) {
      res.status(409).json({ error: `Room ${current.room.number} is taken by another booking before ${current.checkIn.toISOString().slice(0, 10)}. Move this guest to a free room with Edit booking, then check in.` });
      return;
    }
    checkIn = arrived;
  }
  const mealPlan = data.data.mealPlan ?? current.mealPlan;
  const rateId = data.data.rateId ?? current.rateId;
  const adults = data.data.adults ?? current.adults;
  const children = data.data.children ?? current.children;
  // Charged at the price it was booked at, unless a different rate is chosen at the desk.
  const keepsPrice = !data.data.rateId || data.data.rateId === current.rateId;
  const charge = await resolveRoomCharge(prisma, current.room, { rateId, mealPlan: rateId ? undefined : mealPlan, headcount: adults + children, quantityOverride: data.data.quantityOverride, agreedPrice: keepsPrice ? current.agreedPrice : null }, checkIn, current.checkOut, await taxDefaults(tid));
  const kids = data.data.kidsBreakfast ? await stayKidsBreakfast(tid, data.data.kidsBreakfast, checkIn, current.checkOut) : null;
  if (kids && "error" in kids) { res.status(409).json({ error: kids.error }); return; }
  const actor = await resolveActor(tid, req);
  const deskError = await deskSellsRoomsError(tid, actor.locationId);
  if (deskError) { res.status(409).json({ error: deskError }); return; }
  const reservation = await prisma.$transaction(async (tx) => {
    await tx.reservation.update({ where: { id: current.id }, data: { status: "CHECKED_IN", checkIn, mealPlan, rateId: charge.rateId, rateName: charge.rateName, agreedPrice: charge.unitPrice, ...rateMealPlan(charge), adults, children, updatedBy: req.userId } });
    await tx.room.update({ where: { id: current.roomId }, data: { status: "OCCUPIED" } });
    if (current.folio) {
      await addRoomLine(tx, charge, { tenantId: tid, folioId: current.folio.id, label: charge.label, quantity: charge.quantity, createdBy: req.userId });
      await syncRoomAdjustment(tx, tid, current.id, req.userId);
    }
    if (checkIn.getTime() !== current.checkIn.getTime()) {
      await logActivity(tx, tid, current.id, "UPDATED", `Arrived early: stay moved to start ${checkIn.toISOString().slice(0, 10)} (booked from ${current.checkIn.toISOString().slice(0, 10)})`, actor, { changes: changedFields({ checkIn: current.checkIn }, { checkIn }, { checkIn: "Check-in" }) });
    }
    await logActivity(tx, tid, current.id, "CHECKED_IN", "Checked in", actor);
    if (kids && current.folio) {
      const labels = await postBreakfast(tx, { tenantId: tid, folioId: current.folio.id, adults: 0, ...kids, tax: await taxDefaults(tid), createdBy: req.userId });
      await logActivity(tx, tid, current.id, "CHARGE_ADDED", `Breakfast added - ${labels.join(", ")}`, actor);
    }
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation });
});

/** Pending → Confirmed: staff accept a booking request (online or phone). Also
 * ends any online payment hold, so an accepted booking is never auto-released.
 * (Guest notification on acceptance hooks in here — see the communications
 * item in the website plan.) */
receptionRouter.patch("/reservations/:id/confirm", async (req, res) => {
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (current.status !== "PENDING") { res.status(409).json({ error: "Only a pending reservation can be confirmed" }); return; }
  const actor = await resolveActor(tid, req);
  const reservation = await prisma.$transaction(async (tx) => {
    await tx.reservation.update({ where: { id: current.id }, data: { status: "CONFIRMED", holdExpiresAt: null, updatedBy: req.userId } });
    await logActivity(tx, tid, current.id, "UPDATED", "Reservation confirmed", actor);
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  // Online bookings: tell the guest it's accepted.
  notify(() => roomBookingConfirmed(current.id));
  res.json({ reservation });
});

receptionRouter.patch("/reservations/:id/cancel", async (req, res) => {
  const data = cancelSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "cancellation", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { customer: true, folio: { include: { payments: true } } } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  const adminCancel = ["CHECKED_IN", "CHECKED_OUT"].includes(current.status);
  if (!["PENDING", "CONFIRMED", "CHECKED_IN", "CHECKED_OUT"].includes(current.status)) { res.status(409).json({ error: "This stay is already closed" }); return; }
  if (adminCancel && !(await isSuperAdminUser(tid, req.userId))) { res.status(403).json({ error: "Only a Super Admin can cancel a checked-in or checked-out stay" }); return; }
  const actor = await resolveActor(tid, req);
  const reservation = await prisma.$transaction(async (tx) => {
    if (adminCancel && current.folio) {
      const paymentIds = current.folio.payments.map((p) => p.id);
      if (paymentIds.length) {
        await tx.transaction.updateMany({
          where: { tenantId: tid, source: { in: ["FOLIO_DEPOSIT", "FOLIO_SETTLEMENT"] }, sourceRefId: { in: paymentIds }, status: "COMPLETE" },
          data: { status: "VOIDED" },
        });
      }
      const outstanding = (await folioCreditOutstanding(tx, tid, [current.folio.id])).get(current.folio.id) ?? 0;
      if (outstanding > 0.01) {
        await applyCustomerBalance(tx, { tenantId: tid, customerId: current.customerId, folioId: current.folio.id, delta: -outstanding, type: "ADJUSTMENT", note: `Stay ${current.reservationNo} cancelled`, by: req.userId });
      }
      await tx.folio.update({ where: { id: current.folio.id }, data: { status: "SETTLED", creditAmount: 0, creditReason: null, creditExpectedAt: null } });
    }
    await tx.reservation.update({
      where: { id: current.id },
      data: { status: "CANCELLED", cancellationReason: data.data.cancellationReason, cancellationNotes: data.data.cancellationNotes, updatedBy: req.userId },
    });
    if (current.status === "CHECKED_IN") await freeRoom(tx, tid, current.roomId, `${current.customer.firstName} ${current.customer.lastName}`, "cancelled", current.id, { id: actor.performedBy ?? "", name: actor.name });
    await logActivity(tx, tid, current.id, "CANCELLED", `Cancelled (${data.data.cancellationReason.replace(/_/g, " ").toLowerCase()})`, actor, { reason: data.data.cancellationNotes ?? null });
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation });
});
receptionRouter.patch("/reservations/:id/no-show", async (req, res) => {
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (!["PENDING", "CONFIRMED"].includes(current.status)) { res.status(409).json({ error: "Only a pending or confirmed reservation can be marked as a no-show" }); return; }
  const actor = await resolveActor(tid, req);
  const reservation = await prisma.$transaction(async (tx) => {
    await tx.reservation.update({ where: { id: current.id }, data: { status: "NO_SHOW", updatedBy: req.userId } });
    await logActivity(tx, tid, current.id, "NO_SHOW", "Marked as no-show", actor);
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation });
});

/** Admin or supervisor only: a check-out date earlier than the current one (set from the
 * Extend date control) pulls the stay back, for a stay booked too long by mistake. The room charges are trimmed from the last night
 * backwards, the room discount is re-applied to the shorter stay, and the folio
 * balance must still be covered by what's been paid. */
const shortenStay = async (req: Request<{ id: string }>, res: Response) => {
  const data = shortenSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "check-out date", data.error.flatten()); return; }
  const tid = tenantId(req);
  const requester = await prisma.employee.findFirst({ where: { id: req.userId, tenantId: tid }, select: { isSupervisor: true, role: { select: { name: true } } } });
  if (!(requester?.role?.name === "Super Admin" || requester?.isSupervisor)) { res.status(403).json({ error: "Only an admin or supervisor can shorten a stay" }); return; }
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { folio: true } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (current.status !== "CHECKED_IN") { res.status(409).json({ error: "Only a checked-in stay can be shortened" }); return; }
  if (!current.folio) { res.status(409).json({ error: "This stay has no folio to adjust" }); return; }
  const newCheckOut = data.data.checkOut;
  if (newCheckOut <= current.checkIn) { res.status(400).json({ error: "Check-out must be after check-in" }); return; }
  if (newCheckOut >= current.checkOut) { res.status(400).json({ error: "New check-out must be earlier than the current one" }); return; }
  const removeNights = Math.round((current.checkOut.getTime() - newCheckOut.getTime()) / 86_400_000);
  if (removeNights < 1) { res.status(400).json({ error: "Choose a check-out at least one night earlier" }); return; }

  const roomLines = await prisma.folioLineItem.findMany({ where: { folioId: current.folio.id, source: "ROOM" }, orderBy: { createdAt: "desc" }, select: { id: true, quantity: true } });
  const nightsOnFolio = roomLines.reduce((sum, line) => sum + Number(line.quantity), 0);
  if (removeNights >= nightsOnFolio) { res.status(409).json({ error: "The folio has no nights left after this change" }); return; }

  // Trim from the most recent charge backwards: whole lines go, the last one is cut down.
  const toDelete: string[] = [];
  const toTrim: { id: string; quantity: number }[] = [];
  let nightsLeft = removeNights;
  for (const line of roomLines) {
    if (nightsLeft <= 0) break;
    const quantity = Number(line.quantity);
    if (quantity <= nightsLeft) { toDelete.push(line.id); nightsLeft -= quantity; }
    else { toTrim.push({ id: line.id, quantity: quantity - nightsLeft }); nightsLeft = 0; }
  }

  const actor = await resolveActor(tid, req);
  try {
    const reservation = await prisma.$transaction(async (tx) => {
      if (toDelete.length) {
        await dropRateBreakfast(tx, current.folio!.id, toDelete);
        await tx.folioLineItem.deleteMany({ where: { id: { in: toDelete } } });
      }
      for (const line of toTrim) {
        await tx.folioLineItem.update({ where: { id: line.id }, data: { quantity: line.quantity } });
        // Its breakfast covers the same nights.
        await tx.folioLineItem.updateMany({ where: { folioId: current.folio!.id, source: "BREAKFAST", sourceRefId: `${RATE_BREAKFAST}${line.id}` }, data: { quantity: line.quantity } });
      }
      await tx.reservation.update({ where: { id: current.id }, data: { checkOut: newCheckOut, updatedBy: req.userId } });
      await syncRoomAdjustment(tx, tid, current.id, req.userId);

      const [lines, paid] = await Promise.all([
        tx.folioLineItem.findMany({ where: { folioId: current.folio!.id }, select: { amount: true, quantity: true } }),
        tx.folioPayment.aggregate({ where: { folioId: current.folio!.id }, _sum: { amount: true } }),
      ]);
      const charged = lines.reduce((sum, line) => sum + Number(line.amount) * Number(line.quantity), 0);
      const paidTotal = Number(paid._sum.amount ?? 0);
      if (paidTotal - charged > 0.01) {
        throw Object.assign(new Error(`The guest has paid ${paidTotal.toFixed(2)} but the shorter stay only comes to ${charged.toFixed(2)}. Refund the difference before shortening.`), { status: 409 });
      }
      await logActivity(tx, tid, current.id, "UPDATED", `Check-out moved from ${current.checkOut.toLocaleDateString("en-KE")} to ${newCheckOut.toLocaleDateString("en-KE")} (${removeNights} night${removeNights === 1 ? "" : "s"} removed)`, actor);
      return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
    });
    res.json({ reservation });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    throw error;
  }
};

receptionRouter.patch("/reservations/:id/extend", async (req, res) => {
  const data = extendSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "extension", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { room: { include: { roomType: true } }, folio: true } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (data.data.checkOut < current.checkOut) { await shortenStay(req, res); return; }
  if (current.status !== "CHECKED_IN") { res.status(409).json({ error: "Only a checked-in stay can be extended" }); return; }
  if (data.data.checkOut <= current.checkOut) { res.status(400).json({ error: "New check-out must be later than the current one" }); return; }
  if (!(await roomIsAvailable({ tenantId: tid, roomId: current.roomId, checkIn: current.checkOut, checkOut: data.data.checkOut, excludeId: current.id }))) {
    res.status(409).json({ error: "This room is already booked for those extra nights" });
    return;
  }
  // Extra nights at the stay's agreed price, not whatever the rate costs today.
  const charge = await resolveRoomCharge(prisma, current.room, { rateId: current.rateId, mealPlan: current.rateId ? undefined : current.mealPlan, quantityOverride: data.data.quantityOverride, agreedPrice: current.agreedPrice }, current.checkOut, data.data.checkOut, await taxDefaults(tid));
  const extraNights = charge.quantity;
  const unitWord = (charge.unitName ?? "night").toLowerCase().replace(/^per\s+/, "");
  const actor = await resolveActor(tid, req);
  const reservation = await prisma.$transaction(async (tx) => {
    await tx.reservation.update({ where: { id: current.id }, data: { checkOut: data.data.checkOut, updatedBy: req.userId } });
    if (current.folio) {
      await addRoomLine(tx, charge, { tenantId: tid, folioId: current.folio.id, label: `Extended stay (${extraNights} extra ${unitWord}${extraNights === 1 ? "" : "s"}${charge.rateName ? ` · ${charge.rateName}` : ""})`, quantity: extraNights, createdBy: req.userId });
      await syncRoomAdjustment(tx, tid, current.id, req.userId);
    }
    await logActivity(tx, tid, current.id, "EXTENDED", `Extended by ${extraNights} ${unitWord}${extraNights === 1 ? "" : "s"}`, actor);
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation });
});

const NIGHT_MS = 86_400_000;

/** The date a night of a stay was first charged. The stay's room lines are walked
 * oldest first, and the line covering that night's position gives its date. A
 * room move or re-price rewrites the lines, but each night keeps the sale date it
 * was booked on. */
function chargeDateForNight(lines: { createdAt: Date; quantity: unknown }[], checkIn: Date, night: Date): Date {
  const index = Math.max(0, Math.round((night.getTime() - checkIn.getTime()) / NIGHT_MS));
  const ordered = [...lines].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  let covered = 0;
  for (const line of ordered) {
    covered += Number(line.quantity);
    if (index < covered) return line.createdAt;
  }
  return ordered[ordered.length - 1]?.createdAt ?? new Date();
}

receptionRouter.patch("/reservations/:id/room-charge", async (req, res) => {
  const data = roomChargeSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "room charge", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { room: { include: { roomType: true } }, folio: { include: { payments: true } } } });
  if (!current || !current.folio) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (current.status !== "CHECKED_IN") { res.status(409).json({ error: "Only a checked-in stay can have its room charge updated" }); return; }
  if (current.folio.payments.length > 0) { res.status(409).json({ error: "Room can only be corrected before any payment is recorded" }); return; }
  if (!sameNairobiDay(current.checkIn, new Date())) { res.status(409).json({ error: "Room correction is only available on the check-in date. Use room upgrade/change for later days." }); return; }
  const targetRoomId = data.data.roomId ?? current.roomId;
  const room = targetRoomId === current.roomId
    ? current.room
    : await prisma.room.findFirst({ where: { id: targetRoomId, tenantId: tid, status: "VACANT", cleanliness: "CLEAN" }, include: { roomType: true } });
  if (!room) { res.status(400).json({ error: "Choose a clean, vacant replacement room" }); return; }
  if (targetRoomId !== current.roomId && !(await roomIsAvailable({ tenantId: tid, roomId: targetRoomId, checkIn: current.checkIn, checkOut: current.checkOut, excludeId: current.id }))) {
    res.status(409).json({ error: "That replacement room is already booked for this stay" });
    return;
  }
  const charge = await resolveRoomCharge(prisma, room, { rateId: data.data.rateId ?? (targetRoomId === current.roomId ? current.rateId : undefined), mealPlan: data.data.rateId || (targetRoomId === current.roomId && current.rateId) ? undefined : current.mealPlan, headcount: current.adults + current.children, quantityOverride: data.data.quantityOverride, agreedPrice: room.roomTypeId === current.room.roomTypeId && (!data.data.rateId || data.data.rateId === current.rateId) ? current.agreedPrice : null }, current.checkIn, current.checkOut, await taxDefaults(tid));
  const actor = await resolveActor(tid, req);
  const oldRoomNumber = current.room.number;
  const reservation = await prisma.$transaction(async (tx) => {
    const firstRoomLine = await tx.folioLineItem.findFirst({ where: { folioId: current.folio!.id, source: "ROOM" }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
    await tx.folioLineItem.deleteMany({ where: { folioId: current.folio!.id, source: "ROOM" } });
    await dropRateBreakfast(tx, current.folio!.id);
    await addRoomLine(tx, charge, { tenantId: tid, createdAt: firstRoomLine?.createdAt, folioId: current.folio!.id, label: charge.label, quantity: charge.quantity, sourceRefId: "ROOM_INITIAL", createdBy: req.userId });
    await tx.reservation.update({ where: { id: current.id }, data: { roomId: room.id, rateId: charge.rateId, rateName: charge.rateName, agreedPrice: charge.unitPrice, ...rateMealPlan(charge), updatedBy: req.userId } });
    if (room.id !== current.roomId) {
      await tx.room.update({ where: { id: current.roomId }, data: { status: "VACANT" } });
      await tx.room.update({ where: { id: room.id }, data: { status: "OCCUPIED" } });
    }
    await syncRoomAdjustment(tx, tid, current.id, req.userId);
    await logActivity(tx, tid, current.id, "ROOM_CHARGE_CHANGED", room.id === current.roomId ? "Room charge replaced before payment" : `Room corrected from ${oldRoomNumber} to ${room.number} before payment`, actor);
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation, totals: folioTotals(reservation.folio, await taxDefaults(tid)) });
});

receptionRouter.patch("/reservations/:id/change-room", async (req, res) => {
  const data = roomChangeSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "room change", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({
    where: { id: req.params.id, tenantId: tid },
    include: { customer: true, room: { include: { roomType: true } }, folio: { include: { lineItems: { orderBy: { createdAt: "asc" } } } } },
  });
  if (!current || !current.folio) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (current.status !== "CHECKED_IN") { res.status(409).json({ error: "Only a checked-in stay can change rooms" }); return; }
  if (data.data.roomId === current.roomId) { res.status(400).json({ error: "Choose a different room" }); return; }
  if (data.data.effectiveAt <= current.checkIn || data.data.effectiveAt >= current.checkOut) { res.status(400).json({ error: "Move date must be after check-in and before check-out" }); return; }
  const roomLines = current.folio.lineItems.filter((line) => line.source === "ROOM");
  const refPrefix = `ROOM_SEGMENT:${current.roomId}:`;
  const refSuffix = `:${current.checkOut.toISOString()}`;
  const openSegment = [...roomLines].reverse().find((line) => line.sourceRefId?.startsWith(refPrefix) && line.sourceRefId.endsWith(refSuffix));
  const segmentStartText = openSegment?.sourceRefId?.slice(refPrefix.length, -refSuffix.length);
  const segmentStart = segmentStartText ? new Date(segmentStartText) : current.checkIn;
  if (!Number.isFinite(segmentStart.getTime()) || data.data.effectiveAt <= segmentStart) { res.status(400).json({ error: "Move date must be after this room segment started" }); return; }
  const [newRoom, available, tax] = await Promise.all([
    prisma.room.findFirst({ where: { id: data.data.roomId, tenantId: tid, status: "VACANT", cleanliness: "CLEAN" }, include: { roomType: true } }),
    roomIsAvailable({ tenantId: tid, roomId: data.data.roomId, checkIn: data.data.effectiveAt, checkOut: current.checkOut, excludeId: current.id }),
    taxDefaults(tid),
  ]);
  if (!newRoom) { res.status(400).json({ error: "Choose a clean, vacant room" }); return; }
  if (!available) { res.status(409).json({ error: "That room is already booked for the remaining stay" }); return; }
  const oldCharge = await resolveRoomCharge(prisma, current.room, { rateId: current.rateId, mealPlan: current.rateId ? undefined : current.mealPlan, headcount: current.adults + current.children, agreedPrice: current.agreedPrice }, segmentStart, data.data.effectiveAt, tax);
  const keepsPrice = newRoom.roomTypeId === current.room.roomTypeId && (data.data.rateId ?? null) === current.rateId;
  const newCharge = await resolveRoomCharge(prisma, newRoom, { rateId: data.data.rateId, headcount: current.adults + current.children, quantityOverride: data.data.quantityOverride, agreedPrice: keepsPrice ? current.agreedPrice : null }, data.data.effectiveAt, current.checkOut, tax);
  const actor = await resolveActor(tid, req);
  const oldRoomNumber = current.room.number;
  const newRoomNumber = newRoom.number;
  // The moved nights keep the date they were first charged on, each part at its own room's
  // price. (The segments already carry any difference in price, so nothing else is posted.)
  const replacedLines = openSegment ? [openSegment] : roomLines;
  const oldSegmentDate = chargeDateForNight(roomLines, current.checkIn, segmentStart);
  const newSegmentDate = chargeDateForNight(roomLines, current.checkIn, data.data.effectiveAt);
  const reservation = await prisma.$transaction(async (tx) => {
    await dropRateBreakfast(tx, current.folio!.id, replacedLines.map((line) => line.id));
    if (openSegment) await tx.folioLineItem.delete({ where: { id: openSegment.id } });
    else await tx.folioLineItem.deleteMany({ where: { folioId: current.folio!.id, source: "ROOM" } });
    await addRoomLine(tx, oldCharge, {
      tenantId: tid,
      folioId: current.folio!.id,
      label: `${oldCharge.label} (${segmentStart.toLocaleDateString("en-KE")} - ${data.data.effectiveAt.toLocaleDateString("en-KE")})`,
      quantity: oldCharge.quantity,
      sourceRefId: `ROOM_SEGMENT:${current.roomId}:${segmentStart.toISOString()}:${data.data.effectiveAt.toISOString()}`,
      createdAt: oldSegmentDate,
      createdBy: req.userId,
    });
    await addRoomLine(tx, newCharge, {
      tenantId: tid,
      folioId: current.folio!.id,
      label: `${newCharge.label} (${data.data.effectiveAt.toLocaleDateString("en-KE")} - ${current.checkOut.toLocaleDateString("en-KE")})`,
      quantity: newCharge.quantity,
      sourceRefId: `ROOM_SEGMENT:${newRoom.id}:${data.data.effectiveAt.toISOString()}:${current.checkOut.toISOString()}`,
      createdAt: newSegmentDate,
      createdBy: req.userId,
    });
    await tx.reservation.update({ where: { id: current.id }, data: { roomId: newRoom.id, rateId: newCharge.rateId, rateName: newCharge.rateName, agreedPrice: newCharge.unitPrice, ...rateMealPlan(newCharge), updatedBy: req.userId } });
    await freeRoom(tx, tid, current.roomId, `${current.customer.firstName} ${current.customer.lastName}`, `moved to room ${newRoomNumber}`, current.id, { id: actor.performedBy ?? "", name: actor.name });
    await tx.room.update({ where: { id: newRoom.id }, data: { status: "OCCUPIED" } });
    await syncRoomAdjustment(tx, tid, current.id, req.userId);
    await logActivity(tx, tid, current.id, "ROOM_CHANGED", `Room changed from ${oldRoomNumber} to ${newRoomNumber}`, actor);
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation, totals: folioTotals(reservation.folio, tax) });
});

receptionRouter.patch("/reservations/:id/checkout", async (req, res) => {
  const data = paymentSchema.partial({ paymentMethodId: true, amount: true }).extend({ amount: z.coerce.number().min(0), ...creditFields }).safeParse(req.body);
  if (!data.success) { invalid(res, "checkout payment", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { customer: true, folio: { include: { lineItems: true, payments: true } } } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (current.status !== "CHECKED_IN") { res.status(409).json({ error: "Only a checked-in stay can be checked out" }); return; }
  if (!current.folio) { res.status(500).json({ error: "This reservation has no folio on record" }); return; }
  if (data.data.amount > 0 && !data.data.paymentMethodId) { res.status(400).json({ error: "Choose a payment method" }); return; }
  const resolvedPayment = data.data.paymentMethodId ? await resolvePaymentMethod(tid, data.data.paymentMethodId, data.data.reference) : null;
  const tax = await taxDefaults(tid);
  const transactionNo = data.data.amount > 0 ? await nextTransactionNo(tid) : null;
  const actor = await resolveActor(tid, req);
  const reservation = await prisma.$transaction(async (tx) => {
    const liveFolio = await tx.folio.findUnique({ where: { id: current.folio!.id }, include: { lineItems: true, payments: true } });
    if (!liveFolio) throw Object.assign(new Error("This reservation has no folio on record"), { status: 500 });
    const balanceBefore = folioTotals(liveFolio, tax).balance;
    if (data.data.amount > balanceBefore + 0.01) throw Object.assign(new Error(`Amount exceeds the balance due of ${round2(balanceBefore).toFixed(2)}`), { status: 400 });
    const onCredit = round2(balanceBefore - data.data.amount);
    if (onCredit > 0.01 && ((data.data.creditReason ?? "").length < 3 || !data.data.creditExpectedAt)) {
      throw Object.assign(new Error(`A balance of ${onCredit.toFixed(2)} remains - pay it, or complete on credit with a reason and an expected payment date`), { status: 409, code: "BALANCE_DUE", balance: onCredit });
    }
    if (data.data.amount > 0) {
      const created = await tx.folioPayment.create({ data: { tenantId: tid, folioId: current.folio!.id, kind: "SETTLEMENT", paymentMethodId: data.data.paymentMethodId!, amount: data.data.amount, reference: resolvedPayment?.reference, createdBy: req.userId } });
      await syncStayInvoicesForFolio(tx, created.folioId);
      await syncRoomBilledOrderPayments(tx, created.folioId);
      await tx.transaction.create({
        data: {
          tenantId: tid,
          transactionNo: transactionNo!,
          direction: "IN",
          source: "FOLIO_SETTLEMENT",
          locationId: await folioLocationId(tx, current.folio!.id),
          amount: data.data.amount,
          paymentMethodId: data.data.paymentMethodId!,
          reference: resolvedPayment?.reference,
          customerId: current.customerId,
          employeeId: req.userId,
          description: `Checkout settlement — ${current.reservationNo}`,
          sourceRefId: created.id,
        },
      });
      await logActivity(tx, tid, current.id, "PAYMENT_RECORDED", `Settlement recorded — ${data.data.amount}`, actor);
    }
    await reconcileRoomBilledPosPayments(tx, tid, current.folio!.id, tax, req.userId);
    await tx.folio.update({
      where: { id: current.folio!.id },
      data: onCredit > 0.01
        ? { status: "SETTLED", creditAmount: onCredit, creditReason: data.data.creditReason, creditExpectedAt: data.data.creditExpectedAt }
        : { status: "SETTLED" },
    });
    if (onCredit > 0.01) {
      await applyCustomerBalance(tx, { tenantId: tid, customerId: current.customerId, folioId: current.folio!.id, delta: onCredit, type: "CREDIT", note: `Stay ${current.reservationNo} checked out on credit`, by: req.userId });
    }
    await tx.reservation.update({ where: { id: current.id }, data: { status: "CHECKED_OUT", updatedBy: req.userId } });
    await freeRoom(tx, tid, current.roomId, `${current.customer.firstName} ${current.customer.lastName}`, "checked out", current.id);
    await logActivity(tx, tid, current.id, "CHECKED_OUT", onCredit > 0.01 ? `Checked out on credit (${onCredit.toFixed(2)} owing)` : "Checked out", actor, onCredit > 0.01 ? { alwaysLog: true, reason: data.data.creditReason ?? null } : {});
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation, totals: folioTotals(reservation.folio, tax) });
});

receptionRouter.post("/reservations/:id/guests", async (req, res) => {
  const data = guestSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "guest", data.error.flatten()); return; }
  const tid = tenantId(req);
  const reservation = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { folio: true } });
  if (!reservation) { res.status(404).json({ error: "Reservation not found" }); return; }
  const { extraChargeAmount, ...guestFields } = data.data;
  const tax = await taxDefaults(tid);
  const actor = await resolveActor(tid, req);
  const guest = await prisma.$transaction(async (tx) => {
    const created = await tx.reservationGuest.create({ data: { tenantId: tid, reservationId: reservation.id, addedBy: req.userId, ...guestFields } });
    if (reservation.folio && extraChargeAmount && extraChargeAmount > 0) {
      await tx.folioLineItem.create({
        data: {
          tenantId: tid,
          folioId: reservation.folio.id,
          source: "AD_HOC",
          label: `Extra guest - ${guestFields.name}`,
          amount: extraChargeAmount,
          quantity: 1,
          taxRate: tax?.taxRate != null ? Number(tax.taxRate) : null,
          taxMode: tax?.taxMode ?? null,
          taxTreatment: tax?.taxTreatment ?? null,
          sourceRefId: `EXTRA_GUEST:${created.id}`,
          createdBy: req.userId,
        },
      });
    }
    await logActivity(tx, tid, reservation.id, "GUEST_ADDED", `Added guest ${data.data.name}`, actor);
    return created;
  });
  res.status(201).json({ guest });
});

receptionRouter.delete("/reservations/:id/guests/:guestId", async (req, res) => {
  const tid = tenantId(req);
  const guest = await prisma.reservationGuest.findFirst({ where: { id: req.params.guestId, reservationId: req.params.id, tenantId: tid } });
  if (!guest) { res.status(404).json({ error: "Guest not found" }); return; }
  const actor = await resolveActor(tid, req);
  await prisma.$transaction(async (tx) => {
    await tx.reservationGuest.delete({ where: { id: guest.id } });
    await logActivity(tx, tid, req.params.id, "GUEST_REMOVED", `Removed guest ${guest.name}`, actor);
  });
  res.status(204).send();
});

receptionRouter.post("/reservations/:id/folio/charges", async (req, res) => {
  const data = chargeSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "charge", data.error.flatten()); return; }
  const tid = tenantId(req);
  const reservation = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { folio: true } });
  if (!reservation || !reservation.folio) { res.status(404).json({ error: "Reservation not found" }); return; }

  let label = data.data.label;
  let amount = data.data.amount;
  const tax = await taxDefaults(tid);
  let lineTax = { taxRate: tax?.taxRate != null ? Number(tax.taxRate) : null, taxMode: tax?.taxMode ?? null, taxTreatment: tax?.taxTreatment ?? null };
  if (data.data.source === "SERVICE") {
    const service = await prisma.service.findFirst({ where: { id: data.data.sourceRefId, tenantId: tid, isActive: true } });
    if (!service) { res.status(400).json({ error: "Choose a valid, active service" }); return; }
    label = service.name;
    amount = Number(service.price);
    lineTax = {
      taxRate: service.taxRate != null ? Number(service.taxRate) : lineTax.taxRate,
      taxMode: service.taxMode ?? lineTax.taxMode,
      taxTreatment: service.taxTreatment ?? lineTax.taxTreatment,
    };
  }
  const actor = await resolveActor(tid, req);
  const lineItem = await prisma.$transaction(async (tx) => {
    const created = await tx.folioLineItem.create({
      data: {
        tenantId: tid,
        folioId: reservation.folio!.id,
        source: data.data.source,
        label: label!,
        amount: amount!,
        quantity: data.data.quantity,
        taxRate: lineTax.taxRate,
        taxMode: lineTax.taxMode,
        taxTreatment: lineTax.taxTreatment,
        sourceRefId: data.data.sourceRefId,
        createdBy: req.userId,
      },
    });
    await syncStayInvoicesForFolio(tx, reservation.folio!.id);
    await syncRoomBilledOrderPayments(tx, reservation.folio!.id);
    await logActivity(tx, tid, reservation.id, "CHARGE_ADDED", `Charge added — ${label}`, actor);
    return created;
  });
  res.status(201).json({ lineItem });
});

/** Breakfast added to a stay from the desk (children, or guests on a rate without breakfast):
 * one line per kind of guest at the property's breakfast price, credited to the breakfast location. */
const breakfastChargeSchema = z.object({
  adults: z.coerce.number().int().min(0).default(0),
  children: z.coerce.number().int().min(0).default(0),
  mornings: z.coerce.number().int().min(1).max(60).default(1),
  // The first morning eaten (YYYY-MM-DD); the morning guest report counts the guests from it.
  firstMorning: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).refine((v) => v.adults + v.children > 0, { message: "Add at least one adult or child", path: ["adults"] });

/** sourceRefId of a breakfast added from the desk: ADDED_BREAKFAST:<ADULTS|KIDS>:<count>:<first morning>:<mornings>. */
const ADDED_BREAKFAST = "ADDED_BREAKFAST:";
// Tomorrow in Nairobi - breakfast added during a stay is usually for the next morning.
const nextMorning = () => new Date(Date.now() + 3 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);

const breakfastProfileSelect = { breakfastAdultPrice: true, breakfastChildPrice: true, breakfastLocationId: true } as const;

/** Bills breakfast added from the desk: one line per kind of guest at the property's breakfast
 * price, credited to the breakfast location. Prices are checked by the caller. Returns the labels. */
async function postBreakfast(
  tx: Prisma.TransactionClient,
  args: { tenantId: string; folioId: string; adults: number; children: number; mornings: number; firstMorning: string; tax: TaxFallback | undefined; createdBy?: string | null },
) {
  const profile = await tx.businessProfile.findUnique({ where: { tenantId: args.tenantId }, select: breakfastProfileSelect });
  const { adults, children, mornings, firstMorning, tax } = args;
  const lineTax = { taxRate: tax?.taxRate != null ? Number(tax.taxRate) : null, taxMode: tax?.taxMode ?? null, taxTreatment: tax?.taxTreatment ?? null };
  const morningText = `${mornings} morning${mornings === 1 ? "" : "s"}`;
  const rows = [
    ...(adults > 0 ? [{ label: `Adult breakfast - ${adults} x ${morningText}`, amount: Number(profile?.breakfastAdultPrice ?? 0), quantity: adults * mornings, sourceRefId: `${ADDED_BREAKFAST}ADULTS:${adults}:${firstMorning}:${mornings}` }] : []),
    ...(children > 0 ? [{ label: `Kids breakfast - ${children} x ${morningText}`, amount: Number(profile?.breakfastChildPrice ?? 0), quantity: children * mornings, sourceRefId: `${ADDED_BREAKFAST}KIDS:${children}:${firstMorning}:${mornings}` }] : []),
  ];
  for (const row of rows) {
    await tx.folioLineItem.create({ data: { tenantId: args.tenantId, folioId: args.folioId, source: "BREAKFAST", ...row, ...lineTax, revenueLocationId: profile?.breakfastLocationId ?? null, createdBy: args.createdBy } });
  }
  await syncStayInvoicesForFolio(tx, args.folioId);
  return rows.map((r) => r.label);
}

/** Kids' breakfast chosen at check-in: every morning of the stay, from the morning after the
 * first night. Only for a nightly stay, and only once the kids' price is set. */
async function stayKidsBreakfast(tid: string, children: number, checkIn: Date, checkOut: Date): Promise<{ children: number; mornings: number; firstMorning: string } | { error: string }> {
  if (!checkIn.toISOString().endsWith("T00:00:00.000Z")) return { error: "Kids' breakfast at check-in is only for stays by the night - add it on the stay instead" };
  const profile = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: { breakfastChildPrice: true } });
  if (!(Number(profile?.breakfastChildPrice ?? 0) > 0)) return { error: "Set the kids' breakfast price first (Room Management > Breakfast)" };
  const mornings = Math.max(1, Math.round((checkOut.getTime() - checkIn.getTime()) / 86_400_000));
  return { children, mornings, firstMorning: new Date(checkIn.getTime() + 86_400_000).toISOString().slice(0, 10) };
}

receptionRouter.post("/reservations/:id/folio/breakfast", async (req, res) => {
  const data = breakfastChargeSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "breakfast", data.error.flatten()); return; }
  const tid = tenantId(req);
  const reservation = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { folio: true } });
  if (!reservation || !reservation.folio) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (reservation.status !== "CHECKED_IN") { res.status(409).json({ error: "Breakfast can only be added to a checked-in stay" }); return; }
  const profile = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: breakfastProfileSelect });
  const { adults, children, mornings } = data.data;
  if ((adults > 0 && !(Number(profile?.breakfastAdultPrice ?? 0) > 0)) || (children > 0 && !(Number(profile?.breakfastChildPrice ?? 0) > 0))) {
    res.status(409).json({ error: "Set the breakfast prices first (Room Management > Breakfast)" });
    return;
  }
  const tax = await taxDefaults(tid);
  const actor = await resolveActor(tid, req);
  await prisma.$transaction(async (tx) => {
    const labels = await postBreakfast(tx, { tenantId: tid, folioId: reservation.folio!.id, adults, children, mornings, firstMorning: data.data.firstMorning ?? nextMorning(), tax, createdBy: req.userId });
    await logActivity(tx, tid, reservation.id, "CHARGE_ADDED", `Breakfast added - ${labels.join(", ")}`, actor);
  });
  const updated = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id }, include: reservationInclude });
  res.status(201).json({ reservation: updated, totals: folioTotals(updated.folio, tax) });
});

receptionRouter.delete("/reservations/:id/folio/charges/:lineItemId", async (req, res) => {
  const tid = tenantId(req);
  const reservation = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { folio: true } });
  if (!reservation || !reservation.folio) { res.status(404).json({ error: "Reservation not found" }); return; }
  const lineItem = await prisma.folioLineItem.findFirst({ where: { id: req.params.lineItemId, folioId: reservation.folio.id } });
  if (!lineItem) { res.status(404).json({ error: "Charge not found" }); return; }
  if (lineItem.source === "ROOM" || lineItem.source === "DISCOUNT" || isRateBreakfast(lineItem)) { res.status(409).json({ error: "Room charges, the breakfast in the rate and discounts are managed from the room terms, not removed as a charge" }); return; }
  const actor = await resolveActor(tid, req);
  await prisma.$transaction(async (tx) => {
    await tx.folioLineItem.delete({ where: { id: lineItem.id } });
    // A POS bill taken off the room bill goes back to being paid at the POS - otherwise it stays
    // marked "charged to a room" and neither the POS nor reception can clear it (Omega #3412).
    if (lineItem.source === "POS_ORDER" && lineItem.sourceRefId) {
      await tx.posOrder.updateMany({ where: { id: lineItem.sourceRefId, tenantId: tid }, data: { billedToRoomAt: null, billedToRoomBy: null } });
    }
    await syncStayInvoicesForFolio(tx, reservation.folio!.id);
    await syncRoomBilledOrderPayments(tx, reservation.folio!.id);
    await logActivity(tx, tid, reservation.id, "CHARGE_REMOVED", `Charge removed — ${lineItem.label} (KSh ${(Number(lineItem.amount) * Number(lineItem.quantity)).toLocaleString("en-KE", { maximumFractionDigits: 2 })})`, actor);
  });
  res.status(204).send();
});

// What a folio payment is for: "ROOM" (room & stay charges) or the id of a charged-bill
// line. Left out = the whole folio, oldest charges first.
const folioPaymentSchema = paymentSchema.extend({ appliesTo: optionalText(64) });
type FolioPaymentInput = z.infer<typeof folioPaymentSchema>;

/** A payment taken during a stay (before checkout). Shared by the folio's Record
 * payment and by Receipts clearing a bill charged to the room. */
async function recordStayPayment(tid: string, reservationId: string, input: FolioPaymentInput, req: { userId?: string; header?: (name: string) => string | undefined }) {
  const reservation = await prisma.reservation.findFirst({ where: { id: reservationId, tenantId: tid }, include: { room: true, folio: { include: { lineItems: true, payments: true } } } });
  if (!reservation || !reservation.folio) throw Object.assign(new Error("Reservation not found"), { status: 404 });
  if (!["PENDING", "CONFIRMED", "CHECKED_IN"].includes(reservation.status)) throw Object.assign(new Error("Payments can only be recorded before checkout or cancellation"), { status: 409 });
  const resolvedPayment = await resolvePaymentMethod(tid, input.paymentMethodId, input.reference);
  const tax = await taxDefaults(tid);
  const transactionNo = await nextTransactionNo(tid);
  const actor = await resolveActor(tid, req);
  const folioId = reservation.folio.id;
  return prisma.$transaction((tx) => writeStayDeposit(tx, tid, reservation, folioId, input, { reference: resolvedPayment.reference, transactionNo, tax, actor, userId: req.userId }));
}

/** Writes one deposit inside the caller's transaction: checks it against what's owed (the
 * folio once checked in, the stay as booked before that), then the payment, its money-in
 * transaction and the stay's history. Shared by Record deposit and a deposit taken with
 * the booking. */
async function writeStayDeposit(
  tx: Prisma.TransactionClient,
  tid: string,
  reservation: Parameters<typeof expectedStayBalance>[1] & { id: string; status: string; reservationNo: string; customerId: string },
  folioId: string,
  input: FolioPaymentInput,
  ctx: { reference: string | null | undefined; transactionNo: string; tax: TaxFallback | undefined; actor: ActorContext; userId: string | undefined },
) {
  const { tax, userId } = ctx;
  const liveFolio = await tx.folio.findUnique({ where: { id: folioId }, include: { lineItems: true, payments: true } });
  if (!liveFolio) throw Object.assign(new Error("This reservation has no folio on record"), { status: 500 });
  const beforeArrival = reservation.status !== "CHECKED_IN";
  const balance = beforeArrival ? await expectedStayBalance(tx, reservation, liveFolio, tax) : folioTotals(liveFolio, tax).balance;
  if (balance <= 0.01) throw Object.assign(new Error(beforeArrival ? "Nothing is owed on this booking, so there's nothing to take a deposit for" : "Nothing is owed on this stay"), { status: 400 });
  if (input.amount > balance + 0.01) {
    throw Object.assign(new Error(beforeArrival ? `Amount exceeds the ${round2(balance).toFixed(2)} this stay is expected to cost` : `Amount exceeds the balance due of ${round2(balance).toFixed(2)}`), { status: 400 });
  }
  // Before check-in there are no charges to point a payment at: it covers the stay as a whole.
  const target = beforeArrival ? { appliesToLineId: null, appliesToRoom: false } : await paymentTarget(tx, folioId, input.appliesTo, input.amount, tax);
  const created = await tx.folioPayment.create({
    data: { tenantId: tid, folioId, kind: "DEPOSIT", paymentMethodId: input.paymentMethodId, amount: input.amount, reference: ctx.reference, createdBy: userId, ...target },
    include: { paymentMethod: { select: { id: true, name: true, requiresReference: true } } },
  });
  await syncStayInvoicesForFolio(tx, created.folioId);
  await syncRoomBilledOrderPayments(tx, created.folioId);
  // A bill this payment covers is marked paid on the POS right away, not only at checkout.
  await reconcileRoomBilledPosPayments(tx, tid, folioId, tax, userId);
  await tx.transaction.create({
    data: {
      tenantId: tid,
      transactionNo: ctx.transactionNo,
      direction: "IN",
      source: "FOLIO_DEPOSIT",
      locationId: await folioLocationId(tx, created.folioId),
      amount: input.amount,
      paymentMethodId: input.paymentMethodId,
      reference: ctx.reference,
      customerId: reservation.customerId,
      employeeId: userId,
      description: `Deposit — ${reservation.reservationNo}`,
      sourceRefId: created.id,
    },
  });
  await logActivity(tx, tid, reservation.id, "DEPOSIT_RECORDED", `Deposit recorded — ${input.amount}`, ctx.actor);
  return created;
}

receptionRouter.post("/reservations/:id/folio/deposits", async (req, res) => {
  const data = folioPaymentSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "deposit", data.error.flatten()); return; }
  res.status(201).json({ payment: await recordStayPayment(tenantId(req), req.params.id, data.data, req) });
});

receptionRouter.get("/reservations/:id/folio", async (req, res) => {
  const tid = tenantId(req);
  const reservation = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid }, include: reservationInclude });
  if (!reservation || !reservation.folio) { res.status(404).json({ error: "Reservation not found" }); return; }
  res.json({ folio: reservation.folio, totals: folioTotals(reservation.folio, await taxDefaults(tid)) });
});

/** Change how a room is sold — paid (with or without a discount) or
 * complimentary — before or during the stay. Re-prices the folio's write-off
 * line; the room charges themselves never change. */
receptionRouter.patch("/reservations/:id/room-terms", async (req, res) => {
  const data = roomTermsSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "room terms", data.error.flatten()); return; }
  const tid = tenantId(req);
  const current = await prisma.reservation.findFirst({ where: { id: req.params.id, tenantId: tid } });
  if (!current) { res.status(404).json({ error: "Reservation not found" }); return; }
  if (!["PENDING", "CONFIRMED", "CHECKED_IN"].includes(current.status)) { res.status(409).json({ error: "Room terms can only be changed before checkout" }); return; }
  const terms = normalizeTerms(data.data);
  const actor = await resolveActor(tid, req);
  const reservation = await prisma.$transaction(async (tx) => {
    await tx.reservation.update({ where: { id: current.id }, data: { ...terms, updatedBy: req.userId } });
    if (current.status === "CHECKED_IN") await syncRoomAdjustment(tx, tid, current.id, req.userId);
    const summary = terms.roomSaleType === "COMPLIMENTARY" ? "Room marked complimentary" : terms.discountType ? "Room discount applied" : "Room set to paid, no discount";
    await logActivity(tx, tid, current.id, "ROOM_TERMS_CHANGED", summary, actor, {
      reason: terms.complimentaryReason ?? terms.discountReason ?? null,
      changes: changedFields(current as unknown as Record<string, unknown>, terms as unknown as Record<string, unknown>, TERMS_FIELDS),
    });
    return tx.reservation.findUniqueOrThrow({ where: { id: current.id }, include: reservationInclude });
  });
  res.json({ reservation, totals: folioTotals(reservation.folio, await taxDefaults(tid)) });
});

/** Receive payment against credit left when a stay was checked out on credit.
 * Records the payment on the (already settled) folio and the money in the
 * ledger, and brings the customer's balance down. */
/** A payment against what a checked-out stay still owes on credit. Shared by the
 * folio's credit payment and by Receipts clearing a bill charged to the room. */
async function recordCreditPayment(tid: string, reservationId: string, input: FolioPaymentInput, req: { userId?: string; header?: (name: string) => string | undefined }) {
  const reservation = await prisma.reservation.findFirst({ where: { id: reservationId, tenantId: tid }, include: { folio: true } });
  if (!reservation || !reservation.folio) throw Object.assign(new Error("Reservation not found"), { status: 404 });
  const folioId = reservation.folio.id;
  const outstanding = (await folioCreditOutstanding(prisma, tid, [folioId])).get(folioId) ?? 0;
  if (outstanding <= 0.01) throw Object.assign(new Error("This stay has no credit left to pay"), { status: 409 });
  if (input.amount > outstanding + 0.01) throw Object.assign(new Error(`Amount exceeds the credit owing of ${outstanding.toFixed(2)}`), { status: 400 });
  const resolvedPayment = await resolvePaymentMethod(tid, input.paymentMethodId, input.reference);
  const tax = await taxDefaults(tid);
  const transactionNo = await nextTransactionNo(tid);
  const actor = await resolveActor(tid, req);
  // The credit sits on whoever it was charged to — for a stay in a group, the
  // group's billing customer, not the guest in the room.
  const creditOwner = (await prisma.customerCreditEntry.findFirst({ where: { tenantId: tid, folioId, type: "CREDIT" }, select: { customerId: true } }))?.customerId ?? reservation.customerId;
  return prisma.$transaction(async (tx) => {
    const target = await paymentTarget(tx, folioId, input.appliesTo, input.amount, tax);
    const created = await tx.folioPayment.create({
      data: { tenantId: tid, folioId, kind: "SETTLEMENT", paymentMethodId: input.paymentMethodId, amount: input.amount, reference: resolvedPayment.reference, createdBy: req.userId, ...target },
      include: { paymentMethod: { select: { id: true, name: true, requiresReference: true } } },
    });
    await syncStayInvoicesForFolio(tx, created.folioId);
    await syncRoomBilledOrderPayments(tx, created.folioId);
    await tx.transaction.create({
      data: {
        tenantId: tid,
        transactionNo,
        direction: "IN",
        source: "FOLIO_SETTLEMENT",
        locationId: await folioLocationId(tx, created.folioId),
        amount: input.amount,
        paymentMethodId: input.paymentMethodId,
        reference: resolvedPayment.reference,
        customerId: creditOwner,
        employeeId: req.userId,
        description: `Credit payment — ${reservation.reservationNo}`,
        sourceRefId: created.id,
      },
    });
    await applyCustomerBalance(tx, { tenantId: tid, customerId: creditOwner, folioId, delta: -input.amount, type: "REPAYMENT", note: `Payment against stay ${reservation.reservationNo}`, by: req.userId });
    await reconcileRoomBilledPosPayments(tx, tid, folioId, tax, req.userId);
    await logActivity(tx, tid, reservation.id, "CREDIT_PAYMENT", `Credit payment received — ${input.amount}`, actor);
    return created;
  });
}

receptionRouter.post("/reservations/:id/folio/credit-payments", async (req, res) => {
  if (!(await hasPermission(tenantId(req), req.userId, "CREDIT_COLLECT"))) { res.status(403).json({ error: "You are not allowed to clear customer debts - ask the accountant or a manager", code: "CREDIT_COLLECT_REQUIRED" }); return; }
  const data = folioPaymentSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "payment", data.error.flatten()); return; }
  res.status(201).json({ payment: await recordCreditPayment(tenantId(req), req.params.id, data.data, req) });
});

/** Receipts: a bill charged to a room, paid where it was served (e.g. the guest pays
 * the barman). The accountant or a Super Admin records it here; it lands on the
 * folio against that bill - a stay payment while the guest is in, a credit payment
 * after checkout - so the folio shows the bill cleared and the POS marks it paid. */
receptionRouter.post("/room-bills/:orderId/payments", async (req, res) => {
  const tid = tenantId(req);
  const allowed = (await isSuperAdminUser(tid, req.userId)) || (await hasPermission(tid, req.userId, "CREDIT_COLLECT"));
  if (!allowed) { res.status(403).json({ error: "Only the accountant or a Super Admin can clear a room bill here" }); return; }
  const data = paymentSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "payment", data.error.flatten()); return; }
  const line = await prisma.folioLineItem.findFirst({
    where: { tenantId: tid, source: "POS_ORDER", sourceRefId: req.params.orderId },
    select: { id: true, folio: { select: { reservation: { select: { id: true, status: true } } } } },
  });
  if (!line?.folio.reservation) { res.status(404).json({ error: "This bill isn't on a room folio" }); return; }
  const { id: reservationId, status } = line.folio.reservation;
  const input = { ...data.data, appliesTo: line.id };
  if (["PENDING", "CONFIRMED", "CHECKED_IN"].includes(status)) {
    res.status(201).json({ payment: await recordStayPayment(tid, reservationId, input, req) });
  } else if (status === "CHECKED_OUT") {
    res.status(201).json({ payment: await recordCreditPayment(tid, reservationId, input, req) });
  } else {
    res.status(409).json({ error: "This stay was cancelled; its room bills can't take payments" });
  }
});

// ============================================================================
// Groups — a party booked together (a company sending staff, a wedding, a
// tour). Each room is still its own reservation with its own folio, guests
// and terms, so any mix works: one person per room, several to a room, or a
// shared room. The group adds one billing customer and a single checkout /
// payment for all of its rooms.
// ============================================================================

const groupRoomSchema = z.object({
  roomId: z.string().cuid(),
  // Who the room is registered to; defaults to the group's billing customer.
  customerId: z.string().cuid().optional(),
  mealPlan: z.enum(MEAL_PLANS).default("ROOM_ONLY"),
  rateId: z.string().trim().min(1).optional(),
  quantityOverride: z.coerce.number().positive().optional(),
  adults: z.coerce.number().int().min(1).default(1),
  children: z.coerce.number().int().min(0).default(0),
  // Everyone sleeping in the room, by name.
  guests: z.array(z.object({ name: z.string().trim().min(1).max(120), idNumber: optionalText(40) })).max(30).default([]),
  notes: optionalText(500),
  // A room can arrive/leave on different dates from the rest of the party.
  checkIn: z.coerce.date().optional(),
  checkOut: z.coerce.date().optional(),
  // Its own terms; otherwise the group's defaults apply.
  terms: roomTermsSchema.optional(),
});
const groupBookingFields = {
  checkIn: z.coerce.date(),
  checkOut: z.coerce.date(),
  source: z.enum(RESERVATION_SOURCES).default("CORPORATE"),
  status: z.enum(["PENDING", "CONFIRMED", "CHECKED_IN"]).default("PENDING"),
  terms: roomTermsSchema.optional(),
  rooms: z.array(groupRoomSchema).min(1).max(200),
};
const groupCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  customerId: z.string().cuid(),
  notes: optionalText(500),
  ...groupBookingFields,
});
const groupAddRoomsSchema = z.object(groupBookingFields);
const groupPatchSchema = z.object({ name: z.string().trim().min(1).max(120).optional(), notes: optionalText(500), customerId: z.string().cuid().optional() });
const groupPaymentsSchema = z.object({ payments: z.array(paymentSchema).max(10).default([]) });
const groupCheckoutSchema = groupPaymentsSchema.extend({ reservationIds: z.array(z.string().cuid()).optional(), ...creditFields });
const groupCheckInSchema = z.object({ reservationIds: z.array(z.string().cuid()).optional() });

const GROUP_TX = { timeout: 120_000, maxWait: 15_000 } as const;

type GroupRoomInput = z.infer<typeof groupRoomSchema>;

/** Checks every requested room is bookable for its dates before anything is
 * written, so a 40-room party either goes in whole or not at all. */
async function prepareGroupRooms(tid: string, defaults: { checkIn: Date; checkOut: Date; terms?: z.infer<typeof roomTermsSchema> }, rows: GroupRoomInput[], billingCustomerId: string) {
  const ids = rows.map((r) => r.roomId);
  if (new Set(ids).size !== ids.length) throw Object.assign(new Error("The same room is listed twice"), { status: 400 });
  const [rooms, customers] = await Promise.all([
    prisma.room.findMany({ where: { id: { in: ids }, tenantId: tid }, include: { roomType: true } }),
    prisma.customer.findMany({ where: { tenantId: tid, id: { in: [...new Set([billingCustomerId, ...rows.flatMap((r) => (r.customerId ? [r.customerId] : []))])] } }, select: { id: true } }),
  ]);
  const roomById = new Map(rooms.map((r) => [r.id, r]));
  const customerIds = new Set(customers.map((c) => c.id));
  const tax = await taxDefaults(tid);
  const prepared: { row: GroupRoomInput; room: (typeof rooms)[number]; checkIn: Date; checkOut: Date; customerId: string; charge: RoomCharge }[] = [];
  for (const row of rows) {
    const room = roomById.get(row.roomId);
    if (!room) throw Object.assign(new Error("One of the rooms is not from this property"), { status: 400 });
    if (room.status !== "VACANT" || room.cleanliness !== "CLEAN") throw Object.assign(new Error(`Room ${room.number} isn't clean and vacant`), { status: 409 });
    const checkIn = row.checkIn ?? defaults.checkIn;
    const checkOut = row.checkOut ?? defaults.checkOut;
    if (checkOut <= checkIn) throw Object.assign(new Error(`Room ${room.number}: check-out must be after check-in`), { status: 400 });
    const customerId = row.customerId ?? billingCustomerId;
    if (!customerIds.has(customerId)) throw Object.assign(new Error(`Room ${room.number}: guest not found`), { status: 400 });
    if (!(await roomIsAvailable({ tenantId: tid, roomId: room.id, checkIn, checkOut }))) throw Object.assign(new Error(`Room ${room.number} is already booked for those dates`), { status: 409 });
    const charge = await resolveRoomCharge(prisma, room, { rateId: row.rateId, headcount: row.adults + row.children, quantityOverride: row.quantityOverride }, checkIn, checkOut, tax);
    prepared.push({ row, room, checkIn, checkOut, customerId, charge });
  }
  return prepared;
}

/** Writes one group's rooms: reservation + folio (+ room charges if checking in) + guests. */
async function bookGroupRooms(
  tx: Prisma.TransactionClient,
  tid: string,
  actor: ActorContext,
  userId: string | undefined,
  group: { id: string; name: string },
  prepared: Awaited<ReturnType<typeof prepareGroupRooms>>,
  args: { status: "PENDING" | "CONFIRMED" | "CHECKED_IN"; source: (typeof RESERVATION_SOURCES)[number]; defaultTerms?: z.infer<typeof roomTermsSchema>; numbers: { reservationNo: string; folioNo: string }[] },
) {
  const baseTerms = args.defaultTerms ?? { roomSaleType: "PAID" as const, discountValue: 0 };
  for (const [index, item] of prepared.entries()) {
    const { row, room, checkIn, checkOut, customerId, charge } = item;
    const terms = normalizeTerms(row.terms ?? baseTerms);
    const created = await tx.reservation.create({
      data: {
        tenantId: tid, reservationNo: args.numbers[index].reservationNo, groupId: group.id, customerId, roomId: room.id, source: args.source,
        checkIn, checkOut, adults: row.adults, children: row.children, mealPlan: row.mealPlan, rateId: charge.rateId, rateName: charge.rateName, agreedPrice: charge.unitPrice, ...rateMealPlan(charge), notes: row.notes,
        status: args.status, createdBy: userId, locationId: actor.locationId, ...terms,
      },
    });
    const folio = await tx.folio.create({ data: { tenantId: tid, folioNo: args.numbers[index].folioNo, reservationId: created.id } });
    if (row.guests.length > 0) {
      await tx.reservationGuest.createMany({ data: row.guests.map((g) => ({ tenantId: tid, reservationId: created.id, name: g.name, idNumber: g.idNumber, addedBy: userId })) });
    }
    await logActivity(tx, tid, created.id, "CREATED", `Reservation created for group ${group.name}`, actor);
    if (args.status === "CHECKED_IN") {
      await tx.room.update({ where: { id: room.id }, data: { status: "OCCUPIED" } });
      await addRoomLine(tx, charge, { tenantId: tid, folioId: folio.id, label: charge.label, quantity: charge.quantity, createdBy: userId });
      await syncRoomAdjustment(tx, tid, created.id, userId);
      await logActivity(tx, tid, created.id, "CHECKED_IN", "Checked in", actor);
    }
  }
}

const groupReservationInclude = {
  customer: true,
  room: { include: { roomType: true } },
  additionalGuests: { orderBy: { addedAt: "asc" as const } },
  folio: {
    include: {
      lineItems: { orderBy: { createdAt: "asc" as const } },
      payments: { include: { paymentMethod: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" as const } },
    },
  },
};

async function groupSummary(tid: string, reservations: { status: string; adults: number; children: number; additionalGuests?: unknown[]; folio: { id: string; creditAmount: unknown; lineItems: FolioLineForTax[]; payments: { amount: unknown }[] } | null }[]) {
  const live = reservations.filter((r) => r.status !== "CANCELLED" && r.status !== "NO_SHOW");
  const tax = await taxDefaults(tid);
  const totals = live.reduce((sum, r) => {
    const t = folioTotals(r.folio, tax);
    return { charges: sum.charges + t.charges, paid: sum.paid + t.paid, balance: sum.balance + t.balance };
  }, { charges: 0, paid: 0, balance: 0 });
  const outstanding = await folioCreditOutstanding(prisma, tid, live.flatMap((r) => (r.folio && Number(r.folio.creditAmount) > 0 ? [r.folio.id] : [])));
  return {
    rooms: live.length,
    pending: live.filter((r) => r.status === "PENDING" || r.status === "CONFIRMED").length,
    checkedIn: live.filter((r) => r.status === "CHECKED_IN").length,
    checkedOut: live.filter((r) => r.status === "CHECKED_OUT").length,
    guests: live.reduce((sum, r) => sum + r.adults + r.children, 0),
    charges: round2(totals.charges),
    paid: round2(totals.paid),
    balance: round2(totals.balance),
    creditOutstanding: round2([...outstanding.values()].reduce((sum, v) => sum + Math.max(0, v), 0)),
  };
}

async function groupDetail(tid: string, id: string) {
  const group = await prisma.reservationGroup.findFirst({
    where: { id, tenantId: tid },
    include: { customer: true, reservations: { include: groupReservationInclude, orderBy: { room: { number: "asc" } } } },
  });
  if (!group) return null;
  const outstanding = await folioCreditOutstanding(prisma, tid, group.reservations.flatMap((r) => (r.folio && Number(r.folio.creditAmount) > 0 ? [r.folio.id] : [])));
  return {
    ...group,
    reservations: group.reservations.map((r) => (r.folio ? { ...r, folio: { ...r.folio, creditOutstanding: outstanding.get(r.folio.id) ?? 0 } } : r)),
    summary: await groupSummary(tid, group.reservations),
  };
}

function sendStatusError(res: { status: (code: number) => { json: (value: unknown) => unknown } }, error: unknown) {
  if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return true; }
  return false;
}

receptionRouter.post("/groups", async (req, res, next) => {
  const data = groupCreateSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "group", data.error.flatten()); return; }
  if (data.data.checkOut <= data.data.checkIn) { res.status(400).json({ error: "Check-out must be after check-in" }); return; }
  const tid = tenantId(req);
  try {
    const billing = await prisma.customer.findFirst({ where: { id: data.data.customerId, tenantId: tid }, select: { id: true } });
    if (!billing) { res.status(400).json({ error: "Choose the billing customer from this property" }); return; }
    const prepared = await prepareGroupRooms(tid, data.data, data.data.rooms, billing.id);
    const actor = await resolveActor(tid, req);
    const deskError = await deskSellsRoomsError(tid, actor.locationId);
    if (deskError) throw Object.assign(new Error(deskError), { status: 409 });
    const groupNo = await nextGroupNo(tid);
    const numbers: { reservationNo: string; folioNo: string }[] = [];
    for (let i = 0; i < prepared.length; i++) numbers.push({ reservationNo: await nextReservationNo(tid), folioNo: await nextFolioNo(tid) });
    const groupId = await prisma.$transaction(async (tx) => {
      const group = await tx.reservationGroup.create({ data: { tenantId: tid, groupNo, name: data.data.name, customerId: billing.id, notes: data.data.notes, createdBy: req.userId } });
      await bookGroupRooms(tx, tid, actor, req.userId, group, prepared, { status: data.data.status, source: data.data.source, defaultTerms: data.data.terms, numbers });
      return group.id;
    }, GROUP_TX);
    res.status(201).json({ group: await groupDetail(tid, groupId) });
  } catch (error) {
    if (sendStatusError(res, error)) return;
    next(error);
  }
});

receptionRouter.get("/groups", async (req, res) => {
  const tid = tenantId(req);
  const search = optionalText(120).safeParse(req.query.search);
  const groups = await prisma.reservationGroup.findMany({
    where: {
      tenantId: tid,
      ...(search.success && search.data ? { OR: [
        { name: { contains: search.data, mode: "insensitive" } },
        { groupNo: { contains: search.data, mode: "insensitive" } },
        { customer: { firstName: { contains: search.data, mode: "insensitive" } } },
        { customer: { lastName: { contains: search.data, mode: "insensitive" } } },
      ] } : {}),
    },
    include: { customer: true, reservations: { select: { status: true, adults: true, children: true, folio: { include: { lineItems: true, payments: true } } } } },
    orderBy: { createdAt: "desc" },
  });
  res.json({ groups: await Promise.all(groups.map(async ({ reservations, ...group }) => ({ ...group, summary: await groupSummary(tid, reservations) }))) });
});

receptionRouter.get("/groups/:id", async (req, res) => {
  const group = await groupDetail(tenantId(req), req.params.id);
  if (!group) { res.status(404).json({ error: "Group not found" }); return; }
  res.json({ group });
});

receptionRouter.patch("/groups/:id", async (req, res) => {
  const data = groupPatchSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "group", data.error.flatten()); return; }
  const tid = tenantId(req);
  const found = await prisma.reservationGroup.findFirst({ where: { id: req.params.id, tenantId: tid }, select: { id: true } });
  if (!found) { res.status(404).json({ error: "Group not found" }); return; }
  if (data.data.customerId && !(await prisma.customer.findFirst({ where: { id: data.data.customerId, tenantId: tid }, select: { id: true } }))) { res.status(400).json({ error: "Choose the billing customer from this property" }); return; }
  await prisma.reservationGroup.update({ where: { id: found.id }, data: data.data });
  res.json({ group: await groupDetail(tid, found.id) });
});

/** Add more rooms to a group that already exists (more people arriving). */
receptionRouter.post("/groups/:id/rooms", async (req, res, next) => {
  const data = groupAddRoomsSchema.safeParse(req.body);
  if (!data.success) { invalid(res, "rooms", data.error.flatten()); return; }
  if (data.data.checkOut <= data.data.checkIn) { res.status(400).json({ error: "Check-out must be after check-in" }); return; }
  const tid = tenantId(req);
  try {
    const group = await prisma.reservationGroup.findFirst({ where: { id: req.params.id, tenantId: tid } });
    if (!group) { res.status(404).json({ error: "Group not found" }); return; }
    const prepared = await prepareGroupRooms(tid, data.data, data.data.rooms, group.customerId);
    const actor = await resolveActor(tid, req);
    const deskError = await deskSellsRoomsError(tid, actor.locationId);
    if (deskError) throw Object.assign(new Error(deskError), { status: 409 });
    const numbers: { reservationNo: string; folioNo: string }[] = [];
    for (let i = 0; i < prepared.length; i++) numbers.push({ reservationNo: await nextReservationNo(tid), folioNo: await nextFolioNo(tid) });
    await prisma.$transaction((tx) => bookGroupRooms(tx, tid, actor, req.userId, group, prepared, { status: data.data.status, source: data.data.source, defaultTerms: data.data.terms, numbers }), GROUP_TX);
    res.status(201).json({ group: await groupDetail(tid, group.id) });
  } catch (error) {
    if (sendStatusError(res, error)) return;
    next(error);
  }
});

/** Check in the group's waiting rooms (all of them, or the chosen ones). */
receptionRouter.post("/groups/:id/check-in", async (req, res, next) => {
  const data = groupCheckInSchema.safeParse(req.body ?? {});
  if (!data.success) { invalid(res, "check-in", data.error.flatten()); return; }
  const tid = tenantId(req);
  try {
    const group = await prisma.reservationGroup.findFirst({ where: { id: req.params.id, tenantId: tid }, select: { id: true } });
    if (!group) { res.status(404).json({ error: "Group not found" }); return; }
    const waiting = await prisma.reservation.findMany({
      where: { groupId: group.id, tenantId: tid, status: { in: ["PENDING", "CONFIRMED"] }, ...(data.data.reservationIds ? { id: { in: data.data.reservationIds } } : {}) },
      include: { room: { include: { roomType: true } }, folio: true },
    });
    if (waiting.length === 0) { res.status(409).json({ error: "No waiting rooms to check in" }); return; }
    const actor = await resolveActor(tid, req);
    const tax = await taxDefaults(tid);
    await prisma.$transaction(async (tx) => {
      for (const current of waiting) {
        await tx.reservation.update({ where: { id: current.id }, data: { status: "CHECKED_IN", updatedBy: req.userId } });
        await tx.room.update({ where: { id: current.roomId }, data: { status: "OCCUPIED" } });
        if (current.folio) {
          const charge = await resolveRoomCharge(tx, current.room, { rateId: current.rateId, mealPlan: current.rateId ? undefined : current.mealPlan, headcount: current.adults + current.children, agreedPrice: current.agreedPrice }, current.checkIn, current.checkOut, tax);
          await addRoomLine(tx, charge, { tenantId: tid, folioId: current.folio.id, label: charge.label, quantity: charge.quantity, createdBy: req.userId });
          await syncRoomAdjustment(tx, tid, current.id, req.userId);
        }
        await logActivity(tx, tid, current.id, "CHECKED_IN", "Checked in with the group", actor);
      }
    }, GROUP_TX);
    res.json({ group: await groupDetail(tid, group.id) });
  } catch (error) {
    if (sendStatusError(res, error)) return;
    next(error);
  }
});

/** Spread payments over rooms in order: each payment fills the first room's
 * balance, then the next, and so on. Returns one allocation per (payment, room). */
function allocatePayments(rooms: { id: string; due: number }[], payments: { paymentMethodId: string; amount: number; reference?: string }[]) {
  const remaining = new Map(rooms.map((r) => [r.id, r.due]));
  const allocations: { roomId: string; paymentMethodId: string; amount: number; reference?: string }[] = [];
  for (const payment of payments) {
    let left = round2(payment.amount);
    for (const room of rooms) {
      if (left <= 0.004) break;
      const due = remaining.get(room.id) ?? 0;
      if (due <= 0.004) continue;
      const take = round2(Math.min(left, due));
      allocations.push({ roomId: room.id, paymentMethodId: payment.paymentMethodId, amount: take, reference: payment.reference });
      remaining.set(room.id, round2(due - take));
      left = round2(left - take);
    }
  }
  return { allocations, remaining };
}

async function resolvePaymentRows(tid: string, payments: { paymentMethodId: string; amount: number; reference?: string }[]) {
  const seen = new Set<string>();
  const resolved: { paymentMethodId: string; amount: number; reference?: string }[] = [];
  for (const payment of payments) {
    const checked = await resolvePaymentMethod(tid, payment.paymentMethodId, payment.reference);
    if (checked.reference) {
      const key = checked.reference.toUpperCase();
      if (seen.has(key)) throw Object.assign(new Error(`Transaction code ${checked.reference} appears more than once in this payment`), { status: 400 });
      seen.add(key);
    }
    resolved.push({ ...payment, reference: checked.reference });
  }
  return resolved;
}

/** Check the whole group (or the chosen rooms) out at once: payments — cash,
 * card, one company card, any mix — are spread across the rooms, and whatever
 * isn't paid is completed on credit against the billing customer, with a
 * reason and expected payment date, ready to be invoiced. */
receptionRouter.post("/groups/:id/checkout", async (req, res, next) => {
  const data = groupCheckoutSchema.safeParse(req.body ?? {});
  if (!data.success) { invalid(res, "group checkout", data.error.flatten()); return; }
  const tid = tenantId(req);
  try {
    const group = await prisma.reservationGroup.findFirst({ where: { id: req.params.id, tenantId: tid } });
    if (!group) { res.status(404).json({ error: "Group not found" }); return; }
    const targets = (await prisma.reservation.findMany({
      where: { groupId: group.id, tenantId: tid, status: "CHECKED_IN", ...(data.data.reservationIds ? { id: { in: data.data.reservationIds } } : {}) },
      include: { customer: true, room: true, folio: { include: { lineItems: true, payments: true } } },
    })).sort((a, b) => a.room.number.localeCompare(b.room.number, undefined, { numeric: true }));
    if (targets.length === 0) { res.status(409).json({ error: "No checked-in rooms to check out" }); return; }
    if (targets.some((r) => !r.folio)) { res.status(500).json({ error: "A room in this group has no folio on record" }); return; }

    const payments = await resolvePaymentRows(tid, data.data.payments);
    const groupTax = await taxDefaults(tid);
    const rooms = targets.map((r) => ({ id: r.id, due: Math.max(0, round2(folioTotals(r.folio, groupTax).balance)) }));
    const dueTotal = round2(rooms.reduce((sum, r) => sum + r.due, 0));
    const paidTotal = round2(payments.reduce((sum, p) => sum + p.amount, 0));
    if (paidTotal > dueTotal + 0.01) { res.status(400).json({ error: `Payments of ${paidTotal.toFixed(2)} exceed the balance due of ${dueTotal.toFixed(2)}` }); return; }
    const shortfall = round2(dueTotal - paidTotal);
    if (shortfall > 0.01 && ((data.data.creditReason ?? "").length < 3 || !data.data.creditExpectedAt)) {
      res.status(409).json({ error: `A balance of ${shortfall.toFixed(2)} remains — pay it, or complete on credit with a reason and an expected payment date`, code: "BALANCE_DUE", balance: shortfall });
      return;
    }
    const { allocations, remaining } = allocatePayments(rooms, payments);
    const transactionNos: string[] = [];
    for (let i = 0; i < allocations.length; i++) transactionNos.push(await nextTransactionNo(tid));
    const actor = await resolveActor(tid, req);
    const byId = new Map(targets.map((r) => [r.id, r]));

    await prisma.$transaction(async (tx) => {
      for (const [index, alloc] of allocations.entries()) {
        const reservation = byId.get(alloc.roomId)!;
        const created = await tx.folioPayment.create({ data: { tenantId: tid, folioId: reservation.folio!.id, kind: "SETTLEMENT", paymentMethodId: alloc.paymentMethodId, amount: alloc.amount, reference: alloc.reference, createdBy: req.userId } });
        await syncStayInvoicesForFolio(tx, created.folioId);
        await syncRoomBilledOrderPayments(tx, created.folioId);
        await tx.transaction.create({
          data: {
            tenantId: tid, transactionNo: transactionNos[index], direction: "IN", source: "FOLIO_SETTLEMENT", amount: alloc.amount, locationId: await folioLocationId(tx, created.folioId),
            paymentMethodId: alloc.paymentMethodId, reference: alloc.reference, customerId: group.customerId, employeeId: req.userId,
            description: `Group checkout ${group.groupNo} — ${reservation.reservationNo}`, sourceRefId: created.id,
          },
        });
        await logActivity(tx, tid, reservation.id, "PAYMENT_RECORDED", `Settlement recorded with the group — ${alloc.amount}`, actor);
      }
      for (const reservation of targets) {
        const credit = round2(remaining.get(reservation.id) ?? 0);
        const onCredit = credit > 0.01;
        await reconcileRoomBilledPosPayments(tx, tid, reservation.folio!.id, groupTax, req.userId);
        await tx.folio.update({
          where: { id: reservation.folio!.id },
          data: onCredit ? { status: "SETTLED", creditAmount: credit, creditReason: data.data.creditReason, creditExpectedAt: data.data.creditExpectedAt } : { status: "SETTLED" },
        });
        if (onCredit) {
          await applyCustomerBalance(tx, { tenantId: tid, customerId: group.customerId, folioId: reservation.folio!.id, delta: credit, type: "CREDIT", note: `Group ${group.groupNo} — stay ${reservation.reservationNo} checked out on credit`, by: req.userId });
        }
        await tx.reservation.update({ where: { id: reservation.id }, data: { status: "CHECKED_OUT", updatedBy: req.userId } });
        await freeRoom(tx, tid, reservation.roomId, `${reservation.customer.firstName} ${reservation.customer.lastName}`, "checked out with the group", reservation.id);
        await logActivity(tx, tid, reservation.id, "CHECKED_OUT", onCredit ? `Checked out with the group on credit (${credit.toFixed(2)} owing)` : "Checked out with the group", actor, onCredit ? { alwaysLog: true, reason: data.data.creditReason ?? null } : {});
      }
    }, GROUP_TX);
    res.json({ group: await groupDetail(tid, group.id) });
  } catch (error) {
    if (sendStatusError(res, error)) return;
    next(error);
  }
});

/** Receive payment against the credit a group was checked out on. Spread over
 * the rooms with credit outstanding, oldest expected date first. */
receptionRouter.post("/groups/:id/credit-payments", async (req, res, next) => {
  if (!(await hasPermission(tenantId(req), req.userId, "CREDIT_COLLECT"))) { res.status(403).json({ error: "You are not allowed to clear customer debts - ask the accountant or a manager", code: "CREDIT_COLLECT_REQUIRED" }); return; }
  const data = groupPaymentsSchema.safeParse(req.body ?? {});
  if (!data.success || data.data.payments.length === 0) { invalid(res, "payment", data.success ? { payments: ["Add at least one payment"] } : data.error.flatten()); return; }
  const tid = tenantId(req);
  try {
    const group = await prisma.reservationGroup.findFirst({ where: { id: req.params.id, tenantId: tid } });
    if (!group) { res.status(404).json({ error: "Group not found" }); return; }
    const stays = await prisma.reservation.findMany({ where: { groupId: group.id, tenantId: tid, folio: { creditAmount: { gt: 0 } } }, include: { room: true, folio: true } });
    const outstanding = await folioCreditOutstanding(prisma, tid, stays.map((r) => r.folio!.id));
    const owing = stays
      .map((r) => ({ reservation: r, due: Math.max(0, outstanding.get(r.folio!.id) ?? 0) }))
      .filter((r) => r.due > 0.01)
      .sort((a, b) => (a.reservation.folio!.creditExpectedAt?.getTime() ?? Infinity) - (b.reservation.folio!.creditExpectedAt?.getTime() ?? Infinity) || a.reservation.room.number.localeCompare(b.reservation.room.number, undefined, { numeric: true }));
    const owingTotal = round2(owing.reduce((sum, r) => sum + r.due, 0));
    if (owingTotal <= 0.01) { res.status(409).json({ error: "This group has no credit left to pay" }); return; }
    const payments = await resolvePaymentRows(tid, data.data.payments);
    const paidTotal = round2(payments.reduce((sum, p) => sum + p.amount, 0));
    if (paidTotal > owingTotal + 0.01) { res.status(400).json({ error: `Payments of ${paidTotal.toFixed(2)} exceed the credit owing of ${owingTotal.toFixed(2)}` }); return; }
    const { allocations } = allocatePayments(owing.map((r) => ({ id: r.reservation.id, due: r.due })), payments);
    const transactionNos: string[] = [];
    for (let i = 0; i < allocations.length; i++) transactionNos.push(await nextTransactionNo(tid));
    const actor = await resolveActor(tid, req);
    const byId = new Map(owing.map((r) => [r.reservation.id, r.reservation]));
    await prisma.$transaction(async (tx) => {
      for (const [index, alloc] of allocations.entries()) {
        const reservation = byId.get(alloc.roomId)!;
        const created = await tx.folioPayment.create({ data: { tenantId: tid, folioId: reservation.folio!.id, kind: "SETTLEMENT", paymentMethodId: alloc.paymentMethodId, amount: alloc.amount, reference: alloc.reference, createdBy: req.userId } });
        await syncStayInvoicesForFolio(tx, created.folioId);
        await syncRoomBilledOrderPayments(tx, created.folioId);
        await tx.transaction.create({
          data: {
            tenantId: tid, transactionNo: transactionNos[index], direction: "IN", source: "FOLIO_SETTLEMENT", amount: alloc.amount, locationId: await folioLocationId(tx, created.folioId),
            paymentMethodId: alloc.paymentMethodId, reference: alloc.reference, customerId: group.customerId, employeeId: req.userId,
            description: `Group credit payment ${group.groupNo} — ${reservation.reservationNo}`, sourceRefId: created.id,
          },
        });
        await applyCustomerBalance(tx, { tenantId: tid, customerId: group.customerId, folioId: reservation.folio!.id, delta: -alloc.amount, type: "REPAYMENT", note: `Group ${group.groupNo} payment against stay ${reservation.reservationNo}`, by: req.userId });
        await logActivity(tx, tid, reservation.id, "CREDIT_PAYMENT", `Credit payment received with the group — ${alloc.amount}`, actor);
      }
    }, GROUP_TX);
    res.status(201).json({ group: await groupDetail(tid, group.id) });
  } catch (error) {
    if (sendStatusError(res, error)) return;
    next(error);
  }
});
