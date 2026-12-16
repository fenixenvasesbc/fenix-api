import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { isAxiosError } from 'axios';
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

/**
 * El mensaje generico de axios ("Request failed with status code 400") no
 * sirve para diagnosticar nada: el detalle real que explica el 400/401 lo
 * manda Meta en el body de la respuesta (error.message, a veces
 * error.error_user_msg es mas legible para el usuario final). Si no es un
 * error de axios con ese body, cae al mensaje generico de siempre.
 */
function metaErrorMessage(e: unknown): string {
  if (isAxiosError(e)) {
    const metaError = (e.response?.data as { error?: { message?: string; error_user_msg?: string; code?: number; error_subcode?: number } } | undefined)
      ?.error;
    if (metaError?.message) {
      const detail = metaError.error_user_msg ? ` (${metaError.error_user_msg})` : '';
      const code = metaError.code !== undefined ? ` [code ${metaError.code}${metaError.error_subcode ? `/${metaError.error_subcode}` : ''}]` : '';
      return `${metaError.message}${detail}${code}`;
    }
  }
  return errorMessage(e);
}

type MetaInsightsRow = {
  campaign_id: string;
  campaign_name?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  date_start: string;
};

type MetaCampaignStatus = {
  id: string;
  name?: string;
  effective_status?: string;
};

/**
 * ADR-009, Fase 1 (pedido del usuario, 06/dic/2026): trae el gasto real
 * diario de Meta Ads (Marketing API Insights) y lo guarda en
 * CampaignDailySpend, solo para las campañas que ya estén en el catálogo
 * (MetaCampaignMapping, ver MetaAdsCatalogService). Corre una vez al día
 * (mismo patrón que Repetición/Reglas de mensajes/Reenganche) y también se
 * puede disparar a mano desde la UI ("Sincronizar ahora" -> runNow()).
 *
 * Se vuelve a pedir una ventana desde el primer día del mes anterior (antes
 * solo los últimos SYNC_WINDOW_DAYS días; ver windowStart()): Meta puede
 * seguir ajustando el spend atribuido unos días después (conversiones
 * tardías, revisiones), así que sobreescribir esos días de nuevo en cada
 * corrida mantiene el dato al día, y rellena huecos si una corrida falló.
 *
 * No falla si syncEnabled está en false o faltan credenciales: simplemente
 * no hace nada (ver MetaAdsSettingsService.getDecryptedCredentials) -- así
 * el cron puede desplegarse ya, antes de que el usuario tenga el token de
 * Meta configurado.
 *
 * Pedido del usuario, 07/dic/2026: ademas del gasto, en cada corrida se trae
 * el effective_status actual de cada campaña mapeada (ACTIVE, PAUSED,
 * ARCHIVED, etc.) y se guarda en MetaCampaignMapping.metaEffectiveStatus,
 * para que el catalogo pueda ocultar las que no esten activas en Meta (ver
 * MetaAdsCatalogService.listMappings).
 */
