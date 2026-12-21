import { Prisma } from '@prisma/client';
import { SendFailureService } from './send-failure.service';

// 21/dic/2026: avisos de envio rechazado por YCloud desde n8n.
describe('SendFailureService', () => {
  const prisma = {
    account: { findFirst: jest.fn() },
    outboundSendFailure: { create: jest.fn(), updateMany: jest.fn() },
    $queryRaw: jest.fn(),
  };
  const config = { get: jest.fn() };
  let service: SendFailureService;
  const now = new Date('2026-12-21T10:30:00Z'); // lunes, 11:30 en Madrid

  const body = (extra: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    from: '+34 600 000 000',
    to: '+34611111111',
    template: ' cajas_pizza_es ',
    campaign: '/landing-pizza',
    reason: 'Número sin WhatsApp',
    errorCode: '400',
    ...extra,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    config.get.mockImplementation((key: string) => (key === 'N8N_API_KEY' ? 'clave-de-prueba' : undefined));
    prisma.account.findFirst.mockResolvedValue({ id: 'acc-1' });
    prisma.outboundSendFailure.create.mockResolvedValue({});
    prisma.$queryRaw.mockResolvedValue([]);
    service = new SendFailureService(prisma as any, config as any);
  });

  describe('fingerprint', () => {
    it('solo cuenta los digitos: el mismo numero con o sin formato da la misma huella', () => {
      expect(service.fingerprint('+34 611 111 111')).toBe(service.fingerprint('34611111111'));
      expect(service.fingerprint('+34611111111')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('no guarda el numero en claro ni es un hash sin clave', () => {
      const hash = service.fingerprint('+34611111111')!;
      expect(hash).not.toContain('611111111');
      config.get.mockReturnValue('otra-clave');
      expect(service.fingerprint('+34611111111')).not.toBe(hash);
    });

    it('sin digitos devuelve null', () => {
      expect(service.fingerprint('')).toBeNull();
      expect(service.fingerprint(null)).toBeNull();
      expect(service.fingerprint('sin numero')).toBeNull();
    });

    it('sin N8N_API_KEY falla en vez de calcular una huella debil', () => {
      config.get.mockReturnValue(undefined);
      expect(() => service.fingerprint('+34611111111')).toThrow('N8N_API_KEY');
    });
  });

  describe('ingest', () => {
    it('guarda el fallo con el dia de Madrid, la cuenta y la huella (sin el telefono)', async () => {
      const result = await service.ingest(body() as any, now);

      expect(result).toEqual({ status: 'stored', resolved: false });
      expect(prisma.account.findFirst).toHaveBeenCalledWith({
        where: { phoneE164: '+34600000000' },
        select: { id: true },
      });
      const data = prisma.outboundSendFailure.create.mock.calls[0][0].data;
      expect(data).toEqual({
        dedupeKey: expect.stringMatching(/^[0-9a-f]{64}$/),
        date: new Date('2026-12-21T00:00:00Z'),
        occurredAt: now,
        accountId: 'acc-1',
        fromPhone: '+34600000000',
        phoneHash: service.fingerprint('+34611111111'),
        templateName: 'cajas_pizza_es',
        campaign: '/landing-pizza',
        reason: 'Número sin WhatsApp',
        errorCode: '400',
      });
      expect(JSON.stringify(data)).not.toContain('611111111');
    });

    it('usa occurredAt si llega: un fallo de las 23:30 UTC es del dia siguiente en Madrid', async () => {
      await service.ingest(body({ occurredAt: '2026-12-21T23:30:00Z' }) as any, now);
      expect(prisma.outboundSendFailure.create.mock.calls[0][0].data.date).toEqual(new Date('2026-12-22T00:00:00Z'));
    });

    it('el mismo aviso repetido tiene la misma clave y se ignora como duplicado', async () => {
      await service.ingest(body() as any, now);
      const firstKey = prisma.outboundSendFailure.create.mock.calls[0][0].data.dedupeKey;
      prisma.outboundSendFailure.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('duplicado', { code: 'P2002', clientVersion: 'test' }),
      );

      const result = await service.ingest(body() as any, now);

      expect(prisma.outboundSendFailure.create.mock.calls[1][0].data.dedupeKey).toBe(firstKey);
      expect(result).toEqual({ status: 'duplicate', resolved: false });
    });

    it('otro dia, otra plantilla u otro numero son fallos distintos', async () => {
      await service.ingest(body() as any, now);
      await service.ingest(body({ template: 'otra_plantilla' }) as any, now);
      await service.ingest(body({ to: '+34622222222' }) as any, now);
      await service.ingest(body() as any, new Date('2026-12-22T10:30:00Z'));
      const keys = prisma.outboundSendFailure.create.mock.calls.map((c) => c[0].data.dedupeKey);
      expect(new Set(keys).size).toBe(4);
    });

    it('sin telefono no se puede deduplicar: cada aviso cuenta', async () => {
      await service.ingest(body({ to: undefined }) as any, now);
      await service.ingest(body({ to: undefined }) as any, now);
      const [a, b] = prisma.outboundSendFailure.create.mock.calls.map((c) => c[0].data);
      expect(a.phoneHash).toBeNull();
      expect(a.dedupeKey).toMatch(/^nophone:/);
      expect(a.dedupeKey).not.toBe(b.dedupeKey);
    });

    it('plantilla vacia se guarda como null con la campaña, para "Sin familia asignada"', async () => {
      await service.ingest(body({ template: '  ' }) as any, now);
      const data = prisma.outboundSendFailure.create.mock.calls[0][0].data;
      expect(data.templateName).toBeNull();
      expect(data.campaign).toBe('/landing-pizza');
    });

    it('cuenta desconocida: se guarda igual, sin cuenta', async () => {
      prisma.account.findFirst.mockResolvedValue(null);
      const result = await service.ingest(body() as any, now);
      expect(prisma.outboundSendFailure.create.mock.calls[0][0].data.accountId).toBeNull();
      expect(result.resolved).toBe(false);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('si el envio correcto al mismo numero ya llego ese dia, el fallo nace anulado', async () => {
      prisma.$queryRaw.mockResolvedValue([{ phone: '+34 699 999 999' }, { phone: '+34611111111' }]);

      const result = await service.ingest(body() as any, now);

      expect(result).toEqual({ status: 'stored', resolved: true });
      const key = prisma.outboundSendFailure.create.mock.calls[0][0].data.dedupeKey;
      expect(prisma.outboundSendFailure.updateMany).toHaveBeenCalledWith({
        where: { dedupeKey: key, resolvedAt: null },
        data: { resolvedAt: now },
      });
    });

    it('si ese dia se contacto a otros numeros, el fallo sigue contando', async () => {
      prisma.$queryRaw.mockResolvedValue([{ phone: '+34699999999' }]);
      const result = await service.ingest(body() as any, now);
      expect(result.resolved).toBe(false);
      expect(prisma.outboundSendFailure.updateMany).not.toHaveBeenCalled();
    });

    it('un error de base de datos distinto de duplicado se propaga', async () => {
      prisma.outboundSendFailure.create.mockRejectedValue(new Error('db caida'));
      await expect(service.ingest(body() as any, now)).rejects.toThrow('db caida');
    });
  });

  describe('resolveForAccepted', () => {
    it('anula los fallos de ese dia al mismo numero desde la misma cuenta', async () => {
      await service.resolveForAccepted({
        accountId: 'acc-1',
        phoneE164: '+34611111111',
        occurredAt: new Date('2026-12-21T10:45:00Z'),
      });

      expect(prisma.outboundSendFailure.updateMany).toHaveBeenCalledWith({
        where: {
          accountId: 'acc-1',
          phoneHash: service.fingerprint('+34611111111'),
          date: new Date('2026-12-21T00:00:00Z'),
          resolvedAt: null,
        },
        data: { resolvedAt: expect.any(Date) },
      });
    });

    it('nunca lanza: un fallo aqui no puede tumbar el registro del mensaje', async () => {
      prisma.outboundSendFailure.updateMany.mockRejectedValue(new Error('db caida'));
      await expect(
        service.resolveForAccepted({ accountId: 'acc-1', phoneE164: '+34611111111', occurredAt: now }),
      ).resolves.toBeUndefined();

      config.get.mockReturnValue(undefined); // sin clave
      await expect(
        service.resolveForAccepted({ accountId: 'acc-1', phoneE164: '+34611111111', occurredAt: now }),
      ).resolves.toBeUndefined();
    });
  });
});
