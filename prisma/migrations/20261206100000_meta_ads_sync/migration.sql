-- ADR-009 (06/dic/2026), pedido explicito del usuario: sincronizar la
-- inversion real de Meta Ads y, en una fase posterior, gestionar las
-- campañas desde Fenix. Esta migracion es solo la Fase 1 (lectura):
--   - MetaAdsSettings: fila unica con la cuenta de anuncios y el token de
--     System User, SIEMPRE cifrado (igual que las credenciales de YCloud,
--     ver CredentialCryptoService). syncEnabled empieza en false.
--   - MetaCampaignMapping: catalogo campaña de Meta -> familia (1 campaña =
--     1 familia, confirmado por el usuario), analogo a AcquisitionTemplate.
--   - CampaignDailySpend: gasto real diario por campaña, que tendra
--     prioridad sobre el importe manual "vigente desde" de FamilySpendRate
--     cuando exista un dato real para ese dia.

CREATE TABLE "MetaAdsSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "adAccountId" TEXT,
    "accessTokenEncrypted" TEXT,
    "accessTokenHint" TEXT,
    "syncEnabled" BOOLEAN NOT NULL DEFAULT false,
    "lastSyncedAt" TIMESTAMP(3),
    "lastSyncError" TEXT,
    "updatedByUserId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetaAdsSettings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MetaCampaignMapping" (
    "id" TEXT NOT NULL,
    "metaCampaignId" TEXT NOT NULL,
    "metaCampaignName" TEXT,
    "familyId" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetaCampaignMapping_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MetaCampaignMapping_metaCampaignId_key" ON "MetaCampaignMapping"("metaCampaignId");
CREATE INDEX "MetaCampaignMapping_familyId_idx" ON "MetaCampaignMapping"("familyId");

ALTER TABLE "MetaCampaignMapping" ADD CONSTRAINT "MetaCampaignMapping_familyId_fkey"
  FOREIGN KEY ("familyId") REFERENCES "InvestmentFamily"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CampaignDailySpend" (
    "id" TEXT NOT NULL,
    "mappingId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "spendCents" INTEGER NOT NULL,
    "impressions" INTEGER,
    "clicks" INTEGER,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignDailySpend_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CampaignDailySpend_mappingId_date_key" ON "CampaignDailySpend"("mappingId", "date");
CREATE INDEX "CampaignDailySpend_date_idx" ON "CampaignDailySpend"("date");

ALTER TABLE "CampaignDailySpend" ADD CONSTRAINT "CampaignDailySpend_mappingId_fkey"
  FOREIGN KEY ("mappingId") REFERENCES "MetaCampaignMapping"("id") ON DELETE CASCADE ON UPDATE CASCADE;
