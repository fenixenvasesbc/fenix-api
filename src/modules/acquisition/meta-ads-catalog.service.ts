import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

const COST_PER_LEAD_WINDOW_DAYS = 30;

/**
 * ADR-009: catalogo campaña de Meta -> familia (Configuracion > Campañas y
 * familias, solo SUPPORT), analogo a AcquisitionCatalogService con las
 * plantillas de WhatsApp. Pedido del usuario, 06/dic/2026: una campaña de
 * Meta corresponde a una unica familia (no al reves).
 *
 * Pedido del usuario, 07/dic/2026: que el listado pueda (a) ocultar las
 * campañas que ya no esten activas en Meta (metaEffectiveStatus, traido por
 * MetaAdsSyncService) y (b) ordenar las demas de mejor a peor segun el
 * "precio del mensaje" (coste por lead). El coste por lead se aproxima con
 * el gasto de ESA campaña en los ultimos COST_PER_LEAD_WINDOW_DAYS dias
 * dividido entre los leads de SU familia en la misma ventana (Fenix no
 * atribuye leads a campaña individual, solo a familia -- ver
 * AcquisitionReportService -- asi que esta es la misma aproximacion que ya
 * usa el resto del sistema).
 */
@Injectable()
export class MetaAdsCatalogService {
  constructor(private readonly prisma: PrismaService) {}

  async listMappings(query?: { onlyActiveInMeta?: boolean }) {
    const mappings = await this.prisma.metaCampaignMapping.findMany({
      orderBy: [{ active: 'desc' }, { metaCampaignName: 'asc' }],
      include: {
        family: { select: { id: true, name: true, country: true } },
      },
    });

    if (!query?.onlyActiveInMeta) {
      return mappings;
    }

    // Solo ocultamos las que SABEMOS que no estan activas (ya se les
    // sincronizo un estado y no es ACTIVE). Las que todavia no tienen
    // metaEffectiveStatus (nunca corrio el sync, o fallo) se mantienen
    // visibles para no esconder campañas nuevas por error.
    const visible = mappings.filter(
      (m) => !m.metaEffectiveStatus || m.metaEffectiveStatus === 'ACTIVE',
    );
    const withCost = await this.withCostPerLead(visible);
    return this.sortByCostPerLead(withCost);
  }

  private async withCostPerLead<T extends { id: string; familyId: string }>(
    mappings: T[],
  ): Promise<(T & { costPerLeadCents: number | null })[]> {
    if (mappings.length === 0) return [];

    const until = new Date();
    const since = new Date(until);
    since.setDate(since.getDate() - COST_PER_LEAD_WINDOW_DAYS);

    const mappingIds = mappings.map((m) => m.id);
    const familyIds = [...new Set(mappings.map((m) => m.familyId))];

    const [spendRows, leadRows] = await Promise.all([
      this.prisma.campaignDailySpend.groupBy({
        by: ['mappingId'],
        where: { mappingId: { in: mappingIds }, date: { gte: since, lte: until } },
        _sum: { spendCents: true },
      }),
      this.prisma.$queryRaw<{ familyId: string; leads: bigint }[]>(Prisma.sql`
        SELECT l."familyId" AS "familyId", COUNT(DISTINCT t."leadId") AS "leads"
        FROM "LeadAcquisitionTouch" t
        JOIN "AcquisitionTemplate" l ON l."id" = t."templateId"
        WHERE l."familyId" IN (${Prisma.join(familyIds)})
          AND t."occurredAt" >= ${since} AND t."occurredAt" <= ${until}
        GROUP BY l."familyId"
      `),
    ]);

    const spendByMapping = new Map(spendRows.map((r) => [r.mappingId, r._sum.spendCents ?? 0]));
    const leadsByFamily = new Map(leadRows.map((r) => [r.familyId, Number(r.leads)]));

    return mappings.map((m) => {
      const spendCents = spendByMapping.get(m.id) ?? 0;
      const leads = leadsByFamily.get(m.familyId) ?? 0;
      const costPerLeadCents = leads > 0 ? Math.round(spendCents / leads) : null;
      return { ...m, costPerLeadCents };
    });
  }

  private sortByCostPerLead<T extends { costPerLeadCents: number | null }>(mappings: T[]): T[] {
    // Mejor a peor = coste por lead mas bajo primero; sin datos suficientes
    // (null) va al final, no se descarta.
    return [...mappings].sort((a, b) => {
      if (a.costPerLeadCents === null && b.costPerLeadCents === null) return 0;
      if (a.costPerLeadCents === null) return 1;
      if (b.costPerLeadCents === null) return -1;
      return a.costPerLeadCents - b.costPerLeadCents;
    });
  }

  async createMapping(input: {
    metaCampaignId: string;
    metaCampaignName?: string;
    familyId: string;
  }) {
    await this.findFamilyOrThrow(input.familyId);
    try {
      return await this.prisma.metaCampaignMapping.create({
        data: {
          metaCampaignId: input.metaCampaignId,
          metaCampaignName: input.metaCampaignName ?? null,
          familyId: input.familyId,
        },
        include: { family: { select: { id: true, name: true, country: true } } },
      });
    } catch (e) {
      this.rethrowUnique(e, 'Esa campaña de Meta ya está en el catálogo');
    }
  }

  async updateMapping(
    id: string,
    input: { metaCampaignName?: string; familyId?: string; active?: boolean },
  ) {
    const mapping = await this.prisma.metaCampaignMapping.findUnique({ where: { id } });
    if (!mapping) throw new NotFoundException('Campaña no encontrada en el catálogo');
    if (input.familyId) await this.findFamilyOrThrow(input.familyId);

    return this.prisma.metaCampaignMapping.update({
      where: { id },
      data: {
        metaCampaignName: input.metaCampaignName,
        familyId: input.familyId,
        active: input.active,
      },
      include: { family: { select: { id: true, name: true, country: true } } },
    });
  }

  async deleteMapping(id: string) {
    const mapping = await this.prisma.metaCampaignMapping.findUnique({
      where: { id },
      include: { _count: { select: { dailySpends: true } } },
    });
    if (!mapping) throw new NotFoundException('Campaña no encontrada en el catálogo');
    if (mapping._count.dailySpends > 0) {
      throw new BadRequestException(
        'Esta campaña ya tiene gasto sincronizado y no se puede borrar. Puedes desactivarla o moverla a otra familia.',
      );
    }
    await this.prisma.metaCampaignMapping.delete({ where: { id } });
    return { ok: true };
  }

  private async findFamilyOrThrow(id: string) {
    const family = await this.prisma.investmentFamily.findUnique({ where: { id } });
    if (!family) throw new NotFoundException('Familia no encontrada');
    return family;
  }

  private rethrowUnique(e: unknown, message: string): never {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw new ConflictException(message);
    }
    throw e;
  }
}
