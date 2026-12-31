-- A role that hides sales totals (shift summary, day and register totals) from its staff.
ALTER TABLE "Role" ADD COLUMN "hideSalesTotals" BOOLEAN NOT NULL DEFAULT false;
