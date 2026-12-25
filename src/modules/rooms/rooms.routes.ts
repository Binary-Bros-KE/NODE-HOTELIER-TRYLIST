import { HousekeepingError, loadActor } from "../../lib/housekeeping.js";
import { Router } from "express";
import { logActivityAfter, changedFields, fieldLabels } from "../../lib/activity.js";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { prisma } from "../../lib/prisma.js";
import { ensureSystemUnits } from "../../lib/systemUnits.js";
import { requireModule } from "../../middleware/tenantContext.js";

// Room inventory is shared with Reception: a room created here is immediately
// selectable for reservations, check-in, and check-out.
export const roomsRouter = Router();
roomsRouter.use(requireModule("ROOMS"));

const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optionalText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().max(max).optional());
const blankToNull = (v: unknown) => (typeof v === "string" && v.trim() === "" ? null : v);
// null = "not set": tax inherited from the business default — same convention as MenuItem/Service.
const nullableRate = z.preprocess(blankToNull, z.coerce.number().min(0).max(100).nullable());
const nullableEnum = <T extends readonly [string, ...string[]]>(values: T) => z.preprocess(blankToNull, z.enum(values).nullable());

// A room type is sold either at one price (baseRate + priceUnitId) or by
// rate variants, each with its own name, price and unit of measure. With
// variants the single price is meaningless and is stored as 0.
// mealPlan: what the rate includes - drives the breakfast list. Optional so an older app
// build saving a room type leaves the rate's existing meal plan alone.
// breakfastAdults: adult breakfasts the price includes per night (billed apart, for the
// restaurant); optional for the same reason.
const rateSchema = z.object({ name: z.string().trim().min(1).max(60), price: z.coerce.number().nonnegative(), unitId: z.string().trim().min(1), mealPlan: z.enum(["ROOM_ONLY", "BED_AND_BREAKFAST", "HALF_BOARD", "FULL_BOARD"]).optional(), breakfastAdults: z.coerce.number().int().min(0).max(20).optional() });
const ratesSchema = z
  .array(rateSchema)
  .max(30)
  .refine((rates) => new Set(rates.map((r) => r.name.toLowerCase())).size === rates.length, "Each rate needs a different name");

// NOTE: fields with .default() must NOT also go through .partial() for
// updates — Zod re-applies the default whenever the key is simply absent
// from the input (not just when explicitly undefined), so a partial schema
// built from a defaults-bearing object silently resets every omitted
// default-bearing field on every PATCH. Create and update get separate
// schemas instead: defaults only apply on create, updates leave omitted
// fields untouched.
const roomSchema = z.object({
  number: z.string().trim().min(1).max(20),
  name: z.string().trim().max(80).optional(),
  roomTypeId: z.string().cuid(),
  floor: optionalText(30),
  wing: optionalText(30),
  notes: optionalText(500),
  capacity: z.coerce.number().int().min(1).default(2),
  // Omitted for room types sold by rate variant (their variants carry the price).
  nightlyRate: z.coerce.number().nonnegative().optional(),
  status: z.enum(["VACANT", "OCCUPIED", "OUT_OF_SERVICE"]).default("VACANT"),
  cleanliness: z.enum(["CLEAN", "DIRTY", "INSPECTING"]).default("CLEAN"),
});
const roomUpdateSchema = z.object({
  number: z.string().trim().min(1).max(20).optional(),
  name: optionalText(80),
  roomTypeId: z.string().cuid().optional(),
  floor: optionalText(30),
  wing: optionalText(30),
  notes: optionalText(500),
  capacity: z.coerce.number().int().min(1).optional(),
  nightlyRate: z.coerce.number().nonnegative().optional(),
  status: z.enum(["VACANT", "OCCUPIED", "OUT_OF_SERVICE"]).optional(),
  cleanliness: z.enum(["CLEAN", "DIRTY", "INSPECTING"]).optional(),
});
const roomTypeSchema = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(240).optional(),
  capacity: z.coerce.number().int().min(1),
  baseRate: z.coerce.number().nonnegative().optional(),
  priceUnitId: z.string().trim().min(1).optional(),
  amenities: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
  // Same tax model as MenuItem/Service: all null = inherit the tenant's
  // BusinessProfile default; an override applies to every rate variant.
  taxRate: nullableRate.optional(),
  taxMode: nullableEnum(["INCLUSIVE", "EXCLUSIVE"] as const).optional(),
  taxTreatment: nullableEnum(["STANDARD", "ZERO_RATED", "EXEMPT"] as const).optional(),
  isActive: z.boolean().default(true),
  rates: ratesSchema.optional(),
});
const roomTypeUpdateSchema = z.object({
  name: z.string().trim().min(2).max(60).optional(),
  description: z.string().trim().max(240).optional(),
  capacity: z.coerce.number().int().min(1).optional(),
  baseRate: z.coerce.number().nonnegative().optional(),
  priceUnitId: z.string().trim().min(1).nullable().optional(),
  amenities: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  taxRate: nullableRate.optional(),
  taxMode: nullableEnum(["INCLUSIVE", "EXCLUSIVE"] as const).optional(),
  taxTreatment: nullableEnum(["STANDARD", "ZERO_RATED", "EXEMPT"] as const).optional(),
  isActive: z.boolean().optional(),
  rates: ratesSchema.optional(),
});

