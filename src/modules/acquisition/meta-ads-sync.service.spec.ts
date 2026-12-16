import { of } from 'rxjs';
import { MetaAdsSyncService } from './meta-ads-sync.service';

// 15/dic/2026: sincronizacion al entrar en Campañas / ROI. Solo se llama a
// Meta si la ultima sincronizacion tiene mas de 10 minutos, y las visitas
// simultaneas comparten una sola corrida. Meta y la base estan simulados:
// sin credenciales, la corrida termina sin llamar a Meta.
describe('MetaAdsSyncService.refreshIfStale', () => {
  const NOW = new Date('2026-12-15T12:00:00Z');
  let prisma: {
    metaAdsSettings: { findUnique: jest.Mock };
    metaCampaignMapping: { findMany: jest.Mock };
  };
  let settings: { getDecryptedCredentials: jest.Mock; recordSyncResult: jest.Mock };
  let http: { get: jest.Mock };
  let service: MetaAdsSyncService;

  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60 * 1000);

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    prisma = {
      metaAdsSettings: { findUnique: jest.fn() },
      metaCampaignMapping: { findMany: jest.fn() },
    };
    settings = {
      getDecryptedCredentials: jest.fn().mockResolvedValue(null),
      recordSyncResult: jest.fn(),
    };
    http = { get: jest.fn() };
    service = new MetaAdsSyncService(prisma as any, settings as any, http as any);
  });

  afterEach(() => jest.useRealTimers());

  it('no llama a Meta si la ultima sincronizacion es de hace menos de 10 minutos', async () => {
    prisma.metaAdsSettings.findUnique.mockResolvedValue({ lastSyncedAt: minutesAgo(9), lastSyncError: null });

    const result = await service.refreshIfStale();

    expect(result).toEqual({ refreshed: false, lastSyncedAt: minutesAgo(9), error: null });
    expect(settings.getDecryptedCredentials).not.toHaveBeenCalled();
  });

  it('sincroniza si la ultima tiene 10 minutos o mas', async () => {
    prisma.metaAdsSettings.findUnique
      .mockResolvedValueOnce({ lastSyncedAt: minutesAgo(10), lastSyncError: null })
      .mockResolvedValueOnce({ lastSyncedAt: NOW, lastSyncError: null });

    const result = await service.refreshIfStale();

    expect(settings.getDecryptedCredentials).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ refreshed: true, lastSyncedAt: NOW, error: null });
  });

  it('sincroniza si nunca se ha sincronizado y devuelve el error guardado', async () => {
    prisma.metaAdsSettings.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ lastSyncedAt: NOW, lastSyncError: 'Token caducado' });

    const result = await service.refreshIfStale();

    expect(settings.getDecryptedCredentials).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ refreshed: true, lastSyncedAt: NOW, error: 'Token caducado' });
  });

  // 16/dic/2026: boton "Sincronizar" del panel (force).
  it('con force sincroniza aunque la ultima sea de hace 2 minutos', async () => {
    prisma.metaAdsSettings.findUnique
      .mockResolvedValueOnce({ lastSyncedAt: minutesAgo(2), lastSyncError: null })
      .mockResolvedValueOnce({ lastSyncedAt: NOW, lastSyncError: null });

    const result = await service.refreshIfStale({ force: true });

    expect(settings.getDecryptedCredentials).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ refreshed: true, lastSyncedAt: NOW, error: null });
  });

  it('con force no vuelve a llamar a Meta si la ultima es de hace menos de 1 minuto', async () => {
    const thirtySecondsAgo = new Date(NOW.getTime() - 30 * 1000);
    prisma.metaAdsSettings.findUnique.mockResolvedValue({ lastSyncedAt: thirtySecondsAgo, lastSyncError: null });

    const result = await service.refreshIfStale({ force: true });

    expect(result).toEqual({ refreshed: false, lastSyncedAt: thirtySecondsAgo, error: null });
    expect(settings.getDecryptedCredentials).not.toHaveBeenCalled();
  });

  it('dos visitas a la vez comparten una sola corrida', async () => {
    prisma.metaAdsSettings.findUnique.mockResolvedValue({ lastSyncedAt: minutesAgo(60), lastSyncError: null });
    let release!: (value: null) => void;
    settings.getDecryptedCredentials.mockReturnValue(new Promise((resolve) => (release = resolve)));

    const first = service.refreshIfStale();
    await Promise.resolve();
    await Promise.resolve();
    const second = service.refreshIfStale();
    release(null);
    const results = await Promise.all([first, second]);

    expect(settings.getDecryptedCredentials).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.refreshed)).toBe(true);
  });

  it('tras terminar una corrida, la siguiente visita vuelve a mirar la fecha', async () => {
    prisma.metaAdsSettings.findUnique
      .mockResolvedValueOnce({ lastSyncedAt: minutesAgo(60), lastSyncError: null })
      .mockResolvedValueOnce({ lastSyncedAt: NOW, lastSyncError: null })
      .mockResolvedValueOnce({ lastSyncedAt: NOW, lastSyncError: null });

    await service.refreshIfStale();
    const again = await service.refreshIfStale();

    expect(again.refreshed).toBe(false);
    expect(settings.getDecryptedCredentials).toHaveBeenCalledTimes(1);
  });
});

