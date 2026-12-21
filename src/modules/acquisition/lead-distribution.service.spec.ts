import { BadRequestException } from '@nestjs/common';
import { LeadDistributionService, normalizeSegment, segmentCountry } from './lead-distribution.service';

// 21/dic/2026: reparto diario de leads (totales) y control de soporte.
describe('LeadDistributionService', () => {
  const tx = {
    leadDistributionDay: { upsert: jest.fn() },
    leadDistributionItem: { deleteMany: jest.fn(), createMany: jest.fn() },
  };
  const prisma = {
    leadDistributionDay: { findMany: jest.fn(), findFirst: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  const alertMail = { sendDistributionControlAlert: jest.fn() };
  let service: LeadDistributionService;
  const now = new Date('2026-12-21T12:00:00Z'); // lunes 21/dic, 13:00 en Madrid
  const d = (key: string) => new Date(`${key}T00:00:00Z`);

  // Tablas simuladas
  let days: { id: string; date: Date; runs: number; unassigned: number; receivedAt: Date; executionId: string | null; items: { salesRep: string; segment: string; count: number }[] }[];
  let contactedRows: { day: Date; country: string | null; n: number }[];
  let failedRows: { day: Date; country: string | null; n: number }[];
  let touchDays: { day: Date }[];

  const day = (date: string, items: [string, string, number][], extra: Partial<(typeof days)[number]> = {}) => ({
    id: `day-${date}`,
    date: d(date),
    runs: 1,
    unassigned: 0,
    receivedAt: new Date(`${date}T09:05:00Z`),
    executionId: `exec-${date}`,
    items: items.map(([salesRep, segment, count]) => ({ salesRep, segment, count })),
    ...extra,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    days = [];
    contactedRows = [];
    failedRows = [];
    touchDays = [];
    prisma.$transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
    tx.leadDistributionDay.upsert.mockResolvedValue({ id: 'day-1', runs: 1 });
    prisma.leadDistributionDay.findMany.mockImplementation(
      async (args: { where: { date: { gte: Date; lte: Date } } }) =>
        days.filter((x) => x.date >= args.where.date.gte && x.date <= args.where.date.lte),
    );
    prisma.leadDistributionDay.findFirst.mockImplementation(async () => {
      const sorted = [...days].sort((a, b) => a.date.getTime() - b.date.getTime());
      return sorted[0] ? { date: sorted[0].date } : null;
    });
    prisma.$queryRaw.mockImplementation(async (sql: { sql: string }) => {
      if (sql.sql.includes('"OutboundSendFailure"')) return failedRows;
      if (sql.sql.includes('COUNT(*)')) return contactedRows;
      return touchDays;
    });
    service = new LeadDistributionService(prisma as any, alertMail as any);
  });

  describe('helpers', () => {
    it('pais de cada segmento: LANDING es España (tartas incluidas)', () => {
      expect(segmentCountry('LANDING')).toBe('ES');
      expect(segmentCountry('LANDING FRANCIA')).toBe('FR');
      expect(segmentCountry('landing italia')).toBe('IT');
      expect(segmentCountry('LANDING SUIZA')).toBe('CH');
      expect(segmentCountry('LANDING ALEMANIA')).toBe('DE');
    });

    it('normaliza espacios y mayusculas del segmento', () => {
      expect(normalizeSegment('  landing   francia ')).toBe('LANDING FRANCIA');
    });
  });

  describe('ingest', () => {
    const body = {
      schemaVersion: 1,
      date: '2026-12-21',
      executionId: 'exec-1',
      unassigned: 2,
      items: [
        { salesRep: 'Sofía', segment: 'LANDING', count: 10 },
        { salesRep: 'Sofía', segment: 'landing francia', count: 3 },
        { salesRep: ' Lidia ', segment: 'LANDING', count: 8 },
        { salesRep: 'Sofía', segment: 'LANDING', count: 2 }, // repetido: se suma
      ],
    };

    it('guarda el dia y sustituye sus lineas (sumando repetidos y normalizando)', async () => {
      const result = await service.ingest(body as any, now);

      expect(tx.leadDistributionDay.upsert).toHaveBeenCalledWith({
        where: { date: d('2026-12-21') },
        create: { date: d('2026-12-21'), executionId: 'exec-1', schemaVersion: 1, unassigned: 2, receivedAt: now },
        update: {
          executionId: 'exec-1',
          schemaVersion: 1,
          unassigned: 2,
          receivedAt: now,
          runs: { increment: 1 },
        },
        select: { id: true, runs: true },
      });
      expect(tx.leadDistributionItem.deleteMany).toHaveBeenCalledWith({ where: { dayId: 'day-1' } });
      expect(tx.leadDistributionItem.createMany).toHaveBeenCalledWith({
        data: [
          { dayId: 'day-1', salesRep: 'Sofía', segment: 'LANDING', count: 12 },
          { dayId: 'day-1', salesRep: 'Sofía', segment: 'LANDING FRANCIA', count: 3 },
          { dayId: 'day-1', salesRep: 'Lidia', segment: 'LANDING', count: 8 },
        ],
      });
      expect(result).toEqual({ date: '2026-12-21', runs: 1, replaced: false, total: 23 });
    });

    it('una segunda ejecucion el mismo dia sustituye (no suma) y lo indica', async () => {
      tx.leadDistributionDay.upsert.mockResolvedValue({ id: 'day-1', runs: 2 });
      const result = await service.ingest(body as any, now);
      expect(tx.leadDistributionItem.deleteMany).toHaveBeenCalledWith({ where: { dayId: 'day-1' } });
      expect(result.replaced).toBe(true);
      expect(result.runs).toBe(2);
    });

    it('sin lineas deja el dia vacio (no llama a createMany)', async () => {
      await service.ingest({ ...body, items: [] } as any, now);
      expect(tx.leadDistributionItem.deleteMany).toHaveBeenCalled();
      expect(tx.leadDistributionItem.createMany).not.toHaveBeenCalled();
    });

    it('rechaza una fecha imposible', async () => {
      await expect(service.ingest({ ...body, date: '2026-02-30' } as any, now)).rejects.toThrow(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('getDistribution', () => {
    it('suma los dias del periodo por comercial y segmento, con columnas ordenadas', async () => {
      days = [
        day('2026-12-15', [['Sofía', 'LANDING', 10], ['Sofía', 'LANDING SUIZA', 1], ['Lidia', 'LANDING', 4]], { unassigned: 1 }),
        day('2026-12-16', [['Sofía', 'LANDING', 5], ['Lidia', 'LANDING FRANCIA', 3], ['Lidia', 'LANDING ITALIA', 2]]),
        day('2026-12-30', [['Sofía', 'LANDING', 99]]), // fuera del rango
      ];
      touchDays = [{ day: d('2026-12-15') }, { day: d('2026-12-16') }];

      const result = await service.getDistribution('2026-12-15', '2026-12-21', now);

      expect(result.segments).toEqual(['LANDING', 'LANDING FRANCIA', 'LANDING ITALIA', 'LANDING SUIZA']);
      expect(result.rows).toEqual([
        { salesRep: 'Sofía', counts: { LANDING: 15, 'LANDING SUIZA': 1 }, total: 16 },
        { salesRep: 'Lidia', counts: { LANDING: 4, 'LANDING FRANCIA': 3, 'LANDING ITALIA': 2 }, total: 9 },
      ]);
      expect(result.totals).toEqual({
        counts: { LANDING: 19, 'LANDING SUIZA': 1, 'LANDING FRANCIA': 3, 'LANDING ITALIA': 2 },
        total: 25,
      });
      expect(result.unassigned).toBe(1);
      expect(result.trackingStart).toBe('2026-12-15');
      expect(result.missingDays).toEqual([]);
    });

    it('marca los dias con contactos de n8n pero sin reparto (desde el primer reparto, hasta hoy)', async () => {
      days = [day('2026-12-15', [['Sofía', 'LANDING', 1]])];
      touchDays = [
        { day: d('2026-12-12') }, // antes del primer reparto: no se reclama
        { day: d('2026-12-15') },
        { day: d('2026-12-17') },
        { day: d('2026-12-18') },
      ];
      const result = await service.getDistribution('2026-12-01', '2026-12-31', now);
      expect(result.missingDays).toEqual(['2026-12-17', '2026-12-18']);
    });

    it('sin ningun reparto recibido no reclama dias', async () => {
      touchDays = [{ day: d('2026-12-15') }];
      const result = await service.getDistribution('2026-12-01', '2026-12-31', now);
      expect(result.trackingStart).toBeNull();
      expect(result.missingDays).toEqual([]);
      expect(result.rows).toEqual([]);
      expect(result.totals.total).toBe(0);
    });

    it('valida el rango', async () => {
      await expect(service.getDistribution('2026-12-31', '2026-12-01', now)).rejects.toThrow(BadRequestException);
      await expect(service.getDistribution('2025-01-01', '2026-12-31', now)).rejects.toThrow(BadRequestException);
    });
  });

  describe('getControl', () => {
    it('OK cuando repartidos = contactados + fallidos', async () => {
      days = [day('2026-12-21', [['Sofía', 'LANDING', 10], ['Lidia', 'LANDING FRANCIA', 3]], { unassigned: 1 })];
      contactedRows = [
        { day: d('2026-12-21'), country: 'ES', n: 9 },
        { day: d('2026-12-21'), country: 'FR', n: 3 },
      ];
      failedRows = [{ day: d('2026-12-21'), country: 'ES', n: 1 }];

      const { days: control } = await service.getControl('2026-12-21', '2026-12-21', now);

      expect(control).toEqual([
        {
          date: '2026-12-21',
          status: 'OK',
          distributed: 13,
          unassigned: 1,
          contacted: 12,
          failed: 1,
          difference: 0,
          runs: 1,
          byCountry: [
            { country: 'ES', distributed: 10, contacted: 9, failed: 1 },
            { country: 'FR', distributed: 3, contacted: 3, failed: 0 },
          ],
        },
      ]);
    });

    it('MISMATCH con la diferencia sin explicar', async () => {
      days = [day('2026-12-21', [['Sofía', 'LANDING', 10]])];
      contactedRows = [{ day: d('2026-12-21'), country: 'ES', n: 7 }];
      failedRows = [{ day: d('2026-12-21'), country: null, n: 1 }]; // sin familia
      const { days: control } = await service.getControl('2026-12-21', '2026-12-21', now);
      expect(control[0]).toEqual(
        expect.objectContaining({ status: 'MISMATCH', distributed: 10, contacted: 7, failed: 1, difference: 2 }),
      );
      expect(control[0].byCountry).toContainEqual({ country: 'SIN_FAMILIA', distributed: 0, contacted: 0, failed: 1 });
    });

    it('MISSING_DISTRIBUTION si hubo contactos y no llego el reparto; los dias sin actividad no salen', async () => {
      days = [day('2026-12-15', [['Sofía', 'LANDING', 1]])];
      contactedRows = [
        { day: d('2026-12-15'), country: 'ES', n: 1 },
        { day: d('2026-12-17'), country: 'ES', n: 5 },
      ];
      const { days: control } = await service.getControl('2026-12-15', '2026-12-21', now);
      expect(control.map((c) => [c.date, c.status])).toEqual([
        ['2026-12-15', 'OK'],
        ['2026-12-17', 'MISSING_DISTRIBUTION'],
      ]);
      expect(control[1]).toEqual(expect.objectContaining({ distributed: null, difference: null, contacted: 5 }));
    });

    it('no controla antes del primer reparto ni despues de hoy', async () => {
      days = [day('2026-12-21', [['Sofía', 'LANDING', 1]])];
      contactedRows = [{ day: d('2026-12-21'), country: 'ES', n: 1 }];
      const result = await service.getControl('2026-12-01', '2026-12-31', now);
      expect(result.trackingStart).toBe('2026-12-21');
      expect(result.days.map((x) => x.date)).toEqual(['2026-12-21']);
    });

    it('sin ningun reparto no hay control', async () => {
      contactedRows = [{ day: d('2026-12-21'), country: 'ES', n: 1 }];
      expect(await service.getControl('2026-12-01', '2026-12-31', now)).toEqual({ trackingStart: null, days: [] });
    });
  });

  describe('runDailyControl', () => {
    it('avisa por correo si el dia no cuadra', async () => {
      days = [day('2026-12-21', [['Sofía', 'LANDING', 10]])];
      contactedRows = [{ day: d('2026-12-21'), country: 'ES', n: 8 }];
      await service.runDailyControl(now);
      expect(alertMail.sendDistributionControlAlert).toHaveBeenCalledWith(
        expect.objectContaining({ date: '2026-12-21', status: 'MISMATCH', difference: 2 }),
      );
    });

    it('no avisa si cuadra o si no hubo actividad', async () => {
      days = [day('2026-12-21', [['Sofía', 'LANDING', 8]])];
      contactedRows = [{ day: d('2026-12-21'), country: 'ES', n: 8 }];
      await service.runDailyControl(now);
      days = [day('2026-12-14', [['Sofía', 'LANDING', 8]])];
      contactedRows = [];
      await service.runDailyControl(now);
      expect(alertMail.sendDistributionControlAlert).not.toHaveBeenCalled();
    });

    it('nunca lanza aunque falle el correo', async () => {
      days = [day('2026-12-21', [['Sofía', 'LANDING', 10]])];
      alertMail.sendDistributionControlAlert.mockRejectedValue(new Error('smtp caido'));
      await expect(service.runDailyControl(now)).resolves.toBeUndefined();
    });
  });
});
