-- The price per unit a stay was sold at, frozen at booking: a later change to the rate never re-prices it.
ALTER TABLE "Reservation" ADD COLUMN "agreedPrice" DECIMAL(12,2);