function tenantId(req: { tenantId?: string }): string {
  if (!req.tenantId) throw new Error("Tenant context is required");
  return req.tenantId;
}

async function assertActiveRoomType(roomTypeId: string, tid: string) {
  const type = await prisma.roomType.findFirst({ where: { id: roomTypeId, tenantId: tid, isActive: true }, select: { id: true } });
  if (!type) throw Object.assign(new Error("Choose an active room type from the property catalog"), { status: 400 });
}

const roomTypeFields = {
  id: true,
  name: true,
  description: true,
  capacity: true,
  baseRate: true,
  priceUnitId: true,
  priceUnit: { select: { id: true, name: true, systemKey: true, measurementKind: true } },
  amenities: true,
  taxRate: true,
  taxMode: true,
  taxTreatment: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  createdBy: true,
  updatedBy: true,
  createdByEmployee: { select: { id: true, firstName: true, lastName: true } },
  updatedByEmployee: { select: { id: true, firstName: true, lastName: true } },
  rates: { select: { id: true, name: true, price: true, mealPlan: true, breakfastAdults: true, unitId: true, unit: { select: { id: true, name: true, systemKey: true, measurementKind: true } } }, orderBy: { name: "asc" as const } },
} satisfies Prisma.RoomTypeSelect;

// Any unit works for room pricing now, built-in or a tenant's own — the only
// real requirement is that it declares HOW it's measured (measurementKind),
// since that's what drives the check-in/check-out auto-calculation.
async function assertUnits(tid: string, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return;
  await ensureSystemUnits(prisma, tid);
  const found = await prisma.unitOfMeasure.count({ where: { tenantId: tid, id: { in: wanted }, measurementKind: { not: null } } });
  if (found !== wanted.length) throw Object.assign(new Error("Choose a unit that has a measurement type set (Hours, Minutes, Days, Headcount or Each) — set one on it under Units of Measure first"), { status: 400 });
}

roomsRouter.get("/types", async (req, res) => res.json({ types: await prisma.roomType.findMany({ where: { tenantId: tenantId(req) }, select: roomTypeFields, orderBy: [{ isActive: "desc" }, { name: "asc" }] }) }));

roomsRouter.post("/types", async (req, res, next) => {
  const parsed = roomTypeSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid room type", details: parsed.error.flatten() }); return; }
  const { rates, baseRate, priceUnitId, ...data } = parsed.data;
  const tid = tenantId(req);
  try {
    const hasRates = Boolean(rates?.length);
    if (!hasRates && (baseRate === undefined || !priceUnitId)) { res.status(400).json({ error: "Set a price and unit of measure, or add at least one rate variant" }); return; }
    await assertUnits(tid, [priceUnitId, ...(rates ?? []).map((r) => r.unitId)]);
    const type = await prisma.$transaction(async (tx) => {
      const created = await tx.roomType.create({ data: { tenantId: tid, createdBy: req.userId, ...data, baseRate: hasRates ? 0 : baseRate ?? 0, priceUnitId: hasRates ? null : priceUnitId ?? null } });
      if (rates?.length) await tx.roomRate.createMany({ data: rates.map((r) => ({ tenantId: tid, roomTypeId: created.id, name: r.name, price: r.price, unitId: r.unitId, mealPlan: r.mealPlan ?? null, breakfastAdults: r.breakfastAdults ?? 0, createdBy: req.userId })) });
      return tx.roomType.findUniqueOrThrow({ where: { id: created.id }, select: roomTypeFields });
    });
    res.status(201).json({ type });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") { res.status(409).json({ error: "This room type already exists" }); return; }
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    next(error);
  }
});

