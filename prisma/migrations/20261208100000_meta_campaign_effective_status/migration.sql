-- ADR-009 (07/dic/2026), pedido explicito del usuario: no listar campañas
-- de Meta que no esten activas y ordenar las demas de mejor a peor por
-- precio del mensaje. Primer paso: guardar el effective_status que Meta
-- devuelve por campaña, sincronizado por MetaAdsSyncService.
ALTER TABLE "MetaCampaignMapping" ADD COLUMN "metaEffectiveStatus" TEXT;
ALTER TABLE "MetaCampaignMapping" ADD COLUMN "metaStatusSyncedAt" TIMESTAMP(3);
