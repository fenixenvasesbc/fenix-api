-- 21/dic/2026: reparto diario de leads (totales por comercial y segmento)
-- y envios de captacion rechazados por YCloud (fallidos por plantilla).
-- Ambos llegan desde n8n con la X-API-Key. Del lead solo se guarda una
-- huella HMAC del telefono (OutboundSendFailure.phoneHash).

CREATE TABLE "LeadDistributionDay" (
    "id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "executionId" TEXT,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "unassigned" INTEGER NOT NULL DEFAULT 0,
    "runs" INTEGER NOT NULL DEFAULT 1,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeadDistributionDay_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LeadDistributionDay_date_key" ON "LeadDistributionDay"("date");

CREATE TABLE "LeadDistributionItem" (
    "id" TEXT NOT NULL,
    "dayId" TEXT NOT NULL,
    "salesRep" TEXT NOT NULL,
    "segment" TEXT NOT NULL,
    "count" INTEGER NOT NULL,

    CONSTRAINT "LeadDistributionItem_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LeadDistributionItem_dayId_salesRep_segment_key" ON "LeadDistributionItem"("dayId", "salesRep", "segment");

ALTER TABLE "LeadDistributionItem" ADD CONSTRAINT "LeadDistributionItem_dayId_fkey"
  FOREIGN KEY ("dayId") REFERENCES "LeadDistributionDay"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "OutboundSendFailure" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "accountId" TEXT,
    "fromPhone" TEXT NOT NULL,
    "phoneHash" TEXT,
    "templateName" TEXT,
    "campaign" TEXT,
    "reason" TEXT,
    "errorCode" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutboundSendFailure_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OutboundSendFailure_dedupeKey_key" ON "OutboundSendFailure"("dedupeKey");
CREATE INDEX "OutboundSendFailure_date_idx" ON "OutboundSendFailure"("date");
CREATE INDEX "OutboundSendFailure_accountId_phoneHash_date_idx" ON "OutboundSendFailure"("accountId", "phoneHash", "date");
