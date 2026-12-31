import type { NextFunction, Request, Response } from "express";
import { prisma } from "./prisma.js";

/** A role set to hide sales totals (Roles & Permissions) sees its own bills one by one, never
 * what they add up to: no shift summary, no day or register totals. Super Admin always sees them. */
export async function hidesSalesTotals(tid: string | undefined, userId: string | undefined): Promise<boolean> {
  if (!tid || !userId) return false;
  const employee = await prisma.employee.findFirst({ where: { id: userId, tenantId: tid }, select: { role: { select: { name: true, hideSalesTotals: true } } } });
  return Boolean(employee?.role?.hideSalesTotals) && employee?.role?.name !== "Super Admin";
}

const withoutSummaries = (body: unknown): unknown => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const out: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  if (out.summary && typeof out.summary === "object") out.summary = null;
  // An employee's shift report adds its shifts' sales up here.
  if (out.totals && typeof out.totals === "object" && "sales" in out.totals) out.totals = null;
  if (Array.isArray(out.sessions)) out.sessions = out.sessions.map((s) => (s && typeof s === "object" && "summary" in s && typeof (s as { summary: unknown }).summary === "object" ? { ...s, summary: null } : s));
  return out;
};

/** Router middleware: for a role that hides sales totals, every shift summary in the response
 * comes back as null (the screens then show none). */
export async function stripShiftSummaries(req: Request, res: Response, next: NextFunction) {
  try {
    if (await hidesSalesTotals(req.tenantId, req.userId)) {
      const json = res.json.bind(res);
      res.json = (body: unknown) => json(withoutSummaries(body));
    }
    next();
  } catch (error) {
    next(error);
  }
}
