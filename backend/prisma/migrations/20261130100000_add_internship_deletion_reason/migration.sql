-- AlterTable
ALTER TABLE "internship_applications" ADD COLUMN "deletedAt" TIMESTAMP(3),
ADD COLUMN "deletedBy" TEXT,
ADD COLUMN "deletionReason" TEXT;
