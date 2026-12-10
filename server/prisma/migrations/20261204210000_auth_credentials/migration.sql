ALTER TABLE "user" ADD COLUMN "password_hash" TEXT;
ALTER TABLE "device" ADD COLUMN "refresh_hash" TEXT;
