-- Add video call fields and Host-managed advanced calling settings.
ALTER TABLE "Call"
  ADD COLUMN IF NOT EXISTS "callType" TEXT NOT NULL DEFAULT 'AUDIO';

ALTER TABLE "CallParticipant"
  ADD COLUMN IF NOT EXISTS "videoOn" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "pendingPeerMute" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "CallSetting" (
  "id" TEXT NOT NULL DEFAULT 'global',
  "hostAlwaysHearsGuest" BOOLEAN NOT NULL DEFAULT true,
  "guestMuteHostPolicy" TEXT NOT NULL DEFAULT 'ON_LEAVE_CHAT',
  "updatedBy" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CallSetting_pkey" PRIMARY KEY ("id")
);
