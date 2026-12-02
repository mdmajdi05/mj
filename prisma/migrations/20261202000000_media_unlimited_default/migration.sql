-- The app no longer imposes a media size ceiling by default.
--
-- "0" now means Unlimited: chat media is sent as resumable chunks, so the only
-- practical bound is free disk space on the media volume. A Host can still save
-- a positive MB value in Admin > Media & uploads to enforce a cap.

ALTER TABLE "MediaSetting" ALTER COLUMN "maxUploadMb" SET DEFAULT 0;

-- Migrate the previous built-in default (2048 MB) to Unlimited. A value the
-- Host explicitly chose is kept untouched.
UPDATE "MediaSetting"
SET "maxUploadMb" = 0
WHERE "maxUploadMb" = 2048;