roomsRouter.patch("/types/:id", async (req, res, next) => {
  const parsed = roomTypeUpdateSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid room type", details: parsed.error.flatten() }); return; }
  const tid = tenantId(req);
  const { rates, baseRate, priceUnitId, ...data } = parsed.data;
  const existing = await prisma.roomType.findFirst({ where: { id: req.params.id, tenantId: tid }, include: { _count: { select: { rates: true } }, rates: { select: { name: true, price: true, mealPlan: true, breakfastAdults: true } } } });
  if (!existing) { res.status(404).json({ error: "Room type not found" }); return; }
  try {
    const willHaveRates = rates !== undefined ? rates.length > 0 : existing._count.rates > 0;
    if (!willHaveRates && rates !== undefined && (baseRate === undefined || !priceUnitId)) { res.status(400).json({ error: "Set a price and unit of measure, or keep at least one rate variant" }); return; }
    await assertUnits(tid, [priceUnitId, ...(rates ?? []).map((r) => r.unitId)]);
    const type = await prisma.$transaction(async (tx) => {
      await tx.roomType.update({
        where: { id: existing.id },
        data: {
          ...data,
          updatedBy: req.userId,
          ...(willHaveRates ? { baseRate: 0, priceUnitId: null } : { ...(baseRate !== undefined ? { baseRate } : {}), ...(priceUnitId !== undefined ? { priceUnitId } : {}) }),
        },
      });
      if (rates !== undefined) {
        // Rates are matched by name so a rename keeps history only if the name is unchanged; removed variants are dropped (reservations keep their rateName snapshot).
        const keep = rates.map((r) => r.name);
        await tx.roomRate.deleteMany({ where: { roomTypeId: existing.id, ...(keep.length ? { name: { notIn: keep } } : {}) } });
        for (const r of rates) {
          await tx.roomRate.upsert({
            where: { roomTypeId_name: { roomTypeId: existing.id, name: r.name } },
            create: { tenantId: tid, roomTypeId: existing.id, name: r.name, price: r.price, unitId: r.unitId, mealPlan: r.mealPlan ?? null, breakfastAdults: r.breakfastAdults ?? 0, createdBy: req.userId },
            update: { price: r.price, unitId: r.unitId, ...(r.mealPlan ? { mealPlan: r.mealPlan } : {}), ...(r.breakfastAdults !== undefined ? { breakfastAdults: r.breakfastAdults } : {}), updatedBy: req.userId },
          });
        }
      }
      return tx.roomType.findUniqueOrThrow({ where: { id: existing.id }, select: roomTypeFields });
    });
    // Room prices are what a guest pays: show every rate before and after.
    // A rate sent without a meal plan kept its old one (see the upsert above).
    const savedRates = rates?.map((r) => {
      const before = existing.rates.find((e) => e.name === r.name);
      return { ...r, mealPlan: r.mealPlan ?? before?.mealPlan ?? null, breakfastAdults: r.breakfastAdults ?? before?.breakfastAdults ?? 0 };
    });
    const rateList = (list: { name: string; price: unknown; mealPlan?: string | null; breakfastAdults?: number }[]) => list.map((r) => `${r.name} ${Number(r.price).toLocaleString("en-KE")}${r.mealPlan ? ` (${r.mealPlan.toLowerCase().replaceAll("_", " ")})` : ""}${r.breakfastAdults ? ` [${r.breakfastAdults} breakfast${r.breakfastAdults === 1 ? "" : "s"}]` : ""}`).sort().join(", ");
    const changes = [
      ...changedFields(existing as unknown as Record<string, unknown>, { ...data, ...(baseRate !== undefined ? { baseRate } : {}) } as Record<string, unknown>, fieldLabels([...Object.keys(data), "baseRate"])),
      ...(savedRates && rateList(existing.rates) !== rateList(savedRates) ? [{ field: "rates", label: "Rates", from: rateList(existing.rates) || "none", to: rateList(savedRates) || "none" }] : []),
    ];
    if (changes.length) await logActivityAfter(req, { area: "SETTINGS", action: "room_type.edit", target: { type: "RoomType", id: existing.id, label: existing.name }, changes, summary: `Changed room type ${existing.name} (${changes.map((c) => c.label.toLowerCase()).join(", ")})` });
    res.json({ type });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") { res.status(409).json({ error: "This room type already exists" }); return; }
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    next(error);
  }
});

