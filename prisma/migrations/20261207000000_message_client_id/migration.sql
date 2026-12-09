-- Idempotent sends: a client-provided id makes retries safe.

ALTER TABLE "Message" ADD COLUMN "clientId" TEXT;
ALTER TABLE "GameMessage" ADD COLUMN "clientId" TEXT;
CREATE UNIQUE INDEX "Message_clientId_key" ON "Message"("clientId");
CREATE UNIQUE INDEX "GameMessage_clientId_key" ON "GameMessage"("clientId");
