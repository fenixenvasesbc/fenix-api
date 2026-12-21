import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ApiKeyGuard } from '../auth/guards/api-key.guard';
import { AcquisitionIngestController } from './acquisition-ingest.controller';
import { IngestDistributionDto, IngestSendFailureDto } from './dto/acquisition.dto';

// 21/dic/2026: entradas de n8n. Protegidas con la X-API-Key y contrato
// versionado (schemaVersion).
describe('AcquisitionIngestController', () => {
  it('todo el controlador exige la X-API-Key de n8n', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, AcquisitionIngestController)).toEqual([ApiKeyGuard]);
  });

  it('delega en los servicios', async () => {
    const distribution = { ingest: jest.fn().mockResolvedValue({ runs: 1 }) };
    const failures = { ingest: jest.fn().mockResolvedValue({ status: 'stored' }) };
    const controller = new AcquisitionIngestController(distribution as any, failures as any);
    await expect(controller.ingestDistribution({ date: '2026-12-21' } as any)).resolves.toEqual({ runs: 1 });
    await expect(controller.ingestSendFailure({ from: '+34600000000' } as any)).resolves.toEqual({ status: 'stored' });
  });

  describe('IngestDistributionDto', () => {
    const valid = {
      schemaVersion: 1,
      date: '2026-12-21',
      executionId: '12345',
      unassigned: 0,
      items: [{ salesRep: 'Sofía', segment: 'LANDING', count: 3 }],
    };
    const errorsOf = async (body: object) => validate(plainToInstance(IngestDistributionDto, body));

    it('acepta el envio del reparto', async () => {
      expect(await errorsOf(valid)).toHaveLength(0);
    });

    it('rechaza otra version del contrato, fechas mal formadas y cantidades negativas', async () => {
      expect((await errorsOf({ ...valid, schemaVersion: 2 }))[0].property).toBe('schemaVersion');
      expect((await errorsOf({ ...valid, date: '21/12/2026' }))[0].property).toBe('date');
      const nested = await errorsOf({ ...valid, items: [{ salesRep: 'Sofía', segment: 'LANDING', count: -1 }] });
      expect(nested[0].property).toBe('items');
    });

    it('exige las lineas (aunque sea una lista vacia)', async () => {
      expect((await errorsOf({ ...valid, items: undefined }))[0].property).toBe('items');
      expect(await errorsOf({ ...valid, items: [] })).toHaveLength(0);
    });
  });

  describe('IngestSendFailureDto', () => {
    const errorsOf = async (body: object) => validate(plainToInstance(IngestSendFailureDto, body));

    it('basta con la version y el numero del comercial', async () => {
      expect(await errorsOf({ schemaVersion: 1, from: '+34600000000' })).toHaveLength(0);
    });

    it('acepta todos los campos opcionales', async () => {
      expect(
        await errorsOf({
          schemaVersion: 1,
          from: '+34600000000',
          to: '+34611111111',
          template: 'cajas_pizza_es',
          campaign: '/landing-pizza',
          reason: 'Número sin WhatsApp',
          errorCode: '400',
          occurredAt: '2026-12-21T10:30:00.000Z',
        }),
      ).toHaveLength(0);
    });

    it('rechaza sin comercial o con una fecha que no es ISO', async () => {
      expect((await errorsOf({ schemaVersion: 1 }))[0].property).toBe('from');
      expect((await errorsOf({ schemaVersion: 1, from: '+34600000000', occurredAt: 'ayer' }))[0].property).toBe(
        'occurredAt',
      );
    });
  });
});
