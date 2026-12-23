import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { isAxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';
import { CronRunStats, errorMessage, runCronWithSummary } from 'src/common/utils/logging';
import { PrismaService } from '../../prisma/prisma.service';
import { madridDateKey } from './acquisition-week.util';

const SALES_URL = 'https://dante.octaviogarciaorts.es/v1/ventas-nuevas';
// El servicio no admite meses anteriores.
const FIRST_MONTH = '2026-01';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const JOB_NAME = 'new-customer-sales-sync';

type SalesRow = {
  mes: string;
  familiaCodigo: number;
  familia: string;
  paisCodigo: number;
  pais: string;
  importe: number;
};

/**
 * 23/dic/2026: copia en NewCustomerSale las ventas a clientes nuevos que
 * publica Envases BC Cajas (importe sin IVA por mes, familia y pais), para
 * mostrarlas en Campañas / ROI sin llamar al servicio en cada visita (admite
 * 10 peticiones por minuto).
 *
 * Las cifras de meses pasados pueden cambiar si se modifica un pedido, asi que
 * cada corrida pide desde enero del año anterior y sustituye lo guardado. Si
 * la llamada falla o la respuesta no es valida, se conserva la copia anterior.
 */
@Injectable()
export class NewCustomerSalesSyncService implements OnApplicationBootstrap {
  private readonly logger = new Logger(NewCustomerSalesSyncService.name);
  static readonly MAX_AGE_MS = 3 * 60 * 60 * 1000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly httpService: HttpService,
  ) {}

  @Cron('40 */3 * * *', { timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    await runCronWithSummary(this.logger, JOB_NAME, (stats) => this.execute(stats));
  }

  /**
   * Al arrancar, sin bloquear el arranque: trae los datos si no hay o si la
   * copia es antigua (primer despliegue, o corrida perdida por un reinicio).
   */
  onApplicationBootstrap(): void {
    void this.refreshIfStale();
  }

  async refreshIfStale(): Promise<void> {
    try {
      const last = await this.prisma.newCustomerSale.aggregate({ _max: { syncedAt: true } });
      const syncedAt = last._max.syncedAt;
      if (syncedAt && Date.now() - syncedAt.getTime() < NewCustomerSalesSyncService.MAX_AGE_MS) return;
      await this.run();
    } catch (e) {
      this.logger.error(`No se pudo comprobar la copia de ventas: ${errorMessage(e)}`);
    }
  }

  private async execute(stats: CronRunStats): Promise<void> {
    const apiKey = process.env.NEW_CUSTOMER_SALES_API_KEY?.trim();
    if (!apiKey) {
      stats.disabled = 1;
      return;
    }

    const currentMonth = madridDateKey(new Date()).slice(0, 7);
    const previousJanuary = `${Number(currentMonth.slice(0, 4)) - 1}-01`;
    const from = previousJanuary > FIRST_MONTH ? previousJanuary : FIRST_MONTH;

    let rows: SalesRow[];
    try {
      const response = await firstValueFrom(
        this.httpService.get<unknown>(SALES_URL, {
          params: { desde: from, hasta: currentMonth },
          headers: { 'X-Api-Key': apiKey },
          timeout: 30_000,
        }),
      );
      rows = parseSales(response.data, from, currentMonth);
    } catch (e) {
      // Solo el mensaje: el error de axios lleva la clave en la configuracion.
      this.logger.error(`No se pudieron traer las ventas a clientes nuevos: ${serviceError(e)}`);
      stats.failed = 1;
      return;
    }

    const syncedAt = new Date();
    await this.prisma.$transaction([
      this.prisma.newCustomerSale.deleteMany({ where: { month: { gte: monthDate(from) } } }),
      this.prisma.newCustomerSale.createMany({
        data: rows.map((r) => ({
          month: monthDate(r.mes),
          familyCode: r.familiaCodigo,
          familyName: r.familia,
          countryCode: r.paisCodigo,
          countryName: r.pais,
          amount: r.importe.toFixed(4),
          syncedAt,
        })),
      }),
    ]);
    stats.synced = rows.length;
  }
}

function monthDate(month: string): Date {
  return new Date(`${month}-01T00:00:00Z`);
}

function serviceError(e: unknown): string {
  if (isAxiosError(e) && e.response) {
    const detail = (e.response.data as { error?: unknown } | undefined)?.error;
    return `HTTP ${e.response.status}${typeof detail === 'string' ? ` ${detail}` : ''}`;
  }
  return errorMessage(e);
}

/**
 * Valida la respuesta completa: una fila rara invalida toda la corrida, para
 * no sustituir una copia buena por otra incompleta. Tampoco se acepta vacia
 * (el rango siempre incluye meses con ventas).
 */
function parseSales(data: unknown, from: string, to: string): SalesRow[] {
  const body = data as { ok?: unknown; moneda?: unknown; ivaIncluido?: unknown; ventas?: unknown } | null;
  if (body?.ok !== true || !Array.isArray(body.ventas)) throw new Error('respuesta no válida');
  if (body.moneda !== 'EUR' || body.ivaIncluido !== false) {
    throw new Error('la moneda o el IVA no son los esperados');
  }
  if (body.ventas.length === 0) throw new Error('respuesta sin ventas');
  const seen = new Set<string>();
  for (const r of body.ventas as Partial<SalesRow>[]) {
    const valid =
      typeof r?.mes === 'string' &&
      MONTH_RE.test(r.mes) &&
      r.mes >= from &&
      r.mes <= to &&
      Number.isInteger(r.familiaCodigo) &&
      Number.isInteger(r.paisCodigo) &&
      typeof r.familia === 'string' &&
      typeof r.pais === 'string' &&
      typeof r.importe === 'number' &&
      Number.isFinite(r.importe);
    if (!valid) throw new Error('fila de ventas no válida');
    const key = `${r.mes}|${r.familiaCodigo}|${r.paisCodigo}`;
    if (seen.has(key)) throw new Error(`fila de ventas repetida (${key})`);
    seen.add(key);
  }
  return body.ventas as SalesRow[];
}