// 15/dic/2026: Meta Insights pagina los resultados; antes solo se guardaba la
// primera pagina (25 filas) y faltaba casi la mitad del gasto.
describe('MetaAdsSyncService: paginacion y ventana de Insights', () => {
  const NOW = new Date('2026-12-15T12:00:00Z');
  let prisma: any;
  let settings: { getDecryptedCredentials: jest.Mock; recordSyncResult: jest.Mock };
  let http: { get: jest.Mock };
  let service: MetaAdsSyncService;

  const row = (campaignId: string, day: string, spend: string) => ({
    campaign_id: campaignId,
    spend,
    date_start: day,
  });

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    prisma = {
      metaCampaignMapping: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'map-1', metaCampaignId: 'c-1' },
          { id: 'map-2', metaCampaignId: 'c-2' },
        ]),
        update: jest.fn(),
      },
      campaignDailySpend: { upsert: jest.fn() },
      metaAdsSettings: { findUnique: jest.fn() },
    };
    settings = {
      getDecryptedCredentials: jest.fn().mockResolvedValue({ adAccountId: '123', accessToken: 'tok' }),
      recordSyncResult: jest.fn(),
    };
    http = { get: jest.fn() };
    service = new MetaAdsSyncService(prisma, settings as any, http as any);
  });

  afterEach(() => jest.useRealTimers());

  it('sigue paging.next hasta la ultima pagina y guarda todas las filas', async () => {
    http.get.mockImplementation((url: string, config?: { params?: Record<string, unknown> }) => {
      if (url.endsWith('/campaigns')) return of({ data: { data: [] } }); // effective_status
      if (url.endsWith('/insights')) {
        return of({ data: { data: [row('c-1', '2026-12-14', '10.50')], paging: { next: 'https://graph/next-1' } } });
      }
      if (url === 'https://graph/next-1') {
        return of({ data: { data: [row('c-2', '2026-12-14', '4.00')], paging: { next: 'https://graph/next-2' } } });
      }
      if (url === 'https://graph/next-2') {
        return of({ data: { data: [row('c-1', '2026-12-15', '1.25')] } });
      }
      throw new Error(`URL inesperada ${url}`);
    });

    const stats = await service.runNow();

    expect(stats.synced).toBe(3);
    expect(prisma.campaignDailySpend.upsert).toHaveBeenCalledTimes(3);
    const saved = prisma.campaignDailySpend.upsert.mock.calls.map((c: any[]) => [
      c[0].create.mappingId,
      c[0].create.spendCents,
    ]);
    expect(saved).toEqual([
      ['map-1', 1050],
      ['map-2', 400],
      ['map-1', 125],
    ]);
  });

  it('pide paginas grandes y la ventana desde el primer dia del mes anterior', async () => {
    http.get.mockImplementation(() => of({ data: { data: [] } }));

    await service.runNow();

    const insightsCall = http.get.mock.calls.find((c: any[]) => String(c[0]).endsWith('/insights'));
    expect(insightsCall[0]).toContain('/act_123/insights');
    expect(insightsCall[1].params.limit).toBe(500);
    expect(JSON.parse(insightsCall[1].params.time_range)).toEqual({ since: '2026-11-01', until: '2026-12-15' });
  });

  it('windowStart: a principio de mes sigue cubriendo el mes anterior completo', () => {
    expect(service.windowStart(new Date('2027-01-02T10:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-01');
    expect(service.windowStart(new Date('2026-12-31T10:00:00Z')).toISOString().slice(0, 10)).toBe('2026-11-01');
  });
});

