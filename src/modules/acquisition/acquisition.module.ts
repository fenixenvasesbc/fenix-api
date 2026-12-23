import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module';
import { AcquisitionCatalogService } from './acquisition-catalog.service';
import { AcquisitionAlertMailService } from './acquisition-alert-mail.service';
import { AcquisitionController } from './acquisition.controller';
import { AcquisitionIngestController } from './acquisition-ingest.controller';
import { AcquisitionReportService } from './acquisition-report.service';
import { AcquisitionSpendService } from './acquisition-spend.service';
import { AcquisitionTouchService } from './acquisition-touch.service';
import { LeadDistributionService } from './lead-distribution.service';
import { SendFailureService } from './send-failure.service';
import { NewCustomerSalesSyncService } from './new-customer-sales-sync.service';
import { MetaAdsCatalogService } from './meta-ads-catalog.service';
import { MetaAdsSettingsService } from './meta-ads-settings.service';
import { MetaAdsSyncService } from './meta-ads-sync.service';

// ADR-007. Exporta AcquisitionTouchService para que EventsService registre
// los toques de captacion al recibir el envio de n8n.
// ADR-009 (06/dic/2026): HttpModule para que MetaAdsSyncService llame a la
// Marketing API de Meta, y CredentialsModule para cifrar/descifrar el token
// de System User con la misma pieza que ya usan las credenciales de YCloud.
@Module({
  imports: [HttpModule, CredentialsModule],
  controllers: [AcquisitionController, AcquisitionIngestController],
  providers: [
    AcquisitionCatalogService,
    AcquisitionReportService,
    AcquisitionSpendService,
    AcquisitionTouchService,
    MetaAdsCatalogService,
    MetaAdsSettingsService,
    MetaAdsSyncService,
    // 21/dic/2026: reparto de leads, fallidos de envio y control diario
    LeadDistributionService,
    SendFailureService,
    AcquisitionAlertMailService,
    // 23/dic/2026: ventas a clientes nuevos (servicio externo)
    NewCustomerSalesSyncService,
  ],
  // ADR-011: AcquisitionReportService para el asistente de datos.
  // SendFailureService: EventsService anula fallos al recibir el envio correcto.
  exports: [AcquisitionTouchService, AcquisitionReportService, SendFailureService],
})
export class AcquisitionModule {}
