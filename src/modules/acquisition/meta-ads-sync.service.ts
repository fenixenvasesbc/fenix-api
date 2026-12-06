import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { firstValueFrom } from 'rxjs';
import { PrismaService } from '../../prisma/prisma.service';
import { MetaAdsSettingsService } from './meta-ads-settings.service';
import {
  bump,
  CronRunStats,
  errorMessage,
  errorStack,
  runCronWithSummary,
} from 'src/common/utils/logging';

type MetaInsightsRow = {
  campaign_id: string;
  campaign_name?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  date_start: string;
};

/**
 * ADR-009, Fase 1 (pedido del usuario, 06/dic/2026): trae el gasto real
 * diario de Meta Ads (Marketing API Insights) y lo guarda en
 * CampaignDailySpend, solo para las campañas que ya estén en el catálogo
 * (MetaCampaignMapping, ver MetaAdsCatalogService). Corre una vez al día
 * (mismo patrón que Repetición/Reglas de mensajes/Reenganche) y también se
 * puede disparar a mano desde la UI ("Sincronizar ahora" -> runNow()).
 *
 * Se vuelve a pedir una ventana de los últimos SYNC_WINDOW_DAYS días (no
 * solo "ayer"): Meta puede seguir ajustando el spend atribuido un par de
 * días después (conversiones tardías, revisiones), así que sobreescribir
 * esos días de nuevo en cada corrida mantiene el dato al día.
 *
 * No falla si syncEnabled está en false o faltan credenciales: simplemente
 * no hace nada (ver MetaAdsSettingsService.getDecryptedCredentials) -- así
 * el cron puede desplegarse ya, antes de que el usuario tenga el token de
 * Meta configurado.
 */
@Injectable()
export class MetaAdsSyncService {
  private readonly logger = new Logger(MetaAdsSyncService.name);
  private readonly apiVersion = process.env.META_ADS_API_VERSION ?? 'v21.0';
  private readonly SYNC_WINDOW_DAYS = 3;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: MetaAdsSettingsService,
    private readonly httpService: HttpService,
  ) {}

  @Cron('0 6 * * *', { timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    await runCronWithSummary(this.logger, 'meta-ads-sync', (stats) => this.execute(stats));
  }

  /** Disparo manual desde la UI ("Sincronizar ahora"). Devuelve el resumen. */
  async runNow(): Promise<CronRunStats> {
    const stats: CronRunStats = {};
    await this.execute(stats);
    return stats;
  }

  private async execute(stats: CronRunStats): Promise<void> {
    const credentials = await this.settings.getDecryptedCredentials();
    if (!credentials) {
      this.logger.log('Meta Ads sync desactivado o sin credenciales, no se hace nada');
      stats.disabled = 1;
      return;
    }

    const mappings = await this.prisma.metaCampaignMapping.findMany({ where: { active: true } });
    if (mappings.length === 0) {
      stats.noMappings = 1;
      return;
    }
    const mappingByCampaignId = new Map(mappings.map((m) => [m.metaCampaignId, m]));

    let rows: MetaInsightsRow[];
    try {
      rows = await this.fetchInsights(credentials.adAccountId, credentials.accessToken);
    } catch (e) {
      this.logger.error(`Fallo llamando a Meta Insights: ${errorMessage(e)}`, errorStack(e));
      await this.settings.recordSyncResult({ ok: false, error: errorMessage(e) });
      bump(stats, 'failed');
      return;
    }

    for (const row of rows) {
      const mapping = mappingByCampaignId.get(row.campaign_id);
      if (!mapping) {
        bump(stats, 'unmapped');
        continue;
      }
      const date = new Date(`${row.date_start}T00:00:00.000Z`);
      await this.prisma.campaignDailySpend.upsert({
        where: { mappingId_date: { mappingId: mapping.id, date } },
        update: {
          spendCents: this.toCents(row.spend),
          impressions: row.impressions ? Number(row.impressions) : null,
          clicks: row.clicks ? Number(row.clicks) : null,
          syncedAt: new Date(),
        },
        create: {
          mappingId: mapping.id,
          date,
          spendCents: this.toCents(row.spend),
          impressions: row.impressions ? Number(row.impressions) : null,
          clicks: row.clicks ? Number(row.clicks) : null,
        },
      });
      bump(stats, 'synced');
    }

    await this.settings.recordSyncResult({ ok: true });
  }

  private async fetchInsights(
    adAccountId: string,
    accessToken: string,
  ): Promise<MetaInsightsRow[]> {
    const until = new Date();
    const since = new Date(until);
    since.setDate(since.getDate() - this.SYNC_WINDOW_DAYS);

    const url = `https://graph.facebook.com/${this.apiVersion}/${adAccountId}/insights`;
    const response = await firstValueFrom(
      this.httpService.get<{ data: MetaInsightsRow[] }>(url, {
        params: {
          level: 'campaign',
          fields: 'campaign_id,campaign_name,spend,impressions,clicks',
          time_increment: 1,
          time_range: JSON.stringify({
            since: this.toDateKey(since),
            until: this.toDateKey(until),
          }),
          access_token: accessToken,
        },
      }),
    );
    return response.data.data ?? [];
  }

  private toDateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private toCents(spend?: string): number {
    if (!spend) return 0;
    return Math.round(Number(spend) * 100);
  }
}
