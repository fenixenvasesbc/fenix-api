import { Cron } from '@nestjs/schedule';
import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from 'src/prisma/prisma.service';

import { resolveReengagementWindow } from './reengagement-window';
import { ReengagementSelectionService } from './reengagement-selection-service.service';
import { RabbitmqService } from '../rabbitmq/rabbitmq.service';
import { BusinessDaysService } from 'src/common/business-days/business-days.service';
import { bump, CronRunStats, errorMessage, errorStack, runCronWithSummary } from 'src/common/utils/logging';

@Injectable()
export class ReengagementSchedulerService {
  private readonly logger = new Logger(ReengagementSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly selectionService: ReengagementSelectionService,
    private readonly rabbitPublisher: RabbitmqService,
    private readonly businessDays: BusinessDaysService,
  ) {}

  @Cron('0 9 * * 1-5', { timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    await runCronWithSummary(this.logger, 'reengagement', (stats) =>
      this.execute(stats),
    );
  }

  private async execute(stats: CronRunStats): Promise<void> {
    // Pedido explicito del usuario, 02/dic/2026: el re enganche ya se
    // salta el lunes (regla de negocio, abajo en resolveReengagementWindow)
    // pero no tenia en cuenta festivos ni los plegaba en la siguiente
    // corrida -- a diferencia de Repeticion/Reglas de mensajes (que
    // simplemente se saltan el dia entero porque su cola es "lo que este
    // vencido ahora", sin perder nada), re enganche busca "lo que paso
    // hace exactamente 7 dias": saltarse el dia entero sin plegarlo
    // perderia para siempre los leads de ese dia. holidaySet se carga una
    // vez por corrida y se pasa a resolveReengagementWindow, que pliega
    // cualquier festivo (o el lunes) inmediatamente anterior en la ventana
    // de hoy -- ver el comentario largo en reengagement-window.ts.
    const holidaySet = await this.businessDays.loadHolidaySet();
    const window = resolveReengagementWindow(new Date(), holidaySet);

    this.logger.log(
      'Bussiness window for reengagement: ' + window?.businessWindowKey,
    );

    if (!window) {
      this.logger.log('No business window today, skipping reengagement job');
      stats.noWindow = 1;
      return;
    }

    if (window.truncated) {
      this.logger.warn(
        `Reengagement window fold-in hit its safety cap for window=${window.businessWindowKey} -- revisar carga de festivos (PublicHoliday)`,
      );
      stats.truncatedWindow = 1;
    }

    const leads = await this.selectionService.findEligibleLeads(
      window.start,
      window.end,
    );

    this.logger.log(
      `Found ${leads.length} eligible leads for ${window.businessWindowKey}`,
    );
    stats.found = leads.length;
    stats.enqueued = 0;
    stats.skipped = 0;
    stats.failed = 0;

    for (const lead of leads) {
      try {
        const existingLeadCampaign = await this.prisma.leadCampaign.findUnique({
          where: {
            leadId_type_businessWindowKey: {
              leadId: lead.id,
              type: 'WEEK1_REENGAGEMENT',
              businessWindowKey: window.businessWindowKey,
            },
          },
          select: {
            id: true,
            status: true,
          },
        });

        if (existingLeadCampaign) {
          this.logger.log(
            `LeadCampaign already exists leadId=${lead.id} leadCampaignId=${existingLeadCampaign.id} status=${existingLeadCampaign.status} window=${window.businessWindowKey}`,
          );
          bump(stats, 'skipped');
          continue;
        }
        const externalId = `reengagement:week1:${lead.id}:${window.businessWindowKey}`;

        const leadCampaign = await this.prisma.leadCampaign.create({
          data: {
            leadId: lead.id,
            accountId: lead.accountId!,
            externalId: externalId,
            type: 'WEEK1_REENGAGEMENT',
            status: 'ENQUEUED',
            businessWindowKey: window.businessWindowKey,
            sourceTemplateName: lead.firstOutboundTemplateName,
            scheduledFor: new Date(),
            enqueuedAt: new Date(),
          },
          select: {
            id: true,
          },
        });

        await this.rabbitPublisher.publish(
          process.env.RABBITMQ_RK_REENGAGEMENT!,
          { leadCampaignId: leadCampaign.id },
        );

        this.logger.log(
          `Reengagement enqueued leadId=${lead.id} leadCampaignId=${leadCampaign.id} window=${window.businessWindowKey}`,
        );
        bump(stats, 'enqueued');
      } catch (error) {
        bump(stats, 'failed');
        this.logger.error(
          `Failed to enqueue reengagement for leadId=${lead.id}: ${errorMessage(error)}`,
          errorStack(error),
        );
      }
    }
  }
}
