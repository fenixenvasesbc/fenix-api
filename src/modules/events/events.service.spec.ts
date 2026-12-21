import { Test, TestingModule } from '@nestjs/testing';
import { EventsService } from './events.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AcquisitionTouchService } from '../acquisition/acquisition-touch.service';
import { SendFailureService } from '../acquisition/send-failure.service';

describe('EventsService', () => {
  let service: EventsService;
  const prisma = {
    account: { findUnique: jest.fn() },
    lead: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    message: { create: jest.fn(), findUnique: jest.fn() },
  };
  const acquisitionTouches = { recordTouch: jest.fn() };
  const sendFailures = { resolveForAccepted: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AcquisitionTouchService, useValue: acquisitionTouches },
        { provide: SendFailureService, useValue: sendFailures },
      ],
    }).compile();

    service = module.get<EventsService>(EventsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('registerOutboundAccepted -> captacion (ADR-007)', () => {
    const baseBody = {
      id: 'ycloud-msg-1',
      status: 'accepted',
      from: '+34600000000',
      to: '+34611111111',
      wabaId: 'waba-1',
      createTime: '2026-11-23T09:00:00.000Z',
      template: { name: 'cajas_pizza_es', language: { code: 'es_ES' } },
    };

    beforeEach(() => {
      prisma.account.findUnique.mockResolvedValue({ id: 'acc-1' });
      prisma.lead.findUnique.mockResolvedValue(null);
      prisma.lead.create.mockResolvedValue({ id: 'lead-1' });
      prisma.message.create.mockResolvedValue({ id: 'msg-1' });
    });

    it('registra el toque con la plantilla, la hora del proveedor y el id de YCloud', async () => {
      await service.registerOutboundAccepted(baseBody as any);

      expect(acquisitionTouches.recordTouch).toHaveBeenCalledWith({
        leadId: 'lead-1',
        templateName: 'cajas_pizza_es',
        occurredAt: new Date('2026-11-23T09:00:00.000Z'),
        externalMessageId: 'ycloud-msg-1',
      });
      expect(prisma.message.create).toHaveBeenCalled();
    });

    // 21/dic/2026: un envio correcto anula el aviso de fallo del mismo dia
    it('pide anular los fallos de ese dia al mismo numero desde la misma cuenta', async () => {
      await service.registerOutboundAccepted(baseBody as any);

      expect(sendFailures.resolveForAccepted).toHaveBeenCalledWith({
        accountId: 'acc-1',
        phoneE164: '+34611111111',
        occurredAt: new Date('2026-11-23T09:00:00.000Z'),
      });
    });

    it('sin plantilla delega igual (el servicio lo ignora) y el mensaje se guarda', async () => {
      await service.registerOutboundAccepted({ ...baseBody, template: undefined, type: 'text' } as any);

      expect(acquisitionTouches.recordTouch).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: undefined }),
      );
      expect(prisma.message.create).toHaveBeenCalled();
    });
  });

  // Fix 10/dic/2026: Lead.preferredLanguage se completa con el idioma real
  // de la primera plantilla automatica (template.language.code), en vez de
  // quedar en null para siempre -- ver nota en registerOutboundAccepted().
  describe('registerOutboundAccepted -> preferredLanguage (fix 10/dic/2026)', () => {
    const baseBody = {
      id: 'ycloud-msg-it-1',
      status: 'accepted',
      from: '+34600000000',
      to: '+393388131723',
      wabaId: 'waba-1',
      createTime: '2026-12-10T09:00:00.000Z',
      template: { name: 'cajas_pizza_it', language: { code: 'it' } },
    };

    beforeEach(() => {
      prisma.account.findUnique.mockResolvedValue({ id: 'acc-1' });
      prisma.message.create.mockResolvedValue({ id: 'msg-1' });
    });

    it('lead nuevo: guarda preferredLanguage con el idioma real de la plantilla (it, no español)', async () => {
      prisma.lead.findUnique.mockResolvedValue(null);
      prisma.lead.create.mockResolvedValue({ id: 'lead-it-1' });

      await service.registerOutboundAccepted(baseBody as any);

      expect(prisma.lead.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ preferredLanguage: 'it' }),
        }),
      );
    });

    it('lead nuevo sin plantilla: preferredLanguage queda null (no hay dato que inventar)', async () => {
      prisma.lead.findUnique.mockResolvedValue(null);
      prisma.lead.create.mockResolvedValue({ id: 'lead-it-2' });

      await service.registerOutboundAccepted({ ...baseBody, template: undefined } as any);

      expect(prisma.lead.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ preferredLanguage: null }),
        }),
      );
    });

    it('lead existente sin preferredLanguage: lo completa con el idioma de este envío (backfill en caliente)', async () => {
      prisma.lead.findUnique.mockResolvedValue({
        id: 'lead-it-3',
        name: 'Mario',
        email: 'mario@example.com',
        firstOutboundAt: new Date('2026-12-01T00:00:00.000Z'),
        preferredLanguage: null,
      });

      await service.registerOutboundAccepted(baseBody as any);

      expect(prisma.lead.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'lead-it-3' },
          data: expect.objectContaining({ preferredLanguage: 'it' }),
        }),
      );
    });

    it('lead existente CON preferredLanguage ya seteado: nunca lo pisa', async () => {
      prisma.lead.findUnique.mockResolvedValue({
        id: 'lead-it-4',
        name: 'Mario',
        email: 'mario@example.com',
        firstOutboundAt: new Date('2026-12-01T00:00:00.000Z'),
        preferredLanguage: 'es_ES',
      });

      await service.registerOutboundAccepted(baseBody as any);

      // Este envio SI actualiza otros campos (firstOutboundTemplateName),
      // asi que lead.update igual se llama -- lo que importa es que su
      // `data` no incluya preferredLanguage en absoluto.
      expect(prisma.lead.update).toHaveBeenCalled();
      const updateCall = prisma.lead.update.mock.calls[0][0];
      expect(updateCall.data).not.toHaveProperty('preferredLanguage');
    });
  });
});
