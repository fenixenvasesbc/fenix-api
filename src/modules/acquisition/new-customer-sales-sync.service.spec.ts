import { Logger } from '@nestjs/common';
import { AxiosError } from 'axios';
import { of, throwError } from 'rxjs';
import { NewCustomerSalesSyncService } from './new-customer-sales-sync.service';

describe('NewCustomerSalesSyncService', () => {
  const prisma = {
    newCustomerSale: { aggregate: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
    $transaction: jest.fn(),
  };
  const http = { get: jest.fn() };
  const row = (over: Record<string, unknown> = {}) => ({
    mes: '2026-11',
    familiaCodigo: 3,
    familia: 'CAJAS DE ENVIO',
    paisCodigo: 1,
    pais: 'ESPAÑA',
    importe: 28407.75,
    ...over,
  });
  const body = (ventas: unknown, over: Record<string, unknown> = {}) => ({
    data: { ok: true, moneda: 'EUR', ivaIncluido: false, ventas, ...over },
  });
  let service: NewCustomerSalesSyncService;
  let errorLog: jest.SpyInstance;
  const previousKey = process.env.NEW_CUSTOMER_SALES_API_KEY;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-12-23T10:00:00Z'));
    process.env.NEW_CUSTOMER_SALES_API_KEY = 'clave-de-prueba';
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    prisma.newCustomerSale.deleteMany.mockReturnValue('borrar');
    prisma.newCustomerSale.createMany.mockReturnValue('crear');
    service = new NewCustomerSalesSyncService(prisma as any, http as any);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (previousKey === undefined) delete process.env.NEW_CUSTOMER_SALES_API_KEY;
    else process.env.NEW_CUSTOMER_SALES_API_KEY = previousKey;
  });

  it('pide el rango completo con la clave en la cabecera y sustituye la copia en una transaccion', async () => {
    http.get.mockReturnValue(of(body([row(), row({ paisCodigo: 2, pais: 'FRANCIA', importe: -5.5 })])));
    await service.run();

    expect(http.get).toHaveBeenCalledTimes(1);
    expect(http.get).toHaveBeenCalledWith('https://dante.octaviogarciaorts.es/v1/ventas-nuevas', {
      params: { desde: '2026-01', hasta: '2026-12' },
      headers: { 'X-Api-Key': 'clave-de-prueba' },
      timeout: 30_000,
    });
    expect(prisma.newCustomerSale.deleteMany).toHaveBeenCalledWith({
      where: { month: { gte: new Date('2026-01-01T00:00:00Z') } },
    });
    expect(prisma.newCustomerSale.createMany).toHaveBeenCalledWith({
      data: [
        {
          month: new Date('2026-11-01T00:00:00Z'),
          familyCode: 3,
          familyName: 'CAJAS DE ENVIO',
          countryCode: 1,
          countryName: 'ESPAÑA',
          amount: '28407.7500',
          syncedAt: new Date('2026-12-23T10:00:00Z'),
        },
        expect.objectContaining({ countryCode: 2, amount: '-5.5000' }),
      ],
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(['borrar', 'crear']);
  });

  it('usa el mes de Madrid y, desde 2028, pide desde enero del año anterior', async () => {
    jest.setSystemTime(new Date('2028-01-31T23:30:00Z')); // ya es 1 de febrero en Madrid
    http.get.mockReturnValue(of(body([row({ mes: '2028-01' })])));
    await service.run();
    expect(http.get.mock.calls[0][1].params).toEqual({ desde: '2027-01', hasta: '2028-02' });
  });

  it('sin clave no llama al servicio ni toca la copia', async () => {
    process.env.NEW_CUSTOMER_SALES_API_KEY = ' ';
    await service.run();
    expect(http.get).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('si el servicio falla conserva la copia y no escribe la clave en el log', async () => {
    const error = new AxiosError('Request failed', 'ERR', { headers: { 'X-Api-Key': 'clave-de-prueba' } } as any, null, {
      status: 429,
      data: { ok: false, error: 'Demasiadas peticiones' },
    } as any);
    http.get.mockReturnValue(throwError(() => error));
    await service.run();

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('HTTP 429 Demasiadas peticiones'));
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('clave-de-prueba');
  });

  it.each([
    ['ok distinto de true', body([row()], { ok: false })],
    ['sin lista de ventas', body(undefined)],
    ['lista vacia', body([])],
    ['otra moneda', body([row()], { moneda: 'USD' })],
    ['IVA incluido', body([row()], { ivaIncluido: true })],
    ['importe como texto', body([row(), row({ paisCodigo: 2, importe: '10' })])],
    ['mes mal escrito', body([row({ mes: '2026-13' })])],
    ['mes fuera del rango pedido', body([row({ mes: '2027-01' })])],
    ['fila repetida', body([row(), row()])],
  ])('respuesta no valida (%s): conserva la copia', async (_name, response) => {
    http.get.mockReturnValue(of(response));
    await service.run();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  describe('al arrancar', () => {
    const lastSync = (value: string | null) =>
      prisma.newCustomerSale.aggregate.mockResolvedValue({ _max: { syncedAt: value && new Date(value) } });

    it.each([
      ['sin datos', null, 1],
      ['copia de mas de 3 horas', '2026-12-23T06:59:00Z', 1],
      ['copia reciente', '2026-12-23T07:01:00Z', 0],
    ])('%s', async (_name, value, calls) => {
      lastSync(value);
      http.get.mockReturnValue(of(body([row()])));
      await service.refreshIfStale();
      expect(http.get).toHaveBeenCalledTimes(calls);
    });

    it('un fallo de la base de datos no impide arrancar', async () => {
      prisma.newCustomerSale.aggregate.mockRejectedValue(new Error('sin conexión'));
      await expect(service.refreshIfStale()).resolves.toBeUndefined();
      expect(http.get).not.toHaveBeenCalled();
    });
  });
});
