import { BadRequestException, ConflictException } from '@nestjs/common';
import { AcquisitionCatalogService } from './acquisition-catalog.service';

describe('AcquisitionCatalogService (ADR-007, plantillas)', () => {
  const prisma = {
    investmentFamily: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    acquisitionTemplate: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  };
  const touches = { backfillTemplate: jest.fn() };
  let service: AcquisitionCatalogService;

  beforeEach(() => {
    jest.resetAllMocks();
    service = new AcquisitionCatalogService(prisma as any, touches as any);
  });

  it('listTemplates pone primero las pendientes de asignar', async () => {
    prisma.acquisitionTemplate.findMany.mockResolvedValue([
      { id: 'a', templateName: 'bolsas_es', familyId: 'f1', _count: { touches: 3 } },
      { id: 'b', templateName: 'nueva_es', familyId: null, _count: { touches: 1 } },
    ]);
    const list = await service.listTemplates();
    expect(list.map((t) => [t.templateName, t.touchCount])).toEqual([
      ['nueva_es', 1],
      ['bolsas_es', 3],
    ]);
  });

  it('crear una plantilla reconstruye su historico de envios de n8n', async () => {
    prisma.investmentFamily.findUnique.mockResolvedValue({ id: 'f1' });
    prisma.acquisitionTemplate.create.mockResolvedValue({ id: 't1', templateName: 'pizza_italia', familyId: 'f1' });
    touches.backfillTemplate.mockResolvedValue(12);

    const created = await service.createTemplate({ templateName: ' pizza_italia ', familyId: 'f1' });

    expect(prisma.acquisitionTemplate.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: { templateName: 'pizza_italia', familyId: 'f1' } }),
    );
    expect(touches.backfillTemplate).toHaveBeenCalledWith('t1', 'pizza_italia');
    expect(created.backfilled).toBe(12);
  });

  it('rechaza nombres de plantilla no validos', async () => {
    await expect(service.createTemplate({ templateName: 'con espacios' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('no permite renombrar ni borrar una plantilla con leads registrados', async () => {
    prisma.acquisitionTemplate.findUnique.mockResolvedValue({
      id: 't1',
      templateName: 'cajas_pizza_es',
      _count: { touches: 5 },
    });

    await expect(service.updateTemplate('t1', { templateName: 'otra_es' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.deleteTemplate('t1')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.acquisitionTemplate.delete).not.toHaveBeenCalled();
  });

  it('reasignar familia no relanza el historico (la familia se resuelve al consultar)', async () => {
    prisma.acquisitionTemplate.findUnique.mockResolvedValue({
      id: 't1',
      templateName: 'cajas_pizza_es',
      _count: { touches: 5 },
    });
    prisma.investmentFamily.findUnique.mockResolvedValue({ id: 'f2' });
    prisma.acquisitionTemplate.update.mockResolvedValue({ id: 't1', templateName: 'cajas_pizza_es', familyId: 'f2' });

    const updated = await service.updateTemplate('t1', { familyId: 'f2' });

    expect(prisma.acquisitionTemplate.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { templateName: undefined, familyId: 'f2', autoCreated: false } }),
    );
    expect(touches.backfillTemplate).not.toHaveBeenCalled();
    expect(updated.backfilled).toBe(0);
  });

  describe('codigos de ventas a clientes nuevos (23/dic/2026)', () => {
    const current = { id: 'f1', country: 'ES', salesFamilyCodes: [3, 29] };

    it('guarda los codigos si ninguna otra landing del pais los usa', async () => {
      prisma.investmentFamily.findUnique.mockResolvedValue(current);
      prisma.investmentFamily.findFirst.mockResolvedValue(null);
      await service.updateFamily('f1', { salesFamilyCodes: [3, 19] });

      expect(prisma.investmentFamily.findFirst.mock.calls[0][0].where).toEqual({
        country: 'ES',
        salesFamilyCodes: { hasSome: [3, 19] },
        id: { not: 'f1' },
      });
      expect(prisma.investmentFamily.update.mock.calls[0][0].data.salesFamilyCodes).toEqual([3, 19]);
    });

    it('rechaza un codigo que ya tiene otra landing del mismo pais', async () => {
      prisma.investmentFamily.findFirst.mockResolvedValue({ name: 'LANDING VASOS', salesFamilyCodes: [30, 45] });
      const create = service.createFamily({ name: 'NUEVA', country: 'ES', salesFamilyCodes: [3, 45] });
      await expect(create).rejects.toBeInstanceOf(ConflictException);
      await expect(create).rejects.toThrow('El código de ventas 45 ya está en LANDING VASOS');
      expect(prisma.investmentFamily.create).not.toHaveBeenCalled();
    });

    it('al cambiar de pais comprueba los codigos que ya tenia', async () => {
      prisma.investmentFamily.findUnique.mockResolvedValue(current);
      prisma.investmentFamily.findFirst.mockResolvedValue({ name: 'LANDING FR', salesFamilyCodes: [3] });
      await expect(service.updateFamily('f1', { country: 'FR' })).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.investmentFamily.findFirst.mock.calls[0][0].where.country).toBe('FR');
      expect(prisma.investmentFamily.update).not.toHaveBeenCalled();
    });

    it('cambiar solo el nombre no toca ni comprueba los codigos', async () => {
      prisma.investmentFamily.findUnique.mockResolvedValue(current);
      await service.updateFamily('f1', { name: 'OTRO' });
      expect(prisma.investmentFamily.findFirst).not.toHaveBeenCalled();
      expect(prisma.investmentFamily.update.mock.calls[0][0].data.salesFamilyCodes).toBeUndefined();
    });
  });
});
