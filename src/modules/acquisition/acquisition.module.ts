import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module';
import { AcquisitionCatalogService } from './acquisition-catalog.service';
import { AcquisitionController } from './acquisition.controller';
import { AcquisitionReportService } from './acquisition-report.service';
import { AcquisitionSpendService } from './acquisition-spend.service';
import { AcquisitionTouchService } from './acquisition-touch.service';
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
  controllers: [AcquisitionController],
  providers: [
    AcquisitionCatalogService,
    AcquisitionReportService,
    AcquisitionSpendService,
    AcquisitionTouchService,
    MetaAdsCatalogService,
    MetaAdsSettingsService,
    MetaAdsSyncService,
  ],
  // ADR-011: AcquisitionReportService para el asistente de datos.
  exports: [AcquisitionTouchService, AcquisitionReportService],
})
export class AcquisitionModule {}