@Injectable()
export class MetaAdsSyncService {
  private readonly logger = new Logger(MetaAdsSyncService.name);
  private readonly apiVersion = process.env.META_ADS_API_VERSION ?? 'v21.0';
  private readonly SYNC_WINDOW_DAYS = 3;
  // 15/dic/2026: Insights pagina los resultados (25 filas por defecto). Se
  // piden paginas grandes y se siguen todas (antes solo se guardaba la
  // primera y faltaba casi la mitad del gasto). Tope defensivo de paginas.
  private readonly INSIGHTS_PAGE_LIMIT = 500;
  private readonly INSIGHTS_MAX_PAGES = 20;
  // Pedido del usuario, 15/dic/2026: al entrar en Campañas / ROI se pide una
  // sincronizacion. Para no llamar a Meta en cada visita, solo si la ultima
  // (cron, manual o de otra visita) tiene mas de este tiempo.
  static readonly REFRESH_MIN_INTERVAL_MS = 10 * 60 * 1000;
  static readonly FORCE_MIN_INTERVAL_MS = 60 * 1000;
  // Si varias personas entran a la vez, comparten la misma corrida.
  private refreshInFlight: Promise<CronRunStats> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: MetaAdsSettingsService,
    private readonly httpService: HttpService,
  ) {}

  // Pedido del usuario, 08/dic/2026: ademas de las 6:00, correr tambien a
  // las 11:00 (Europe/Madrid), para no depender solo del disparo manual
  // durante la mañana.
  @Cron('0 6,11 * * *', { timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    await runCronWithSummary(this.logger, 'meta-ads-sync', (stats) => this.execute(stats));
  }

  /** Disparo manual desde la UI ("Sincronizar ahora"). Devuelve el resumen. */
  async runNow(): Promise<CronRunStats> {
    const stats: CronRunStats = {};
    await this.execute(stats);
    return stats;
  }

  /**
   * Sincroniza al entrar en el panel de ROI, salvo que la ultima
   * sincronizacion sea reciente (REFRESH_MIN_INTERVAL_MS). `refreshed` dice
   * si se llamo a Meta, para que la SPA recargue el reporte.
   *
   * 16/dic/2026: `force` es el boton "Sincronizar" del panel de ROI (lo usa
   * marketing tras cambiar una campaña en Meta). Baja el minimo entre
   * sincronizaciones a FORCE_MIN_INTERVAL_MS para no castigar el limite de
   * llamadas de Meta con clics repetidos.
   */
  async refreshIfStale(
    options: { force?: boolean } = {},
  ): Promise<{ refreshed: boolean; lastSyncedAt: Date | null; error: string | null }> {
    if (!this.refreshInFlight) {
      const last = await this.readLastSync();
      const minInterval = options.force
        ? MetaAdsSyncService.FORCE_MIN_INTERVAL_MS
        : MetaAdsSyncService.REFRESH_MIN_INTERVAL_MS;
      if (last.lastSyncedAt && Date.now() - last.lastSyncedAt.getTime() < minInterval) {
        return { refreshed: false, ...last };
      }
      this.refreshInFlight = this.runNow().finally(() => {
        this.refreshInFlight = null;
      });
    }
    await this.refreshInFlight;
    return { refreshed: true, ...(await this.readLastSync()) };
  }

  private async readLastSync() {
    const row = await this.prisma.metaAdsSettings.findUnique({
      where: { id: 'default' },
      select: { lastSyncedAt: true, lastSyncError: true },
    });
    return { lastSyncedAt: row?.lastSyncedAt ?? null, error: row?.lastSyncError ?? null };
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
      const message = metaErrorMessage(e);
      this.logger.error(`Fallo llamando a Meta Insights: ${message}`, errorStack(e));
      await this.settings.recordSyncResult({ ok: false, error: message });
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

    try {
      await this.syncEffectiveStatuses(mappings, credentials.adAccountId, credentials.accessToken, stats);
    } catch (e) {
      // No tiramos abajo toda la corrida por esto: el gasto ya se guardo
      // arriba. Solo lo dejamos anotado en el resumen del cron.
      const message = metaErrorMessage(e);
      this.logger.error(`Fallo trayendo effective_status de Meta: ${message}`, errorStack(e));
      bump(stats, 'statusFailed');
    }

    await this.settings.recordSyncResult({ ok: true });
  }

  /**
   * Trae el effective_status de cada campaña mapeada y lo guarda.
   * 15/dic/2026: antes se pedia GET /?ids=id1,id2,... pero Meta ya no admite
   * el parametro `ids` ("deprecated in v26.0+", code 100) y fallaba en cada
   * corrida. Ahora se listan las campañas de la cuenta publicitaria
   * (GET /act_<id>/campaigns, paginado) y se cruzan por id. Una campaña que no
   * aparezca queda con estado null.
   */
  private async syncEffectiveStatuses(
    mappings: { id: string; metaCampaignId: string }[],
    adAccountId: string,
    accessToken: string,
    stats: CronRunStats,
  ): Promise<void> {
    const campaigns = await this.fetchAccountCampaigns(adAccountId, accessToken, 'id,effective_status');
    const byId = new Map(campaigns.map((c) => [c.id, c.effective_status ?? null]));

    const now = new Date();
    for (const m of mappings) {
      await this.prisma.metaCampaignMapping.update({
        where: { id: m.id },
        data: { metaEffectiveStatus: byId.get(m.metaCampaignId) ?? null, metaStatusSyncedAt: now },
      });
      bump(stats, 'statusSynced');
    }
  }

  /**
   * 15/dic/2026: campañas de la cuenta publicitaria para elegir cual asociar
   * a una familia en Configuracion > Campañas y familias (antes habia que
   * hacerlo por script con el ID). Incluye a que familia esta asociada cada
   * una, si lo esta. Sin credenciales devuelve configured: false.
   */
  async listAccountCampaigns(): Promise<{
    configured: boolean;
    campaigns: { id: string; name: string; effectiveStatus: string | null; mappedFamilyName: string | null }[];
  }> {
    const credentials = await this.settings.getDecryptedCredentials();
    if (!credentials) return { configured: false, campaigns: [] };
    const [campaigns, mappings] = await Promise.all([
      this.fetchAccountCampaigns(credentials.adAccountId, credentials.accessToken, 'id,name,effective_status'),
      this.prisma.metaCampaignMapping.findMany({ select: { metaCampaignId: true, family: { select: { name: true } } } }),
    ]);
    const mapped = new Map(mappings.map((m) => [m.metaCampaignId, m.family.name]));
    return {
      configured: true,
      campaigns: campaigns
        .map((c) => ({
          id: c.id,
          name: c.name ?? c.id,
          effectiveStatus: c.effective_status ?? null,
          mappedFamilyName: mapped.get(c.id) ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, 'es')),
    };
  }

  /** GET /act_<id>/campaigns, siguiendo todas las paginas. */
  private async fetchAccountCampaigns(
    adAccountId: string,
    accessToken: string,
    fields: string,
  ): Promise<MetaCampaignStatus[]> {
    type CampaignsPage = { data?: MetaCampaignStatus[]; paging?: { next?: string } };
    const actId = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`;
    const url = `https://graph.facebook.com/${this.apiVersion}/${actId}/campaigns`;
    const all: MetaCampaignStatus[] = [];
    let response = await firstValueFrom(
      this.httpService.get<CampaignsPage>(url, {
        params: { fields, limit: this.INSIGHTS_PAGE_LIMIT, access_token: accessToken },
      }),
    );
    all.push(...(response.data.data ?? []));
    for (let page = 1; response.data.paging?.next && page < this.INSIGHTS_MAX_PAGES; page += 1) {
      response = await firstValueFrom(this.httpService.get<CampaignsPage>(response.data.paging.next));
      all.push(...(response.data.data ?? []));
    }
    return all;
  }

  private async fetchInsights(
    adAccountId: string,
    accessToken: string,
  ): Promise<MetaInsightsRow[]> {
    const until = new Date();
    const since = this.windowStart(until);

    // El Ad Account ID se guarda SIN el prefijo "act_" (asi lo pide el
    // usuario copiarlo desde Meta Ads Manager, ver docs), pero el endpoint
    // de Insights de la Marketing API si lo exige en la URL -- sin esto,
    // Meta devuelve 400 (bug encontrado el 08/dic/2026 al probar
    // "Sincronizar ahora" por primera vez con datos reales).
    const actId = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`;
    const url = `https://graph.facebook.com/${this.apiVersion}/${actId}/insights`;
    type InsightsPage = { data?: MetaInsightsRow[]; paging?: { next?: string } };
    const rows: MetaInsightsRow[] = [];
    let response = await firstValueFrom(
      this.httpService.get<InsightsPage>(url, {
        params: {
          level: 'campaign',
          fields: 'campaign_id,campaign_name,spend,impressions,clicks',
          time_increment: 1,
          limit: this.INSIGHTS_PAGE_LIMIT,
          time_range: JSON.stringify({
            since: this.toDateKey(since),
            until: this.toDateKey(until),
          }),
          access_token: accessToken,
        },
      }),
    );
    rows.push(...(response.data.data ?? []));
    // paging.next ya trae todos los parametros (incluido el token).
    for (let page = 1; response.data.paging?.next && page < this.INSIGHTS_MAX_PAGES; page += 1) {
      response = await firstValueFrom(this.httpService.get<InsightsPage>(response.data.paging.next));
      rows.push(...(response.data.data ?? []));
    }
    return rows;
  }

  /**
   * Inicio de la ventana que se vuelve a pedir en cada corrida: el primer dia
   * del mes anterior (15/dic/2026, para que la vista mensual del ROI tenga
   * siempre el mes en curso y el anterior completos y corregidos), o
   * SYNC_WINDOW_DAYS atras si eso fuera anterior.
   */
  windowStart(until: Date): Date {
    const recent = new Date(until);
    recent.setDate(recent.getDate() - this.SYNC_WINDOW_DAYS);
    const previousMonth = new Date(Date.UTC(until.getUTCFullYear(), until.getUTCMonth() - 1, 1));
    return previousMonth < recent ? previousMonth : recent;
  }

  private toDateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private toCents(spend?: string): number {
    if (!spend) return 0;
    return Math.round(Number(spend) * 100);
  }
}
