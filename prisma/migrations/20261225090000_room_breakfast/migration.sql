-- Room breakfast billed apart from the room, credited to the restaurant.
ALTER TYPE "FolioLineSource" ADD VALUE 'BREAKFAST';

ALTER TABLE "RoomRate" ADD COLUMN "breakfastAdults" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "FolioLineItem" ADD COLUMN "revenueLocationId" TEXT;
ALTER TABLE "FolioLineItem" ADD CONSTRAINT "FolioLineItem_revenueLocationId_fkey" FOREIGN KEY ("revenueLocationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BusinessProfile" ADD COLUMN "breakfastAdultPrice" DECIMAL(12,2);
ALTER TABLE "BusinessProfile" ADD COLUMN "breakfastChildPrice" DECIMAL(12,2);
ALTER TABLE "BusinessProfile" ADD COLUMN "breakfastLocationId" TEXT;
ALTER TABLE "BusinessProfile" ADD CONSTRAINT "BusinessProfile_breakfastLocationId_fkey" FOREIGN KEY ("breakfastLocationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;
