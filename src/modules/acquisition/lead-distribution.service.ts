import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { runCronWithSummary } from '../../common/utils/logging';
import {
  ACQUISITION_TIME_ZONE,
  coarseUtcRange,
  daysBetween,
  isDateKey,
  isSendDay,
  madridDateKey,
} from './acquisition-week.util';
import { AcquisitionAlertMailService } from './acquisition-alert-mail.service';
import { IngestDistributionDto } from './dto/acquisition.dto';

const MAX_RANGE_DAYS = 400;

// Orden de las columnas del reparto; un segmento nuevo aparece al final.
const SEGMENT_ORDER = ['LANDING', 'LANDING FRANCIA', 'LANDING ITALIA', 'LANDING SUIZA'];

/** Pais de un segmento del reparto (LANDING = España, tartas incluidas). */
export function segmentCountry(segment: string): string {
  const s = segment.toUpperCase();
  if (s.includes('FRANC')) return 'FR';
  if (s.includes('ITAL')) return 'IT';
  if (s.includes('SUIZ')) return 'CH';
  if (s.includes('ALEMAN')) return 'DE';
  return 'ES';
}

export function normalizeSegment(segment: string): string {
  return segment.trim().replace(/\s+/g, ' ').toUpperCase();
}

function sortSegments(segments: Iterable<string>): string[] {
  const rank = (s: string) => {
    const i = SEGMENT_ORDER.indexOf(s);
    return i === -1 ? SEGMENT_ORDER.length : i;
  };
  return Array.from(new Set(segments)).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export type ControlStatus = 'OK' | 'MISMATCH' | 'MISSING_DISTRIBUTION';

export type ControlDay = {
  date: string;
  status: ControlStatus;
  distributed: number | null;
  unassigned: number | null;
  contacted: number;
  failed: number;
  /** repartidos - contactados - fallidos (null sin reparto) */
  difference: number | null;
  runs: number;
  byCountry: { country: string; distributed: number; contacted: number; failed: number }[];
};

/**
 * 21/dic/2026: reparto diario de leads de n8n.
 * - ingest(): totales del dia por comercial y segmento. Si el reparto se
 *   ejecuta otra vez ese dia, SUSTITUYE a lo anterior (runs + 1).
 * - getDistribution(): tabla comercial x segmento del periodo.
 * - getControl() / cron: comprueba repartidos = contactados + fallidos y
 *   avisa a soporte por correo si no cuadra.
 */
@Injectable()
export class LeadDistributionService {
  private readonly logger = new Logger(LeadDistributionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly alertMail: AcquisitionAlertMailService,
  ) {}

  async ingest(dto: IngestDistributionDto, now: Date = new Date()) {
    if (!isDateKey(dto.date)) throw new BadRequestException('date no es una fecha válida');

    // Mismo comercial y segmento repetidos en el envio: se suman.
    const merged = new Map<string, { salesRep: string; segment: string; count: number }>();
    for (const item of dto.items) {
      const salesRep = item.salesRep.trim();
      const segment = normalizeSegment(item.segment);
      if (!salesRep || !segment) continue;
      const key = `${salesRep}|${segment}`;
      const prev = merged.get(key);
      merged.set(key, { salesRep, segment, count: (prev?.count ?? 0) + item.count });
    }
    const items = Array.from(merged.values());
    const date = new Date(`${dto.date}T00:00:00Z`);

    const day = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.leadDistributionDay.upsert({
        where: { date },
        create: {
          date,
          executionId: dto.executionId ?? null,
          schemaVersion: dto.schemaVersion,
          unassigned: dto.unassigned ?? 0,
          receivedAt: now,
        },
        update: {
          executionId: dto.executionId ?? null,
          schemaVersion: dto.schemaVersion,
          unassigned: dto.unassigned ?? 0,
          receivedAt: now,
          runs: { increment: 1 },
        },
        select: { id: true, runs: true },
      });
      await tx.leadDistributionItem.deleteMany({ where: { dayId: saved.id } });
      if (items.length) {
        await tx.leadDistributionItem.createMany({
          data: items.map((i) => ({ dayId: saved.id, ...i })),
        });
      }
      return saved;
    });

    return {
      date: dto.date,
      runs: day.runs,
      replaced: day.runs > 1,
      total: items.reduce((sum, i) => sum + i.count, 0),
    };
  }

  async getDistribution(from: string, to: string, now: Date = new Date()) {
    this.assertRange(from, to);
    const days = await this.prisma.leadDistributionDay.findMany({
      where: { date: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) } },
      orderBy: { date: 'asc' },
      include: { items: true },
    });

    const bySalesRep = new Map<string, Map<string, number>>();
    const totals = new Map<string, number>();
    let unassigned = 0;
    for (const day of days) {
      unassigned += day.unassigned;
      for (const item of day.items) {
        const row = bySalesRep.get(item.salesRep) ?? new Map<string, number>();
        row.set(item.segment, (row.get(item.segment) ?? 0) + item.count);
        bySalesRep.set(item.salesRep, row);
        totals.set(item.segment, (totals.get(item.segment) ?? 0) + item.count);
      }
    }
    const segments = sortSegments(totals.keys());
    const sum = (m: Map<string, number>) => Array.from(m.values()).reduce((a, b) => a + b, 0);

    const trackingStart = await this.trackingStart();
    const missingDays = trackingStart
      ? await this.missingDays(from < trackingStart ? trackingStart : from, to, days.map((d) => toKey(d.date)), now)
      : [];

    return {
      from,
      to,
      trackingStart,
      segments,
      rows: Array.from(bySalesRep.entries())
        .map(([salesRep, counts]) => ({ salesRep, counts: Object.fromEntries(counts), total: sum(counts) }))
        .sort((a, b) => b.total - a.total || a.salesRep.localeCompare(b.salesRep)),
      totals: { counts: Object.fromEntries(totals), total: sum(totals) },
      unassigned,
      days: days.map((d) => ({
        date: toKey(d.date),
        runs: d.runs,
        receivedAt: d.receivedAt.toISOString(),
        executionId: d.executionId,
      })),
      missingDays,
    };
  }

  /** Control por dia (dias de envio desde el primer reparto recibido). */
  async getControl(from: string, to: string, now: Date = new Date()): Promise<{ trackingStart: string | null; days: ControlDay[] }> {
    this.assertRange(from, to);
    const trackingStart = await this.trackingStart();
    if (!trackingStart) return { trackingStart: null, days: [] };
    const today = madridDateKey(now);
    const start = from < trackingStart ? trackingStart : from;
    const end = to > today ? today : to;
    if (start > end) return { trackingStart, days: [] };

    const range = coarseUtcRange(start, end);
    const [distribution, contacted, failed] = await Promise.all([
      this.prisma.leadDistributionDay.findMany({
        where: { date: { gte: new Date(`${start}T00:00:00Z`), lte: new Date(`${end}T00:00:00Z`) } },
        include: { items: true },
      }),
      this.prisma.$queryRaw<{ day: Date; country: string | null; n: number }[]>(Prisma.sql`
        SELECT x."day", x."country", COUNT(*)::int AS "n"
        FROM (
          SELECT DISTINCT t."leadId",
                 ${localDate(Prisma.sql`t."occurredAt"`)} AS "day",
                 f."country"::text AS "country"
          FROM "LeadAcquisitionTouch" t
          JOIN "AcquisitionTemplate" tp ON tp."id" = t."templateId"
          LEFT JOIN "InvestmentFamily" f ON f."id" = tp."familyId"
          WHERE t."occurredAt" >= ${range.start} AND t."occurredAt" < ${range.end}
        ) x
        GROUP BY x."day", x."country"
      `),
      this.prisma.$queryRaw<{ day: Date; country: string | null; n: number }[]>(Prisma.sql`
        SELECT sf."date" AS "day", f."country"::text AS "country", COUNT(*)::int AS "n"
        FROM "OutboundSendFailure" sf
        LEFT JOIN "AcquisitionTemplate" tp ON tp."templateName" = sf."templateName"
        LEFT JOIN "InvestmentFamily" f ON f."id" = tp."familyId"
        WHERE sf."resolvedAt" IS NULL AND sf."date" >= ${start}::date AND sf."date" <= ${end}::date
        GROUP BY sf."date", f."country"
      `),
    ]);

    const distByDay = new Map(distribution.map((d) => [toKey(d.date), d]));
    const bucket = (rows: { day: Date; country: string | null; n: number }[]) => {
      const out = new Map<string, Map<string, number>>();
      for (const r of rows) {
        const day = toKey(r.day);
        const m = out.get(day) ?? new Map<string, number>();
        const c = r.country ?? 'SIN_FAMILIA';
        m.set(c, (m.get(c) ?? 0) + Number(r.n));
        out.set(day, m);
      }
      return out;
    };
    const contactedByDay = bucket(contacted);
    const failedByDay = bucket(failed);

    const days: ControlDay[] = [];
    for (const day of daysBetween(start, end)) {
      const dist = distByDay.get(day);
      const contactedMap = contactedByDay.get(day) ?? new Map<string, number>();
      const failedMap = failedByDay.get(day) ?? new Map<string, number>();
      const contactedTotal = sumMap(contactedMap);
      const failedTotal = sumMap(failedMap);
      if (!dist && !isSendDay(day)) continue;
      if (!dist && contactedTotal === 0 && failedTotal === 0) continue; // dia sin actividad

      const distMap = new Map<string, number>();
      for (const item of dist?.items ?? []) {
        const c = segmentCountry(item.segment);
        distMap.set(c, (distMap.get(c) ?? 0) + item.count);
      }
      const distributed = dist ? sumMap(distMap) : null;
      const difference = distributed === null ? null : distributed - contactedTotal - failedTotal;
      const countries = Array.from(new Set([...distMap.keys(), ...contactedMap.keys(), ...failedMap.keys()])).sort();
      days.push({
        date: day,
        status: !dist ? 'MISSING_DISTRIBUTION' : difference === 0 ? 'OK' : 'MISMATCH',
        distributed,
        unassigned: dist ? dist.unassigned : null,
        contacted: contactedTotal,
        failed: failedTotal,
        difference,
        runs: dist?.runs ?? 0,
        byCountry: countries.map((country) => ({
          country,
          distributed: distMap.get(country) ?? 0,
          contacted: contactedMap.get(country) ?? 0,
          failed: failedMap.get(country) ?? 0,
        })),
      });
    }
    return { trackingStart, days };
  }

  /**
   * Control diario a las 12:45 (L-V), cuando ya terminaron todos los ramales
   * de "Envio Plantillas 2026" (el ultimo empieza a las 11:30). Si el dia no
   * cuadra o no llego el reparto, avisa a soporte por correo.
   */
  @Cron('45 12 * * 1-5', { timeZone: 'Europe/Madrid' })
  async runDailyControl(now: Date = new Date()) {
    await runCronWithSummary(this.logger, 'lead-distribution-control', async (stats) => {
      const today = madridDateKey(now);
      const { days } = await this.getControl(today, today, now);
      const day = days.find((d) => d.date === today);
      stats.distributed = day?.distributed ?? 0;
      stats.contacted = day?.contacted ?? 0;
      stats.failedSends = day?.failed ?? 0;
      stats.difference = day?.difference ?? 0;
      stats.alerted = 0;
      if (!day || day.status === 'OK') return;
      this.logger.warn(
        `Control del reparto ${today}: ${day.status} (repartidos=${day.distributed ?? '—'}, contactados=${day.contacted}, fallidos=${day.failed})`,
      );
      if (await this.alertMail.sendDistributionControlAlert(day)) stats.alerted = 1;
    });
  }

  /** Primer dia con reparto recibido: antes no hay nada que controlar. */
  private async trackingStart(): Promise<string | null> {
    const first = await this.prisma.leadDistributionDay.findFirst({
      orderBy: { date: 'asc' },
      select: { date: true },
    });
    return first ? toKey(first.date) : null;
  }

  /** Dias de envio con contactos de n8n pero sin reparto recibido. */
  private async missingDays(from: string, to: string, received: string[], now: Date): Promise<string[]> {
    const today = madridDateKey(now);
    const end = to > today ? today : to;
    if (from > end) return [];
    const range = coarseUtcRange(from, end);
    const rows = await this.prisma.$queryRaw<{ day: Date }[]>(Prisma.sql`
      SELECT DISTINCT ${localDate(Prisma.sql`t."occurredAt"`)} AS "day"
      FROM "LeadAcquisitionTouch" t
      WHERE t."occurredAt" >= ${range.start} AND t."occurredAt" < ${range.end}
    `);
    const have = new Set(received);
    return rows
      .map((r) => toKey(r.day))
      .filter((d) => d >= from && d <= end && !have.has(d))
      .sort();
  }

  private assertRange(from: string, to: string) {
    if (!isDateKey(from) || !isDateKey(to)) throw new BadRequestException('Fechas no válidas');
    if (from > to) throw new BadRequestException('from debe ser anterior a to');
    if (daysBetween(from, to).length > MAX_RANGE_DAYS) {
      throw new BadRequestException(`El rango no puede superar ${MAX_RANGE_DAYS} días`);
    }
  }
}

function localDate(column: Prisma.Sql) {
  return Prisma.sql`((${column} AT TIME ZONE 'UTC') AT TIME ZONE ${ACQUISITION_TIME_ZONE})::date`;
}

function toKey(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function sumMap(m: Map<string, number>) {
  let total = 0;
  for (const v of m.values()) total += v;
  return total;
}
