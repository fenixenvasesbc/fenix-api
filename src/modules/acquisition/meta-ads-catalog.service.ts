import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * ADR-009: catalogo campaña de Meta -> familia (Configuracion > Campañas y
 * familias, solo SUPPORT), analogo a AcquisitionCatalogService con las
 * plantillas de WhatsApp. Pedido del usuario, 06/dic/2026: una campaña de
 * Meta corresponde a una unica familia (no al reves).
 */
@Injectable()
export class MetaAdsCatalogService {
  constructor(private readonly prisma: PrismaService) {}

  async listMappings() {
    return this.prisma.metaCampaignMapping.findMany({
      orderBy: [{ active: 'desc' }, { metaCampaignName: 'asc' }],
      include: {
        family: { select: { id: true, name: true, country: true } },
      },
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