// The property's breakfast prices and the location breakfast revenue belongs to (the restaurant).
const breakfastSettingsSchema = z.object({
  breakfastAdultPrice: z.preprocess(blankToNull, z.coerce.number().min(0).nullable()),
  breakfastChildPrice: z.preprocess(blankToNull, z.coerce.number().min(0).nullable()),
  breakfastLocationId: z.preprocess(blankToNull, z.string().cuid().nullable()),
});
const breakfastFields = { breakfastAdultPrice: true, breakfastChildPrice: true, breakfastLocationId: true } satisfies Prisma.BusinessProfileSelect;

roomsRouter.get("/breakfast", async (req, res) => {
  const settings = await prisma.businessProfile.findUnique({ where: { tenantId: tenantId(req) }, select: breakfastFields });
  res.json({ settings: settings ?? { breakfastAdultPrice: null, breakfastChildPrice: null, breakfastLocationId: null } });
});

roomsRouter.put("/breakfast", async (req, res) => {
  const parsed = breakfastSettingsSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid breakfast settings", details: parsed.error.flatten() }); return; }
  const tid = tenantId(req);
  const existing = await prisma.businessProfile.findUnique({ where: { tenantId: tid }, select: breakfastFields });
  if (!existing) { res.status(409).json({ error: "Set up the business profile first" }); return; }
  if (parsed.data.breakfastLocationId && !(await prisma.location.findFirst({ where: { id: parsed.data.breakfastLocationId, tenantId: tid }, select: { id: true } }))) {
    res.status(400).json({ error: "Choose a location from this property" });
    return;
  }
  const settings = await prisma.businessProfile.update({ where: { tenantId: tid }, data: parsed.data, select: breakfastFields });
  const changes = changedFields(existing as unknown as Record<string, unknown>, parsed.data as Record<string, unknown>, { breakfastAdultPrice: "Adult breakfast price", breakfastChildPrice: "Child breakfast price", breakfastLocationId: "Breakfast revenue goes to" });
  if (changes.length) await logActivityAfter(req, { area: "SETTINGS", action: "breakfast.edit", target: { type: "BusinessProfile", id: tid, label: "Breakfast" }, changes, summary: "Changed the room breakfast settings" });
  res.json({ settings });
});

roomsRouter.delete("/types/:id", async (req, res) => {
  const tid = tenantId(req);
  const existing = await prisma.roomType.findFirst({ where: { id: req.params.id, tenantId: tid } });
  if (!existing) { res.status(404).json({ error: "Room type not found" }); return; }
  const used = await prisma.room.count({ where: { tenantId: tid, roomTypeId: existing.id } });
  if (used) { res.status(409).json({ error: "This room type is assigned to rooms; deactivate it instead" }); return; }
  await prisma.roomType.delete({ where: { id: existing.id } });
  await logActivityAfter(req, { area: "SETTINGS", action: "room_type.delete", target: { type: "RoomType", id: existing.id, label: existing.name }, summary: `Deleted room type ${existing.name}` });
  res.status(204).send();
});

roomsRouter.get("/rooms", async (req, res) => {
  const rooms = await prisma.room.findMany({
    where: { tenantId: tenantId(req) },
    include: {
      roomType: { include: { priceUnit: { select: { id: true, name: true, systemKey: true, measurementKind: true } }, rates: { select: { id: true, name: true, price: true, unit: { select: { id: true, name: true, systemKey: true, measurementKind: true } } }, orderBy: { name: "asc" } } } },
      createdByEmployee: { select: { id: true, firstName: true, lastName: true } },
      updatedByEmployee: { select: { id: true, firstName: true, lastName: true } },
      _count: { select: { reservations: true } },
      reservations: {
        where: { status: "CHECKED_IN" },
        include: { customer: true, folio: { include: { lineItems: true, payments: true } } },
      },
    },
    orderBy: { number: "asc" },
  });
  const summary = { total: rooms.length, vacant: rooms.filter((room) => room.status === "VACANT").length, occupied: rooms.filter((room) => room.status === "OCCUPIED").length, outOfService: rooms.filter((room) => room.status === "OUT_OF_SERVICE").length, dirty: rooms.filter((room) => room.cleanliness === "DIRTY").length };
  res.status(200).json({ rooms, summary });
});

