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
