import { BadRequestException } from '@nestjs/common';
import {
  AcquisitionReportService,
  NO_CAMPAIGN_KEY,
  UNASSIGNED_KEY,
} from './acquisition-report.service';
import { AcquisitionSpendService } from './acquisition-spend.service';

/**
 * ADR-007. El SQL (fecha local en Europe/Madrid, primera BOCETO / primera
 * etiqueta de presupuesto y ultimo toque anterior via LATERAL) se valida contra
 * Postgres real; aqui se prueba la agregacion por semana martes-lunes y por dia
 * de envio, la inversion diaria, el objetivo y la madurez.
 */
describe('AcquisitionReportService (ADR-007)', () => {
  const families = [
    { id: 'f-pizza', name: 'LANDING PIZZA', country: 'ES', active: true, sortOrder: 20 },
    { id: 'f-pizza-fr', name: 'LANDING PIZZA FRANCIA', country: 'FR', active: true, sortOrder: 110 },
    { id: 'f-old', name: 'LANDING VIEJA', country: 'ES', active: false, sortOrder: 900 },
  ];

  let touchRows: any[];
  let attributedRows: any[];
  let timingRows: any[];
  let quoteRows: any[];
  let rates: any[];
  let targets: any[];
  let quoteLabelCode: string | null;
  // Gasto real de Meta (CampaignDailySpend). Vacio = aun no hay datos de Meta.
  let metaRows: { date: Date; spendCents: number; mapping: { familyId: string } }[];
  // 21/dic/2026: fallidos (ya agrupados por dia y familia, como la consulta)
  // y primer dia recibido de n8n (reparto o fallo): antes, failed = null.
  let failureRows: { day: Date; familyId: string | null; n: number }[];
  let firstDistributionDay: Date | null;
  let firstFailureDay: Date | null;
  // 23/dic/2026: copia local de las ventas a clientes nuevos (tabla completa)
  let salesRows: { month: Date; familyCode: number; countryCode: number; amount: string }[];

  const prisma = {
    investmentFamily: { findMany: jest.fn(), count: jest.fn() },
    familySpendRate: { findMany: jest.fn(), upsert: jest.fn() },
    familyLeadTarget: { findMany: jest.fn(), upsert: jest.fn() },
    acquisitionSettings: { findUnique: jest.fn(), upsert: jest.fn() },
    leadLabelDefinition: { findUnique: jest.fn(), count: jest.fn() },
    campaignDailySpend: { aggregate: jest.fn(), findMany: jest.fn() },
    leadDistributionDay: { aggregate: jest.fn() },
    outboundSendFailure: { aggregate: jest.fn() },
    newCustomerSale: { aggregate: jest.fn(), findMany: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  let service: AcquisitionReportService;

  const d = (key: string) => new Date(`${key}T00:00:00Z`);
  const touch = (leadId: string, day: string, familyId: string | null = 'f-pizza') => ({
    leadId,
    familyId,
    day: d(day),
  });
  const attributed = (touchAt: string, approved = false, familyId: string | null = 'f-pizza') => ({
    leadId: `${touchAt}-${familyId}`,
    touchAt: new Date(touchAt),
    firstReplyAt: null,
    bocetoAt: new Date(touchAt),
    approvedAt: approved ? new Date(touchAt) : null,
    familyId,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-11-25T10:00:00Z')); // miercoles
    touchRows = [];
    attributedRows = [];
    timingRows = [];
    quoteRows = [];
    rates = [];
    targets = [];
    quoteLabelCode = 'presupuesto-enviado';
    metaRows = [];
    failureRows = [];
    firstDistributionDay = null;
    firstFailureDay = null;
    salesRows = [];
    prisma.newCustomerSale.aggregate.mockImplementation(async () => ({
      _min: {
        month: salesRows.length ? new Date(Math.min(...salesRows.map((r) => r.month.getTime()))) : null,
      },
    }));
    prisma.newCustomerSale.findMany.mockImplementation(
      async (args: { where: { month: { gte: Date; lte: Date } } }) =>
        salesRows.filter((r) => r.month >= args.where.month.gte && r.month <= args.where.month.lte),
    );
    prisma.leadDistributionDay.aggregate.mockImplementation(async () => ({ _min: { date: firstDistributionDay } }));
    prisma.outboundSendFailure.aggregate.mockImplementation(async () => ({ _min: { date: firstFailureDay } }));
    // El primer dia con datos se calcula sobre TODA la tabla (metaRows hace
    // de tabla completa); findMany aplica el rango pedido como haria Prisma.
    prisma.campaignDailySpend.aggregate.mockImplementation(async () => ({
      _min: {
        date: metaRows.length
          ? new Date(Math.min(...metaRows.map((r) => r.date.getTime())))
          : null,
      },
    }));
    prisma.campaignDailySpend.findMany.mockImplementation(
      async (args: { where: { date: { gte: Date; lte: Date } } }) =>
        metaRows.filter((r) => r.date >= args.where.date.gte && r.date <= args.where.date.lte),
    );
    prisma.investmentFamily.findMany.mockResolvedValue(families);
    prisma.familySpendRate.findMany.mockImplementation(async () => rates);
    prisma.familyLeadTarget.findMany.mockImplementation(async () => targets);
    prisma.acquisitionSettings.findUnique.mockImplementation(async () => ({ quoteLabelCode }));
    prisma.leadLabelDefinition.findUnique.mockImplementation(async () =>
      quoteLabelCode ? { code: quoteLabelCode, name: 'Presupuesto enviado', color: null } : null,
    );
    prisma.$queryRaw.mockImplementation(async (sql: { sql: string }) => {
      if (sql.sql.includes('SELECT DISTINCT t."leadId"')) return touchRows;
      if (sql.sql.includes('acquisition:quotes')) return quoteRows;
      if (sql.sql.includes('acquisition:timings')) return timingRows;
      if (sql.sql.includes('acquisition:failures')) return failureRows;
      return attributedRows;
    });
    service = new AcquisitionReportService(prisma as any, new AcquisitionSpendService(prisma as any));
  });

  afterEach(() => jest.useRealTimers());

  const rate = (familyId: string, from: string, cents: number) => ({
    familyId,
    effectiveFrom: d(from),
    dailyAmountCents: cents,
  });
  const target = (familyId: string, from: string, cents: number | null) => ({
    familyId,
    effectiveFrom: d(from),
    targetCentsPerLead: cents,
  });

  // 15/dic/2026 (ADR-009): el panel deja de pedir la inversion a mano y usa
  // el gasto real de Meta desde el primer dia sincronizado.
  describe('inversion real de Meta', () => {
    const meta = (familyId: string, day: string, cents: number) => ({
      date: d(day),
      spendCents: cents,
      mapping: { familyId },
    });

    it('desde el primer dia con datos de Meta usa el gasto real (sumando campañas de la familia) y antes el manual', async () => {
      rates = [rate('f-pizza', '2026-11-01', 1000)];
      metaRows = [
        meta('f-pizza', '2026-11-20', 1500),
        meta('f-pizza', '2026-11-20', 500), // segunda campaña de la misma familia
        meta('f-pizza', '2026-11-21', 1200),
      ];

      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });

      // mar-jue (17-19) manual 3 x 10 €; vie 20 Meta 20 €; sab 21 Meta 12 €;
      // dom 22 y lun 23 sin datos de Meta -> nada (ya no se usa el manual).
      expect(report.rows.find((r) => r.key === 'f-pizza')!.periods[0].spendCents).toBe(3 * 1000 + 2000 + 1200);
    });

    it('una familia sin campaña en Meta no tiene inversion desde que hay datos de Meta', async () => {
      rates = [rate('f-pizza-fr', '2026-11-01', 1000)];
      metaRows = [meta('f-pizza', '2026-11-10', 999)];

      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });

      expect(report.rows.find((r) => r.key === 'f-pizza-fr')!.periods[0].spendCents).toBeNull();
    });

    it('una familia con gasto de Meta pero sin importes manuales aparece igualmente', async () => {
      metaRows = [meta('f-pizza-fr', '2026-11-18', 3300)];

      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });

      expect(report.rows.find((r) => r.key === 'f-pizza-fr')!.periods[0].spendCents).toBe(3300);
      expect(report.totals.totals.spendCents).toBe(3300);
    });

    it('vista diaria: el gasto de sabado y domingo de Meta se suma al lunes', async () => {
      metaRows = [
        meta('f-pizza', '2026-11-21', 100),
        meta('f-pizza', '2026-11-22', 200),
        meta('f-pizza', '2026-11-23', 300),
      ];

      const report = await service.getReport({ granularity: 'day', from: '2026-11-17', to: '2026-11-23' });

      const pizza = report.rows.find((r) => r.key === 'f-pizza')!;
      const monday = pizza.periods.find((p) => p.key === '2026-11-23')!;
      expect(monday.spendCents).toBe(600);
    });

    it('sin ningun dato de Meta todo sigue con los importes manuales', async () => {
      rates = [rate('f-pizza', '2026-11-01', 1000)];

      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });

      expect(report.rows.find((r) => r.key === 'f-pizza')!.periods[0].spendCents).toBe(7 * 1000);
    });
  });

  describe('vista semanal (martes-lunes)', () => {
    it('por defecto devuelve 8 semanas terminando en la semana actual (martes 24 - lunes 30)', async () => {
      const report = await service.getReport({});
      expect(report.granularity).toBe('week');
      expect(report.from).toBe('2026-10-06');
      expect(report.to).toBe('2026-11-30');
      expect(report.periods).toHaveLength(8);
      expect(report.periods[7]).toEqual({
        key: '2026-11-24',
        start: '2026-11-24',
        end: '2026-11-30',
        status: 'CURRENT',
      });
    });

    it('el lunes cierra la semana del martes anterior; leads distintos, bocetos, presupuestos e inversion diaria x 7', async () => {
      touchRows = [
        touch('a', '2026-11-17'),
        touch('b', '2026-11-17'),
        touch('a', '2026-11-20'), // mismo lead otra vez en la semana: cuenta 1
        touch('c', '2026-11-23'), // lunes: semana del 17
        touch('d', '2026-11-24'), // martes: semana siguiente (fuera del rango pedido)
      ];
      attributedRows = [attributed('2026-11-23T09:00:00Z', true), attributed('2026-11-18T09:00:00Z')];
      quoteRows = [{ leadId: 'b', touchAt: new Date('2026-11-17T09:00:00Z'), familyId: 'f-pizza' }];
      rates = [rate('f-pizza', '2026-11-01', 1000)];
      targets = [target('f-pizza', '2026-11-01', 3000)];

      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });

      expect(report.periods.map((p) => p.key)).toEqual(['2026-11-17']);
      const pizza = report.rows.find((r) => r.key === 'f-pizza')!;
      expect(pizza.periods[0]).toEqual({
        key: '2026-11-17',
        leads: 3,
        bocetos: 2,
        approved: 1,
        quotes: 1,
        spendCents: 7000,
        targetCentsPerLead: 3000,
        // 3 mensajes x 30 € = 90 € esperados; se invirtieron 70 €
        overspendCents: -2000,
        deviationRatio: -0.2222,
        // sin datos de n8n todavia: no se sabe (null, no 0)
        failed: null,
        newCustomerSalesCents: null, // solo en la vista mensual
      });
      expect(report.quoteLabel).toEqual(expect.objectContaining({ name: 'Presupuesto enviado' }));
      expect(report.totals.totals).toEqual(expect.objectContaining({ leads: 3, spendCents: 7000 }));
    });

    it('la inversion es "vigente hasta que la cambies": un cambio a mitad de semana suma cada dia con su importe', async () => {
      rates = [rate('f-pizza', '2026-11-01', 1000), rate('f-pizza', '2026-11-20', 2000)];
      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
      // mar-jue 3 x 10 € + vie-lun 4 x 20 €
      expect(report.rows.find((r) => r.key === 'f-pizza')!.periods[0].spendCents).toBe(3 * 1000 + 4 * 2000);
      // sin inversion cargada -> null (no 0)
      expect(report.rows.find((r) => r.key === 'f-pizza-fr')!.periods[0].spendCents).toBeNull();
    });

    it('objetivo: ponderado por los mensajes de cada dia; sin mensajes, media de los objetivos diarios', async () => {
      touchRows = [touch('a', '2026-11-17'), touch('b', '2026-11-20')];
      targets = [
        target('f-pizza', '2026-11-01', 3000),
        target('f-pizza', '2026-11-19', 2000),
        target('f-pizza-fr', '2026-11-01', 1000),
      ];
      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
      expect(report.rows.find((r) => r.key === 'f-pizza')!.periods[0].targetCentsPerLead).toBe(2500);
      expect(report.rows.find((r) => r.key === 'f-pizza-fr')!.periods[0].targetCentsPerLead).toBe(1000);
    });

    it('un objetivo null lo quita desde esa fecha', async () => {
      touchRows = [touch('a', '2026-11-24')];
      targets = [target('f-pizza', '2026-11-01', 3000), target('f-pizza', '2026-11-24', null)];
      const report = await service.getReport({ from: '2026-11-24', to: '2026-11-30' });
      expect(report.rows.find((r) => r.key === 'f-pizza')!.periods[0].targetCentsPerLead).toBeNull();
    });

    it('familias inactivas solo aparecen si tienen datos; "Sin familia" solo si hay datos', async () => {
      let report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
      expect(report.rows.map((r) => r.key)).toEqual(['f-pizza', 'f-pizza-fr']);

      touchRows = [touch('x', '2026-11-18', 'f-old'), touch('y', '2026-11-18', null)];
      report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
      expect(report.rows.map((r) => r.key)).toEqual(['f-pizza', 'f-pizza-fr', 'f-old', UNASSIGNED_KEY]);
    });

    it('groupBy=country suma las familias de cada pais (y el objetivo se pondera)', async () => {
      touchRows = [touch('a', '2026-11-17'), touch('b', '2026-11-17', 'f-old')];
      targets = [target('f-pizza', '2026-11-01', 3000), target('f-old', '2026-11-01', 1000)];
      rates = [rate('f-pizza', '2026-11-01', 1000), rate('f-pizza-fr', '2026-11-01', 500)];
      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23', groupBy: 'country' });
      const es = report.rows.find((r) => r.key === 'ES')!;
      const fr = report.rows.find((r) => r.key === 'FR')!;
      expect(es.periods[0]).toEqual(expect.objectContaining({ leads: 2, spendCents: 7000, targetCentsPerLead: 2000 }));
      expect(fr.periods[0]).toEqual(expect.objectContaining({ leads: 0, spendCents: 3500 }));
    });

    // 21/dic/2026: columna Fallidos (avisos de n8n de envios rechazados).
    describe('fallidos', () => {
      it('suma los fallidos de cada dia en la familia de su plantilla y en el total', async () => {
        firstDistributionDay = d('2026-11-17');
        failureRows = [
          { day: d('2026-11-17'), familyId: 'f-pizza', n: 2 },
          { day: d('2026-11-20'), familyId: 'f-pizza', n: 1 },
          { day: d('2026-11-18'), familyId: 'f-pizza-fr', n: 1 },
        ];
        const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
        expect(report.rows.find((r) => r.key === 'f-pizza')!.periods[0].failed).toBe(3);
        expect(report.rows.find((r) => r.key === 'f-pizza-fr')!.periods[0].failed).toBe(1);
        expect(report.totals.periods[0].failed).toBe(4);
        expect(report.totals.totals.failed).toBe(4);
        expect(report.failuresTrackedFrom).toBe('2026-11-17');
      });

      it('sin plantilla o con plantilla fuera del catalogo va a "Sin familia asignada"', async () => {
        firstFailureDay = d('2026-11-18');
        failureRows = [{ day: d('2026-11-18'), familyId: null, n: 2 }];
        const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
        const unassigned = report.rows.find((r) => r.key === UNASSIGNED_KEY)!;
        expect(unassigned.periods[0].failed).toBe(2);
        expect(report.totals.totals.failed).toBe(2);
      });

      it('antes del primer dato de n8n es null; desde ahi 0 si no hubo fallos', async () => {
        firstDistributionDay = d('2026-11-24');
        const report = await service.getReport({ from: '2026-11-10', to: '2026-11-24' });
        expect(report.periods.map((p) => p.key)).toEqual(['2026-11-10', '2026-11-17', '2026-11-24']);
        const pizza = report.rows.find((r) => r.key === 'f-pizza')!;
        expect(pizza.periods.map((p) => p.failed)).toEqual([null, null, 0]);
        expect(pizza.totals.failed).toBe(0);
      });

      it('sin ningun dato de n8n todo es null', async () => {
        const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
        expect(report.totals.totals.failed).toBeNull();
        expect(report.failuresTrackedFrom).toBeNull();
      });

      it('en la vista por pais se suman las familias del pais', async () => {
        firstDistributionDay = d('2026-11-17');
        failureRows = [
          { day: d('2026-11-17'), familyId: 'f-pizza', n: 1 },
          { day: d('2026-11-17'), familyId: 'f-old', n: 2 },
        ];
        const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23', groupBy: 'country' });
        expect(report.rows.find((r) => r.key === 'ES')!.periods[0].failed).toBe(3);
        expect(report.rows.find((r) => r.key === 'FR')!.periods[0].failed).toBe(0);
      });
    });

    // 21/dic/2026: Desvio y Sobrecoste de cada familia frente a su objetivo.
    describe('sobrecoste y desvio frente al objetivo', () => {
      it('sobrecoste = inversion - mensajes x objetivo vigente el dia de cada mensaje; desvio sobre ese coste esperado', async () => {
        touchRows = [touch('a', '2026-11-17'), touch('b', '2026-11-20')];
        targets = [target('f-pizza', '2026-11-01', 300), target('f-pizza', '2026-11-19', 200)];
        rates = [rate('f-pizza', '2026-11-01', 100)]; // 7 dias x 1 € = 7 €
        const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
        const cell = report.rows.find((r) => r.key === 'f-pizza')!.periods[0];
        // esperado 3 € + 2 € = 5 €; real 7 € -> +2 € y +40 %
        expect(cell.overspendCents).toBe(200);
        expect(cell.deviationRatio).toBe(0.4);
      });

      it('por debajo del objetivo da sobrecoste y desvio negativos', async () => {
        touchRows = [touch('a', '2026-11-17'), touch('b', '2026-11-18'), touch('c', '2026-11-19')];
        targets = [target('f-pizza', '2026-11-01', 400)];
        rates = [rate('f-pizza', '2026-11-01', 100)];
        const cell = (await service.getReport({ from: '2026-11-17', to: '2026-11-23' })).rows.find(
          (r) => r.key === 'f-pizza',
        )!.periods[0];
        expect(cell.overspendCents).toBe(700 - 1200);
        expect(cell.deviationRatio).toBe(-0.4167);
      });

      it('con inversion y sin mensajes todo es sobrecoste y el desvio no se puede calcular', async () => {
        targets = [target('f-pizza', '2026-11-01', 300)];
        rates = [rate('f-pizza', '2026-11-01', 100)];
        const cell = (await service.getReport({ from: '2026-11-17', to: '2026-11-23' })).rows.find(
          (r) => r.key === 'f-pizza',
        )!.periods[0];
        expect(cell.overspendCents).toBe(700);
        expect(cell.deviationRatio).toBeNull();
      });

      it('sin objetivo, sin inversion o con mensajes sin objetivo no hay sobrecoste (null)', async () => {
        // f-pizza: el objetivo empieza a mitad de semana -> un mensaje sin objetivo
        // f-pizza-fr: objetivo y mensajes pero sin inversion
        touchRows = [touch('a', '2026-11-17'), touch('b', '2026-11-20'), touch('c', '2026-11-18', 'f-pizza-fr')];
        targets = [target('f-pizza', '2026-11-19', 300), target('f-pizza-fr', '2026-11-01', 300)];
        rates = [rate('f-pizza', '2026-11-01', 100)];
        const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
        for (const key of ['f-pizza', 'f-pizza-fr']) {
          const cell = report.rows.find((r) => r.key === key)!.periods[0];
          expect(cell.overspendCents).toBeNull();
          expect(cell.deviationRatio).toBeNull();
        }
        expect(report.totals.totals.overspendCents).toBeNull();
      });

      it('los totales, el pais y varios periodos suman el sobrecoste de cada familia (sin "Sin familia")', async () => {
        touchRows = [
          touch('a', '2026-11-17'), // pizza ES, semana 17
          touch('b', '2026-11-24'), // pizza ES, semana 24
          touch('c', '2026-11-18', 'f-pizza-fr'),
          touch('d', '2026-11-18', null), // sin familia: no cuenta
        ];
        targets = [target('f-pizza', '2026-11-01', 500), target('f-pizza-fr', '2026-11-01', 1000)];
        rates = [rate('f-pizza', '2026-11-01', 100), rate('f-pizza-fr', '2026-11-01', 100)];
        const report = await service.getReport({ from: '2026-11-17', to: '2026-11-30' });
        const pizza = report.rows.find((r) => r.key === 'f-pizza')!;
        // cada semana: 7 € invertidos frente a 5 € esperados
        expect(pizza.periods.map((p) => p.overspendCents)).toEqual([200, 200]);
        expect(pizza.totals.overspendCents).toBe(400);
        expect(pizza.totals.deviationRatio).toBe(0.4);
        const fr = report.rows.find((r) => r.key === 'f-pizza-fr')!;
        // semana 17: 7 € frente a 10 €; semana 24: 7 € sin mensajes -> todo sobrecoste
        expect(fr.periods.map((p) => p.overspendCents)).toEqual([-300, 700]);
        expect(report.totals.periods[0].overspendCents).toBe(200 - 300);
        expect(report.totals.periods[0].deviationRatio).toBe(-0.0667); // -3 € / 15 €
        expect(report.totals.totals.overspendCents).toBe(400 + 400);
        expect(report.totals.totals.deviationRatio).toBe(0.4); // 8 € / (10 € + 10 €)

        const byCountry = await service.getReport({ from: '2026-11-17', to: '2026-11-30', groupBy: 'country' });
        expect(byCountry.rows.find((r) => r.key === 'ES')!.totals.overspendCents).toBe(400);
        expect(byCountry.rows.find((r) => r.key === 'FR')!.totals.overspendCents).toBe(400);
      });
    });

    it('marca como MADURA una semana cuando ya pasaron las semanas de madurez (4 por defecto)', async () => {
      const report = await service.getReport({ from: '2026-10-20', to: '2026-11-25' });
      const status = Object.fromEntries(report.periods.map((p) => [p.key, p.status]));
      expect(status['2026-10-20']).toBe('MATURE');
      expect(status['2026-10-27']).toBe('MATURE');
      expect(status['2026-11-03']).toBe('IN_PROGRESS');
      expect(status['2026-11-24']).toBe('CURRENT');
    });

    it('sin etiqueta de presupuesto configurada no consulta presupuestos', async () => {
      quoteLabelCode = null;
      const report = await service.getReport({ from: '2026-11-17', to: '2026-11-23' });
      expect(report.quoteLabel).toBeNull();
      const sqls = prisma.$queryRaw.mock.calls.map((c) => c[0].sql as string);
      expect(sqls.some((s) => s.includes('acquisition:quotes'))).toBe(false);
    });

    it('rechaza rangos invertidos o fechas invalidas', async () => {
      await expect(service.getReport({ from: '2026-11-30', to: '2026-11-01' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.getReport({ from: '2026-13-01' })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // 15/dic/2026: vista mensual (meses naturales), la que muestra la SPA por defecto.
  describe('vista mensual', () => {
    it('por defecto devuelve los ultimos 6 meses terminando en el mes actual', async () => {
      const report = await service.getReport({ granularity: 'month' });
      expect(report.granularity).toBe('month');
      expect(report.periods.map((p) => p.key)).toEqual([
        '2026-06-01',
        '2026-07-01',
        '2026-08-01',
        '2026-09-01',
        '2026-10-01',
        '2026-11-01',
      ]);
      expect(report.periods[5]).toEqual({
        key: '2026-11-01',
        start: '2026-11-01',
        end: '2026-11-30',
        status: 'CURRENT',
      });
      expect(report.from).toBe('2026-06-01');
      expect(report.to).toBe('2026-11-30');
    });

    it('agrupa mensajes, bocetos e inversion (manual y de Meta) por mes natural', async () => {
      touchRows = [touch('a', '2026-10-31'), touch('b', '2026-11-01'), touch('c', '2026-11-30')];
      attributedRows = [attributed('2026-10-31T09:00:00Z', true), attributed('2026-11-02T09:00:00Z')];
      rates = [rate('f-pizza', '2026-10-01', 1000)];
      metaRows = [
        { date: d('2026-11-10'), spendCents: 5000, mapping: { familyId: 'f-pizza' } },
        { date: d('2026-11-29'), spendCents: 2500, mapping: { familyId: 'f-pizza' } },
      ];

      const report = await service.getReport({ granularity: 'month', from: '2026-10-15', to: '2026-11-20' });

      expect(report.periods.map((p) => p.key)).toEqual(['2026-10-01', '2026-11-01']);
      const pizza = report.rows.find((r) => r.key === 'f-pizza')!;
      // octubre: 31 dias manuales a 10 € (Meta empieza el 10/nov)
      expect(pizza.periods[0]).toEqual(
        expect.objectContaining({ leads: 1, bocetos: 1, approved: 1, spendCents: 31 * 1000 }),
      );
      // noviembre: del 1 al 9 manual (9 x 10 €) y desde el 10 solo Meta
      expect(pizza.periods[1]).toEqual(
        expect.objectContaining({ leads: 2, bocetos: 1, approved: 0, spendCents: 9 * 1000 + 5000 + 2500 }),
      );
    });

    it('estado: madura cuando el ultimo dia del mes ya tiene el plazo de madurez', async () => {
      const report = await service.getReport({ granularity: 'month', from: '2026-06-01', to: '2026-11-01' });
      const status = Object.fromEntries(report.periods.map((p) => [p.key, p.status]));
      // sin aprobaciones, madurez provisional de 4 semanas; hoy es 25/nov
      expect(report.maturity.weeks).toBe(4);
      expect(status['2026-11-01']).toBe('CURRENT');
      // 31/oct + 28 dias = 28/nov, todavia no ha llegado
      expect(status['2026-10-01']).toBe('IN_PROGRESS');
      // 30/sep + 28 dias = 28/oct, ya paso
      expect(status['2026-09-01']).toBe('MATURE');
    });

    it('rechaza rangos de mas de 24 meses', async () => {
      await expect(
        service.getReport({ granularity: 'month', from: '2024-01-01', to: '2026-11-01' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('ventas a clientes nuevos (23/dic/2026)', () => {
    const sale = (month: string, familyCode: number, countryCode: number, amount: string) => ({
      month: d(month),
      familyCode,
      countryCode,
      amount,
    });
    const landing = (id: string, country: string, salesFamilyCodes: number[], active = true) => ({
      id,
      name: id,
      country,
      active,
      sortOrder: 0,
      salesFamilyCodes,
    });
    const salesOf = (report: Awaited<ReturnType<AcquisitionReportService['getReport']>>, key: string) =>
      report.rows.find((r) => r.key === key)?.periods.map((p) => p.newCustomerSalesCents);

    beforeEach(() => {
      prisma.investmentFamily.findMany.mockResolvedValue([
        landing('envio', 'ES', [3, 19, 29]),
        landing('asa', 'ES', []),
        landing('envio-fr', 'FR', [3, 19, 29]),
        landing('vieja', 'ES', [99], false),
      ]);
      // Todas con inversion todos los meses, salvo la desactivada
      rates = ['envio', 'asa', 'envio-fr'].map((id) => rate(id, '2026-01-01', 1000));
    });

    it('cada mes muestra solo sus ventas: sumando los codigos de la landing y separando por pais', async () => {
      salesRows = [
        sale('2026-10-01', 3, 1, '100.0000'),
        sale('2026-11-01', 3, 1, '28407.7500'),
        sale('2026-11-01', 29, 1, '102.0000'),
        sale('2026-11-01', 19, 1, '99.0000'),
        sale('2026-11-01', 3, 2, '415.0000'),
      ];
      const report = await service.getReport({ granularity: 'month', from: '2026-10-01', to: '2026-11-01' });

      expect(salesOf(report, 'envio')).toEqual([10_000, 2_860_875]);
      expect(salesOf(report, 'envio-fr')).toEqual([0, 41_500]);
      expect(report.totals.periods.map((p) => p.newCustomerSalesCents)).toEqual([10_000, 2_902_375]);

      const october = await service.getReport({ granularity: 'month', from: '2026-10-01', to: '2026-10-01' });
      expect(salesOf(october, 'envio')).toEqual([10_000]);
    });

    it('deja fuera de filas y total lo que no tiene landing en ese pais, y una landing sin codigos queda en null', async () => {
      salesRows = [
        sale('2026-11-01', 3, 1, '50.0000'),
        sale('2026-11-01', 46, 1, '900.0000'), // cliches: sin landing
        sale('2026-11-01', 3, 3, '700.0000'), // Italia: sin landing
        sale('2026-11-01', 3, 77, '600.0000'), // pais desconocido
      ];
      const report = await service.getReport({ granularity: 'month', from: '2026-11-01', to: '2026-11-01' });

      expect(salesOf(report, 'asa')).toEqual([null]);
      expect(report.rows.map((r) => r.key)).toEqual(['envio', 'asa', 'envio-fr']);
      expect(report.totals.totals.newCustomerSalesCents).toBe(5_000);
    });

    it('suma antes de redondear y admite importes negativos', async () => {
      salesRows = [
        sale('2026-11-01', 3, 1, '10.0040'),
        sale('2026-11-01', 29, 1, '10.0040'),
        sale('2026-11-01', 3, 2, '-5.5000'),
      ];
      const report = await service.getReport({ granularity: 'month', from: '2026-11-01', to: '2026-11-01' });

      expect(salesOf(report, 'envio')).toEqual([2_001]); // 20,0080 €, no 10,00 + 10,00
      expect(salesOf(report, 'envio-fr')).toEqual([-550]);
      expect(report.totals.totals.newCustomerSalesCents).toBe(1_451);
    });

    it('sin datos sincronizados o antes del primer mes es null; un mes con datos y sin ventas es 0', async () => {
      const empty = await service.getReport({ granularity: 'month', from: '2026-11-01', to: '2026-11-01' });
      expect(salesOf(empty, 'envio')).toEqual([null]);

      salesRows = [sale('2026-10-01', 3, 1, '1.0000')];
      const report = await service.getReport({ granularity: 'month', from: '2026-09-01', to: '2026-11-01' });
      expect(salesOf(report, 'envio')).toEqual([null, 100, 0]);
    });

    it('agrupa por pais', async () => {
      salesRows = [sale('2026-11-01', 3, 1, '50.0000'), sale('2026-11-01', 3, 2, '20.0000')];
      const report = await service.getReport({
        granularity: 'month',
        groupBy: 'country',
        from: '2026-11-01',
        to: '2026-11-01',
      });
      expect(salesOf(report, 'ES')).toEqual([5_000]);
      expect(salesOf(report, 'FR')).toEqual([2_000]);
    });

    it('sin inversion ni actividad ese mes no muestra ventas ni las suma en el pais o el total', async () => {
      rates = [rate('envio', '2026-01-01', 1000), rate('envio-fr', '2026-11-01', 1000)];
      salesRows = [
        sale('2026-10-01', 3, 1, '10.0000'),
        sale('2026-10-01', 3, 2, '20.0000'), // Francia aun no invertia en octubre
        sale('2026-11-01', 3, 2, '40.0000'),
        sale('2026-11-01', 99, 1, '30.0000'), // desactivada
      ];
      const range = { granularity: 'month' as const, from: '2026-10-01', to: '2026-11-01' };
      const report = await service.getReport(range);
      expect(salesOf(report, 'envio-fr')).toEqual([null, 4_000]);
      expect(salesOf(report, 'vieja')).toBeUndefined();
      expect(report.totals.periods.map((p) => p.newCustomerSalesCents)).toEqual([1_000, 4_000]);

      const byCountry = await service.getReport({ ...range, groupBy: 'country' });
      expect(salesOf(byCountry, 'FR')).toEqual([null, 4_000]);
    });

    it('con mensajes pero sin inversion si muestra sus ventas', async () => {
      rates = [];
      touchRows = [touch('a', '2026-11-10', 'envio')];
      salesRows = [sale('2026-11-01', 3, 1, '10.0000')];
      const report = await service.getReport({ granularity: 'month', from: '2026-11-01', to: '2026-11-01' });
      expect(salesOf(report, 'envio')).toEqual([1_000]);
    });

    it.each(['week', 'day'] as const)('en la vista %s no se consultan', async (granularity) => {
      salesRows = [sale('2026-11-01', 3, 1, '50.0000')];
      const report = await service.getReport({ granularity });
      expect(prisma.newCustomerSale.findMany).not.toHaveBeenCalled();
      expect(report.totals.totals.newCustomerSalesCents).toBeNull();
    });
  });

  describe('vista diaria (dias de envio)', () => {
    it('muestra mar-vie y lunes; el lunes suma la inversion y los leads de sabado y domingo', async () => {
      touchRows = [
        touch('a', '2026-11-17'),
        touch('b', '2026-11-21'), // sabado -> lunes 23
        touch('c', '2026-11-23'),
      ];
      rates = [rate('f-pizza', '2026-11-01', 1000)];
      const report = await service.getReport({ granularity: 'day', from: '2026-11-17', to: '2026-11-23' });

      expect(report.periods.map((p) => p.key)).toEqual([
        '2026-11-17',
        '2026-11-18',
        '2026-11-19',
        '2026-11-20',
        '2026-11-23',
      ]);
      expect(report.periods[4]).toEqual(expect.objectContaining({ start: '2026-11-21', end: '2026-11-23' }));
      const cells = report.rows.find((r) => r.key === 'f-pizza')!.periods;
      expect(cells[0]).toEqual(expect.objectContaining({ leads: 1, spendCents: 1000 }));
      expect(cells[4]).toEqual(expect.objectContaining({ leads: 2, spendCents: 3000 }));
      // la suma de los dias = la semana
      expect(report.rows.find((r) => r.key === 'f-pizza')!.totals.spendCents).toBe(7000);
    });

    it('por defecto es la semana actual (martes a lunes)', async () => {
      const report = await service.getReport({ granularity: 'day' });
      expect(report.from).toBe('2026-11-24');
      expect(report.to).toBe('2026-11-30');
      expect(report.periods.map((p) => p.status)).toEqual(['IN_PROGRESS', 'CURRENT', 'CURRENT', 'CURRENT', 'CURRENT']);
    });

    it('limita el rango diario', async () => {
      await expect(
        service.getReport({ granularity: 'day', from: '2026-01-01', to: '2026-11-23' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('tiempos de conversion y madurez', () => {
    const row = (
      touch: string,
      bocetoDays: number,
      approvalDays: number | null,
      familyId = 'f-pizza',
      replyDays: number | null = 0.5,
    ) => {
      const touchAt = new Date(`${touch}T10:00:00Z`);
      return {
        leadId: `${touch}-${bocetoDays}-${approvalDays}`,
        touchAt,
        firstReplyAt: replyDays === null ? null : new Date(touchAt.getTime() + replyDays * 86_400_000),
        bocetoAt: new Date(touchAt.getTime() + bocetoDays * 86_400_000),
        approvedAt:
          approvalDays === null ? null : new Date(touchAt.getTime() + approvalDays * 86_400_000),
        familyId,
      };
    };

    it('calcula percentiles, curva acumulada y semanas de madurez', async () => {
      // 10 aprobados: 8 dentro de la 2a semana (<14 dias), 2 mas tarde
      attributedRows = [
        ...[2, 3, 4, 5, 8, 9, 10, 13].map((days) => row('2026-10-05', 1, days)),
        row('2026-10-05', 2, 20),
        row('2026-10-05', 2, 30),
        row('2026-10-05', 1, null), // pedido sin aprobar
      ];
      timingRows = attributedRows;

      const lag = await service.getConversionLag({ from: '2026-10-05', to: '2026-11-23' });

      expect(lag.bocetos).toBe(11);
      expect(lag.approved).toBe(10);
      expect(lag.replied).toBe(11);
      expect(lag.daysEntryToApproval.p50).toBe(8);
      expect(lag.curveSample).toBe(10);
      expect(lag.curve[0]).toEqual({ week: 0, cumulativeShare: 0.4 }); // <7 dias: 2,3,4,5
      expect(lag.curve[1]).toEqual({ week: 1, cumulativeShare: 0.8 });
      expect(lag.maturityWeeks).toBe(2);
      expect(lag.byFamily).toEqual([
        expect.objectContaining({ key: 'f-pizza', name: 'LANDING PIZZA', bocetos: 11, approved: 10 }),
      ]);

      const maturity = await service.computeMaturity();
      expect(maturity).toEqual({ weeks: 2, threshold: 0.8, sampleSize: 10, estimated: false });
    });

    it('tramos pedidos por el usuario: primera respuesta -> boceto y boceto -> aprobado (media y percentiles)', async () => {
      timingRows = [
        // respuesta a las 12h, boceto al dia 1 -> 0.5 dias; aprobado al dia 3 -> 2 dias
        row('2026-11-02', 1, 3),
        // respuesta a las 12h, boceto al dia 2 -> 1.5 dias; aprobado al dia 6 -> 4 dias
        row('2026-11-02', 2, 6),
        // respuesta al dia 1, boceto al dia 4 -> 3 dias; sin aprobar
        row('2026-11-02', 4, null, 'f-pizza', 1),
        // no contesto antes de pedir el boceto: fuera del tramo 1, dentro del tramo 2
        row('2026-11-02', 1, 2, 'f-pizza', null),
      ];

      const lag = await service.getConversionLag({ from: '2026-11-02', to: '2026-11-23' });

      expect(lag.replied).toBe(3);
      expect(lag.daysReplyToBoceto).toEqual({ mean: 1.7, p50: 1.5, p80: 3, p90: 3 });
      // boceto -> aprobado: 2, 4, 1
      expect(lag.daysBocetoToApproval).toEqual({ mean: 2.3, p50: 2, p80: 4, p90: 4 });
      expect(lag.byFamily[0]).toEqual(
        expect.objectContaining({
          daysReplyToBoceto: expect.objectContaining({ p50: 1.5 }),
          daysBocetoToApproval: expect.objectContaining({ p50: 2 }),
        }),
      );
      // la curva/madurez sale de la cohorte de campañas (vacia aqui)
      expect(lag.curve).toEqual([]);
    });

    it('los tiempos NO dependen de n8n: bocetos sin contacto de n8n cuentan en "Sin contacto de n8n"', async () => {
      const bocetoAt = new Date('2026-11-10T10:00:00Z');
      timingRows = [
        {
          leadId: 'lead-organico',
          touchAt: null,
          familyId: null,
          firstReplyAt: new Date('2026-11-08T10:00:00Z'), // 2 dias antes
          bocetoAt,
          approvedAt: new Date('2026-11-13T10:00:00Z'), // 3 dias despues
        },
      ];
      attributedRows = []; // ningun lead de campaña

      const lag = await service.getConversionLag({ from: '2026-11-02', to: '2026-11-23' });

      expect(lag.bocetos).toBe(1);
      expect(lag.daysReplyToBoceto.mean).toBe(2);
      expect(lag.daysBocetoToApproval.mean).toBe(3);
      expect(lag.byFamily).toEqual([
        expect.objectContaining({ key: NO_CAMPAIGN_KEY, name: 'Sin contacto de n8n', bocetos: 1, approved: 1 }),
      ]);
    });

    it('filtra por la semana del boceto (no la del contacto)', async () => {
      timingRows = [
        { leadId: 'a', touchAt: null, familyId: null, firstReplyAt: null, bocetoAt: new Date('2026-10-20T10:00:00Z'), approvedAt: null },
        { leadId: 'b', touchAt: null, familyId: null, firstReplyAt: null, bocetoAt: new Date('2026-11-10T10:00:00Z'), approvedAt: null },
      ];
      const lag = await service.getConversionLag({ from: '2026-11-02', to: '2026-11-23' });
      expect(lag.bocetos).toBe(1);
      expect(lag.replied).toBe(0);
    });

    it('sin aprobaciones devuelve estadisticas nulas y curva vacia', async () => {
      attributedRows = [row('2026-11-02', 1, null)];
      timingRows = attributedRows;
      const lag = await service.getConversionLag({ from: '2026-11-02', to: '2026-11-23' });
      expect(lag.daysEntryToApproval).toEqual({ mean: null, p50: null, p80: null, p90: null });
      expect(lag.daysBocetoToApproval).toEqual({ mean: null, p50: null, p80: null, p90: null });
      expect(lag.curve).toEqual([]);
      expect(lag.maturityWeeks).toBeNull();
    });
  });

});