roomsRouter.get("/rooms/:id", async (req, res) => {
  const room = await prisma.room.findFirst({
    where: { id: req.params.id, tenantId: tenantId(req) },
    include: {
      roomType: true,
      createdByEmployee: { select: { id: true, firstName: true, lastName: true } },
      updatedByEmployee: { select: { id: true, firstName: true, lastName: true } },
      reservations: { include: { customer: true, posOrders: { include: { items: { include: { menuItem: true, addons: { include: { addon: true } } } } } } }, orderBy: { checkIn: "desc" }, take: 10 },
    },
  });
  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }
  res.status(200).json({ room });
});

roomsRouter.post("/rooms", async (req, res, next) => {
  const parsed = roomSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid room", details: parsed.error.flatten() });
    return;
  }
  const tid = tenantId(req);
  try {
    await assertActiveRoomType(parsed.data.roomTypeId, tid);
    const rateCount = await prisma.roomRate.count({ where: { roomTypeId: parsed.data.roomTypeId } });
    if (rateCount === 0 && parsed.data.nightlyRate === undefined) { res.status(400).json({ error: "Set a price for this room" }); return; }
    const room = await prisma.room.create({ data: { tenantId: tid, createdBy: req.userId, ...parsed.data, nightlyRate: rateCount > 0 ? 0 : parsed.data.nightlyRate ?? 0 }, include: { roomType: true } });
    res.status(201).json({ room });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") { res.status(409).json({ error: "This room number already exists" }); return; }
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    next(error);
  }
});

roomsRouter.patch("/rooms/:id", async (req, res, next) => {
  const parsed = roomUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid room", details: parsed.error.flatten() });
    return;
  }
  const tid = tenantId(req);
  try {
    if (parsed.data.roomTypeId) await assertActiveRoomType(parsed.data.roomTypeId, tid);
    const before = await prisma.room.findFirst({ where: { id: req.params.id, tenantId: tid }, select: { status: true, cleanliness: true } });
    if (!before) {
      res.status(404).json({ error: "Room not found" });
      return;
    }
    const statusChanging = parsed.data.status !== undefined && parsed.data.status !== before.status;
    const cleanlinessChanging = parsed.data.cleanliness !== undefined && parsed.data.cleanliness !== before.cleanliness;
    if (statusChanging || cleanlinessChanging) {
      const actor = await loadActor(tid, req.userId);
      if (!actor.isManager) throw new HousekeepingError("Only a supervisor can change room status or cleanliness", 403);
    }
    await prisma.room.updateMany({ where: { id: req.params.id, tenantId: tid }, data: { ...parsed.data, updatedBy: req.userId } });
    res.status(200).json({
      room: await prisma.room.findUniqueOrThrow({
        where: { id: req.params.id },
        include: {
          roomType: true,
          createdByEmployee: { select: { id: true, firstName: true, lastName: true } },
          updatedByEmployee: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
    });
  } catch (error) {
    if (error instanceof Error && "status" in error) { res.status((error as Error & { status: number }).status).json({ error: error.message }); return; }
    next(error);
  }
});

roomsRouter.delete("/rooms/:id", async (req, res, next) => {
  try { const gone = await prisma.room.findFirst({ where: { id: req.params.id, tenantId: tenantId(req) }, select: { id: true, number: true } }); const deleted = await prisma.room.deleteMany({ where: { id: req.params.id, tenantId: tenantId(req) } }); if (deleted.count && gone) await logActivityAfter(req, { area: "SETTINGS", action: "room.delete", target: { type: "Room", id: gone.id, label: `Room ${gone.number}` }, summary: `Deleted room ${gone.number}` }); if (!deleted.count) { res.status(404).json({ error: "Room not found" }); return; } res.status(204).send(); }
  catch (error) { if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") { res.status(409).json({ error: "Rooms with reservation history cannot be deleted; mark it out of service instead" }); return; } next(error); }
});