// 15/dic/2026: el estado (activa/pausada) se pedia con GET /?ids=..., que Meta
// ya no admite ("deprecated in v26.0+"), y fallaba en cada corrida.
describe('MetaAdsSyncService: estado de las campañas', () => {
  let prisma: any;
  let http: { get: jest.Mock };
  let service: MetaAdsSyncService;

  beforeEach(() => {
    prisma = {
      metaCampaignMapping: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'map-1', metaCampaignId: 'c-1' },
          { id: 'map-2', metaCampaignId: 'c-2' },
          { id: 'map-3', metaCampaignId: 'c-borrada' },
        ]),
        update: jest.fn(),
      },
      campaignDailySpend: { upsert: jest.fn() },
    };
    const settings = {
      getDecryptedCredentials: jest.fn().mockResolvedValue({ adAccountId: '123', accessToken: 'tok' }),
      recordSyncResult: jest.fn(),
    };
    http = { get: jest.fn() };
    service = new MetaAdsSyncService(prisma, settings as any, http as any);
  });

  it('lee las campañas de la cuenta (paginadas, sin el parametro ids) y guarda el estado de cada una', async () => {
    http.get.mockImplementation((url: string) => {
      if (url.endsWith('/insights')) return of({ data: { data: [] } });
      if (url.endsWith('/act_123/campaigns')) {
        return of({
          data: { data: [{ id: 'c-1', effective_status: 'ACTIVE' }], paging: { next: 'https://graph/camp-2' } },
        });
      }
      if (url === 'https://graph/camp-2') return of({ data: { data: [{ id: 'c-2', effective_status: 'PAUSED' }] } });
      throw new Error(`URL inesperada ${url}`);
    });

    const stats = await service.runNow();

    const campaignsCall = http.get.mock.calls.find((c: any[]) => String(c[0]).endsWith('/campaigns'));
    expect(campaignsCall[1].params).not.toHaveProperty('ids');
    expect(campaignsCall[1].params.fields).toBe('id,effective_status');
    const saved = Object.fromEntries(
      prisma.metaCampaignMapping.update.mock.calls.map((c: any[]) => [c[0].where.id, c[0].data.metaEffectiveStatus]),
    );
    expect(saved).toEqual({ 'map-1': 'ACTIVE', 'map-2': 'PAUSED', 'map-3': null });
    expect(stats.statusSynced).toBe(3);
    expect(stats.statusFailed).toBeUndefined();
  });

  it('si Meta falla al leer los estados no tira la corrida (el gasto ya se guardo)', async () => {
    http.get.mockImplementation((url: string) => {
      if (url.endsWith('/insights')) return of({ data: { data: [] } });
      throw new Error('Meta caido');
    });

    const stats = await service.runNow();

    expect(stats.statusFailed).toBe(1);
    expect(prisma.metaCampaignMapping.update).not.toHaveBeenCalled();
  });
});

// 15/dic/2026: listado de campañas de la cuenta para asociarlas desde la UI.
describe('MetaAdsSyncService.listAccountCampaigns', () => {
  it('lista las campañas (paginadas, ordenadas por nombre) con la familia a la que estan asociadas', async () => {
    const prisma: any = {
      metaCampaignMapping: {
        findMany: jest.fn().mockResolvedValue([{ metaCampaignId: 'c-2', family: { name: 'LANDING VASOS' } }]),
      },
    };
    const settings = { getDecryptedCredentials: jest.fn().mockResolvedValue({ adAccountId: 'act_9', accessToken: 't' }) };
    const http = {
      get: jest.fn((url: string) => {
        if (url.endsWith('/act_9/campaigns')) {
          return of({
            data: {
              data: [{ id: 'c-2', name: 'Vasos_3€', effective_status: 'ACTIVE' }],
              paging: { next: 'https://graph/p2' },
            },
          });
        }
        return of({ data: { data: [{ id: 'c-1', name: 'CE_3€', effective_status: 'PAUSED' }] } });
      }),
    };
    const service = new MetaAdsSyncService(prisma, settings as any, http as any);

    const result = await service.listAccountCampaigns();

    expect(result).toEqual({
      configured: true,
      campaigns: [
        { id: 'c-1', name: 'CE_3€', effectiveStatus: 'PAUSED', mappedFamilyName: null },
        { id: 'c-2', name: 'Vasos_3€', effectiveStatus: 'ACTIVE', mappedFamilyName: 'LANDING VASOS' },
      ],
    });
    expect((http.get.mock.calls[0] as any[])[1].params.fields).toBe('id,name,effective_status');
  });

  it('sin credenciales de Meta no llama a Meta y devuelve configured: false', async () => {
    const http = { get: jest.fn() };
    const service = new MetaAdsSyncService(
      { metaCampaignMapping: { findMany: jest.fn() } } as any,
      { getDecryptedCredentials: jest.fn().mockResolvedValue(null) } as any,
      http as any,
    );

    expect(await service.listAccountCampaigns()).toEqual({ configured: false, campaigns: [] });
    expect(http.get).not.toHaveBeenCalled();
  });
});
