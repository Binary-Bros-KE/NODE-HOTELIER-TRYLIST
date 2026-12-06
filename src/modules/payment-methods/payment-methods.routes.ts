import { Router } from "express";
import { logActivityAfter, changedFields } from "../../lib/activity.js";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma.js";
import { partialNoDefaults } from "../../lib/zod.js";
import { isSuperAdminUser } from "../pos/pos.routes.js";

// Tenant-configurable ways a customer can pay — used wherever a payment is
// actually taken (Reception folio deposits/checkout, POS bill settlement).
// Cross-cutting config like locations/categories, not owned by one module.
export const paymentMethodsRouter = Router();

const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optionalText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().max(max).optional());

const createSchema = z.object({
  name: z.string().trim().min(1).max(60),
  code: z.string().trim().min(2).max(30).transform((v) => v.toUpperCase().replace(/[^A-Z0-9]+/g, "_")),
  description: optionalText(255),
  requiresReference: z.boolean().default(false),
  sortOrder: z.coerce.number().int().default(0),
});
// code is a stable join key once created — never editable after the fact.
const updateSchema = partialNoDefaults(createSchema).omit({ code: true }).extend({ isActive: z.boolean().optional() });

const tenantId = (req: { tenantId?: string }) => {
  if (!req.tenantId) throw new Error("Tenant context is required");
  return req.tenantId;
};

// Giving something away or taking money off is not a way of paying. A "Complimentary" method
// counted gifts and discounts as money collected (Omega, Oct-Dec 2026), so such names are refused:
// complimentary sales, room discounts and complimentary rooms have their own options.
const NOT_A_PAYMENT = /compl[ie]m|comp|foc|free|on the house|discount|write.?off|waive/i;
const notAPaymentError = "Complimentary or discounted sales are not a payment method. Use the Complimentary sale option on the order, or a discount / complimentary room on the stay.";

/** Adding, changing or removing a payment method is a Super Admin job; everyone else only uses them. */
async function requireSuperAdmin(req: { tenantId?: string; userId?: string }, res: { status: (code: number) => { json: (body: unknown) => void } }) {
  if (await isSuperAdminUser(tenantId(req), req.userId)) return true;
  res.status(403).json({ error: "Only a Super Admin can add, change or remove payment methods" });
  return false;
}

const publicFields = {
  id: true,
  name: true,
  code: true,
  description: true,
  isSystem: true,
  isActive: true,
  requiresReference: true,
  sortOrder: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { folioPayments: true, posPayments: true, transactions: true } },
} as const;

paymentMethodsRouter.get("/", async (req, res) => {
  const activeOnly = req.query.activeOnly === "true";
  const methods = await prisma.paymentMethod.findMany({
    where: { tenantId: tenantId(req), ...(activeOnly ? { isActive: true } : {}) },
    select: publicFields,
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });
  res.json({ methods });
});

paymentMethodsRouter.post("/", async (req, res, next) => {
  const data = createSchema.safeParse(req.body);
  if (!data.success) { res.status(400).json({ error: "Invalid payment method", details: data.error.flatten() }); return; }
  if (!(await requireSuperAdmin(req, res))) return;
  if (NOT_A_PAYMENT.test(data.data.name) || NOT_A_PAYMENT.test(data.data.code.replace(/_/g, " "))) { res.status(400).json({ error: notAPaymentError }); return; }
  try {
    const method = await prisma.paymentMethod.create({ data: { tenantId: tenantId(req), ...data.data }, select: publicFields });
    await logActivityAfter(req, { area: "SETTINGS", action: "payment_method.create", target: { type: "PaymentMethod", id: method.id, label: method.name }, summary: `Added payment method ${method.name}` });
    res.status(201).json({ method });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") { res.status(409).json({ error: "A payment method with this name or code already exists" }); return; }
    next(error);
  }
});

paymentMethodsRouter.patch("/:id", async (req, res, next) => {
  const data = updateSchema.safeParse(req.body);
  if (!data.success) { res.status(400).json({ error: "Invalid payment method", details: data.error.flatten() }); return; }
  if (!(await requireSuperAdmin(req, res))) return;
  const tid = tenantId(req);
  try {
    const before = await prisma.paymentMethod.findFirst({ where: { id: req.params.id, tenantId: tid } });
    // Renaming to one, or switching an old one back on, is refused the same as creating one.
    if (before && (data.data.name !== undefined || data.data.isActive === true) && (data.data.isActive ?? before.isActive) && NOT_A_PAYMENT.test(data.data.name ?? before.name)) {
      res.status(400).json({ error: notAPaymentError });
      return;
    }
    const updated = await prisma.paymentMethod.updateMany({ where: { id: req.params.id, tenantId: tid }, data: data.data });
    if (!updated.count || !before) { res.status(404).json({ error: "Payment method not found" }); return; }
    const method = await prisma.paymentMethod.findUniqueOrThrow({ where: { id: req.params.id }, select: publicFields });
    const changes = changedFields(before as unknown as Record<string, unknown>, method as unknown as Record<string, unknown>, { name: "Name", code: "Code", isActive: "Active", requiresReference: "Needs a reference" });
    if (changes.length) await logActivityAfter(req, { area: "SETTINGS", action: "payment_method.edit", target: { type: "PaymentMethod", id: before.id, label: before.name }, changes, summary: `Changed payment method ${before.name}` });
    res.json({ method });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") { res.status(409).json({ error: "A payment method with this name already exists" }); return; }
    next(error);
  }
});

paymentMethodsRouter.delete("/:id", async (req, res) => {
  if (!(await requireSuperAdmin(req, res))) return;
  const tid = tenantId(req);
  const existing = await prisma.paymentMethod.findFirst({ where: { id: req.params.id, tenantId: tid }, select: publicFields });
  if (!existing) { res.status(404).json({ error: "Payment method not found" }); return; }
  if (existing.isSystem) { res.status(409).json({ error: "Built-in payment methods can be disabled but not deleted" }); return; }
  if (existing._count.folioPayments + existing._count.posPayments + existing._count.transactions > 0) {
    res.status(409).json({ error: "This payment method has recorded payments and can't be deleted — disable it instead" });
    return;
  }
  await prisma.paymentMethod.delete({ where: { id: existing.id } });
  await logActivityAfter(req, { area: "SETTINGS", action: "payment_method.delete", target: { type: "PaymentMethod", id: existing.id, label: existing.name }, summary: `Deleted payment method ${existing.name}` });
  res.status(204).send();
});
