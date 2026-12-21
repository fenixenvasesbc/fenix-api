import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiKeyGuard } from '../auth/guards/api-key.guard';
import { IngestDistributionDto, IngestSendFailureDto } from './dto/acquisition.dto';
import { LeadDistributionService } from './lead-distribution.service';
import { SendFailureService } from './send-failure.service';

/**
 * 21/dic/2026: entradas desde n8n con la misma X-API-Key que
 * POST /events/outbound/accepted. Contrato en docs/api/20.
 */
@Controller('acquisition/ingest')
@UseGuards(ApiKeyGuard)
export class AcquisitionIngestController {
  constructor(
    private readonly distribution: LeadDistributionService,
    private readonly failures: SendFailureService,
  ) {}

  /** "Reparto Leads": totales del dia. Reenviar el mismo dia sustituye. */
  @Post('distribution')
  @HttpCode(200)
  ingestDistribution(@Body() body: IngestDistributionDto) {
    return this.distribution.ingest(body);
  }

  /** "Envio Plantillas 2026": un envio rechazado por YCloud. */
  @Post('send-failure')
  @HttpCode(200)
  ingestSendFailure(@Body() body: IngestSendFailureDto) {
    return this.failures.ingest(body);
  }
}
