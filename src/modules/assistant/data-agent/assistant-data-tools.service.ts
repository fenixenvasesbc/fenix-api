import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { LeadCampaignType, Prisma, Role } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { DashboardService } from 'src/modules/dashboard/dashboard.service';
import { AcquisitionReportService } from 'src/modules/acquisition/acquisition-report.service';
import { DATA_TOOL_NAMES } from './data-tools.definitions';
import {
  SqlGuardError,
  serializeToolResult,
  toJsonSafe,
  validateReadOnlySql,
  wrapWithLimit,
} from './sql-guard';

export type DataToolUser = {
  userId: string;
  role: Role;
  accountId?: string | null;
};

/** Roles que pueden usar el asistente de datos (ADR-011). */
export const DATA_AGENT_ROLES: Role[] = [Role.ADMIN, Role.SUPPORT];

export function canUseDataAgent(user: { role: Role }) {
  return DATA_AGENT_ROLES.includes(user.role);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SQL_TIMEOUT_MS = Number(process.env.ASSISTANT_DATA_SQL_TIMEOUT_MS ?? '5000');
const SQL_MAX_ROWS = Number(process.env.ASSISTANT_DATA_SQL_MAX_ROWS ?? '200');
const TOOL_RESULT_MAX_CHARS = Number(process.env.ASSISTANT_DATA_TOOL_RESULT_MAX_CHARS ?? '20000');
const MADRID_DATE = (column: Prisma.Sql) =>
  Prisma.sql`((${column} AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid')::date`;

/**
 * Ejecuta las herramientas de datos del asistente (ADR-011). Todas son de
 * solo lectura y vuelven a comprobar el rol aunque el orquestador ya solo
 * las ofrezca a ADMIN/SUPPORT. Devuelven texto JSON acotado para el modelo;
 * los errores de uso (fechas mal, SQL rechazada) vuelven como
 * { error } para que el modelo corrija y reintente, en vez de romper la
 * respuesta entera.
 */
@Injectable()
export class AssistantDataToolsService {
  private readonly logger = new Logger(AssistantDataToolsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dashboard: DashboardService,
    private readonly acquisitionReport: AcquisitionReportService,
  ) {}

  async execute(
    name: string,
    args: Record<string, any>,
    user: DataToolUser,
  ): Promise<{ content: string; ok: boolean; meta?: Record<string, unknown> }> {
    if (!canUseDataAgent(user)) {
      throw new ForbiddenException('Las herramientas de datos solo están disponibles para ADMIN y SUPPORT');
    }

    try {
      let result: unknown;
      let meta: Record<string, unknown> | undefined;
      switch (name) {
        case DATA_TOOL_NAMES.designApproval:
          result = await this.designApprovalBySales(args);
          break;
        case DATA_TOOL_NAMES.campaignResponses:
          result = await this.campaignResponses(args);
          break;
        case DATA_TOOL_NAMES.acquisitionRoi:
          result = await this.acquisitionRoi(args);
          break;
        case DATA_TOOL_NAMES.sql: {
          const sqlResult = await this.runSql(args);
          result = sqlResult.payload;
          meta = { rowCount: sqlResult.rowCount, truncated: sqlResult.truncated };
          break;
        }
        default:
          return { content: JSON.stringify({ error: `Herramienta desconocida: ${name}` }), ok: false };
      }
      return { content: serializeToolResult(result, TOOL_RESULT_MAX_CHARS), ok: true, meta };
    } catch (error: any) {
      if (error instanceof ForbiddenException) throw error;
      const message = error instanceof SqlGuardError ? error.message : this.describeError(error);
      this.logger.warn(`Data tool ${name} failed: ${message}`);
      return { content: JSON.stringify({ error: message }), ok: false };
    }
  }

  // -------------------------------------------------------------------
  // Bocetos: tasa de aprobacion por comercial
  // -------------------------------------------------------------------

  private async designApprovalBySales(args: Record<string, any>) {
    const { desde, hasta } = this.requireRange(args);
    const type = typeof args.tipo_solicitud === 'string' ? args.tipo_solicitud : null;

    const conditions: Prisma.Sql[] = [
      Prisma.sql`dr."deletedAt" IS NULL`,
      Prisma.sql`${MADRID_DATE(Prisma.sql`dr."createdAt"`)} BETWEEN ${desde}::date AND ${hasta}::date`,
    ];
    if (type) {
      conditions.push(
        type === 'BOCETO'
          ? Prisma.sql`COALESCE(dr."requestType", 'BOCETO') = 'BOCETO'`
          : Prisma.sql`dr."requestType" = ${type}`,
      );
    }

    const rows = await this.prisma.$queryRaw<
      Array<{
        comercial: string;
        solicitadas: number;
        aprobadas: number;
        pendientes: number;
        archivadasSinAprobar: number;
        diasMediosHastaAprobacion: number | null;
      }>
    >(Prisma.sql`
      SELECT a."name" AS "comercial",
             COUNT(*)::int AS "solicitadas",
             COUNT(dr."approvedAt")::int AS "aprobadas",
             COUNT(*) FILTER (WHERE dr."approvedAt" IS NULL AND dr."archivedAt" IS NULL)::int AS "pendientes",
             COUNT(*) FILTER (WHERE dr."approvedAt" IS NULL AND dr."archivedAt" IS NOT NULL)::int AS "archivadasSinAprobar",
             ROUND((AVG(EXTRACT(EPOCH FROM (dr."approvedAt" - dr."createdAt")) / 86400)
                   FILTER (WHERE dr."approvedAt" IS NOT NULL))::numeric, 1)::float AS "diasMediosHastaAprobacion"
      FROM "DesignRequest" dr
      JOIN "Account" a ON a."id" = dr."accountId"
      WHERE ${Prisma.join(conditions, ' AND ')}
      GROUP BY a."id", a."name"
      ORDER BY a."name" ASC
    `);

    const comerciales = rows
      .map((row) => ({
        ...row,
        tasaAprobacionPct: row.solicitadas
          ? Number(((row.aprobadas / row.solicitadas) * 100).toFixed(1))
          : null,
      }))
      .sort((a, b) => (b.tasaAprobacionPct ?? -1) - (a.tasaAprobacionPct ?? -1));

    const totalSolicitadas = rows.reduce((sum, row) => sum + row.solicitadas, 0);
    const totalAprobadas = rows.reduce((sum, row) => sum + row.aprobadas, 0);

    return {
      definicion:
        'Solicitudes de boceto creadas en el rango (día de Madrid), sin las eliminadas. Tasa = aprobadas / solicitadas.',
      desde,
      hasta,
      tipoSolicitud: type ?? 'todos',
      comerciales,
      total: {
        solicitadas: totalSolicitadas,
        aprobadas: totalAprobadas,
        tasaAprobacionPct: totalSolicitadas
          ? Number(((totalAprobadas / totalSolicitadas) * 100).toFixed(1))
          : null,
      },
    };
  }

  // -------------------------------------------------------------------
  // Campañas automaticas (ADR-006): reutiliza el calculo del dashboard
  // -------------------------------------------------------------------

  private async campaignResponses(args: Record<string, any>) {
    const { desde, hasta } = this.requireRange(args);
    const tipo =
      typeof args.tipo === 'string' && args.tipo in LeadCampaignType
        ? (args.tipo as LeadCampaignType)
        : undefined;

    const result = await this.dashboard.getCampaignResponseMetrics(
      { from: desde, to: hasta, type: tipo } as any,
      { role: Role.ADMIN, accountId: null },
    );

    const data = [...(result.data ?? [])].sort((a, b) => b.responseRate - a.responseRate);
    return {
      definicion:
        'Envíos automáticos con estado SENT en el rango; respondida = el lead escribió después del envío. responseRate en %.',
      desde,
      hasta,
      tipo: tipo ?? 'todos',
      campanas: data,
    };
  }

  // -------------------------------------------------------------------
  // ROI de captacion (ADR-007/009): reutiliza AcquisitionReportService
  // -------------------------------------------------------------------

  private async acquisitionRoi(args: Record<string, any>) {
    const granularity = ['day', 'week', 'month'].includes(args.granularidad)
      ? (args.granularidad as 'day' | 'week' | 'month')
      : 'month';
    const groupBy = args.agrupar_por === 'country' ? 'country' : 'family';
    const from = this.optionalDate(args.desde, 'desde');
    const to = this.optionalDate(args.hasta, 'hasta');

    const report = await this.acquisitionReport.getReport({ granularity, from, to, groupBy });

    const periodKeys = report.periods.map((period) => period.key);
    // Detalle por periodo solo si cabe razonablemente; los totales siempre.
    const includePeriods = report.rows.length * periodKeys.length <= 150;

    return {
      definicion:
        'leads = mensajes de captación atribuidos; bocetos/aprobados = solicitudes de boceto de esos leads; presupuestos = leads con la etiqueta de presupuesto enviado. Importes en euros.',
      granularidad: report.granularity,
      desde: report.from,
      hasta: report.to,
      agrupadoPor: report.groupBy,
      periodos: report.periods,
      filas: report.rows.map((row) => ({
        nombre: row.name,
        pais: row.country,
        activa: row.active,
        totales: withRoiMetrics(row.totals),
        ...(includePeriods ? { porPeriodo: row.periods.map(withRoiMetrics) } : {}),
      })),
      totalGeneral: withRoiMetrics(report.totals.totals),
      ...(includePeriods ? {} : { aviso: 'Detalle por periodo omitido por tamaño; pide un rango menor si lo necesitas.' }),
    };
  }

  // -------------------------------------------------------------------
  // SQL libre de solo lectura
  // -------------------------------------------------------------------

  private async runSql(args: Record<string, any>) {
    const sql = validateReadOnlySql(args.sql);
    const wrapped = wrapWithLimit(sql, SQL_MAX_ROWS);

    const rows = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.max(500, SQL_TIMEOUT_MS)}`);
        return tx.$queryRawUnsafe<Record<string, unknown>[]>(wrapped);
      },
      { timeout: SQL_TIMEOUT_MS + 3000, maxWait: 5000 },
    );

    const truncated = rows.length > SQL_MAX_ROWS;
    const limited = truncated ? rows.slice(0, SQL_MAX_ROWS) : rows;
    return {
      rowCount: limited.length,
      truncated,
      payload: {
        filas: toJsonSafe(limited),
        numeroFilas: limited.length,
        ...(truncated ? { aviso: `Hay más de ${SQL_MAX_ROWS} filas; agrega o filtra la consulta.` } : {}),
      },
    };
  }

  // -------------------------------------------------------------------

  private requireRange(args: Record<string, any>) {
    const desde = this.optionalDate(args.desde, 'desde');
    const hasta = this.optionalDate(args.hasta, 'hasta');
    if (!desde || !hasta) throw new SqlGuardError('desde y hasta son obligatorios (YYYY-MM-DD).');
    if (desde > hasta) throw new SqlGuardError('desde debe ser anterior o igual a hasta.');
    return { desde, hasta };
  }

  private optionalDate(value: unknown, field: string) {
    if (value === null || value === undefined || value === '') return undefined;
    if (typeof value !== 'string' || !DATE_RE.test(value)) {
      throw new SqlGuardError(`${field} debe tener formato YYYY-MM-DD.`);
    }
    return value;
  }

  private describeError(error: any) {
    // Errores de Postgres (columna inexistente, timeout...) vuelven al modelo
    // para que corrija la consulta; el resto, genérico.
    const meta = error?.meta as Record<string, any> | undefined;
    const pgMessage =
      meta?.message ?? meta?.driverAdapterError?.cause?.originalMessage ?? meta?.driverAdapterError?.cause?.message;
    const message = String(pgMessage ?? error?.response?.message ?? error?.message ?? 'Error desconocido');
    return message.length > 500 ? `${message.slice(0, 500)}…` : message;
  }
}

function withRoiMetrics(acc: {
  key: string;
  leads: number;
  bocetos: number;
  approved: number;
  quotes: number;
  spendCents: number | null;
  targetCentsPerLead: number | null;
  overspendCents?: number | null;
  deviationRatio?: number | null;
  failed?: number | null;
}) {
  const eur = (cents: number | null) => (cents === null ? null : Math.round(cents) / 100);
  const per = (count: number) =>
    acc.spendCents === null || count === 0 ? null : Math.round(acc.spendCents / count) / 100;
  return {
    periodo: acc.key,
    inversionEur: eur(acc.spendCents),
    leads: acc.leads,
    // envios rechazados por YCloud (21/dic/2026); null = aun sin datos
    leadsFallidos: acc.failed ?? null,
    bocetos: acc.bocetos,
    bocetosAprobados: acc.approved,
    presupuestos: acc.quotes,
    costePorLeadEur: per(acc.leads),
    costePorBocetoEur: per(acc.bocetos),
    costePorBocetoAprobadoEur: per(acc.approved),
    objetivoCostePorLeadEur: eur(acc.targetCentsPerLead),
    // inversion menos mensajes x objetivo (21/dic/2026)
    sobrecosteEur: eur(acc.overspendCents ?? null),
    desvioObjetivoPct: acc.deviationRatio == null ? null : Number((acc.deviationRatio * 100).toFixed(1)),
    tasaBocetoPorLeadPct: acc.leads ? Number(((acc.bocetos / acc.leads) * 100).toFixed(1)) : null,
    tasaAprobacionBocetoPct: acc.bocetos ? Number(((acc.approved / acc.bocetos) * 100).toFixed(1)) : null,
  };
}
