import { Cron } from '@nestjs/schedule';
import { Injectable, Logger } from '@nestjs/common';
import { LeadCampaignType } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { BusinessDaysService } from 'src/common/business-days/business-days.service';
import { RabbitmqService } from '../rabbitmq/rabbitmq.service';
import {
  LABEL_MESSAGE_RULE_BUSINESS_WINDOW_PREFIX,
  LABEL_MESSAGE_RULE_ROUTING_KEY,
} from './constant';
import { bump, CronRunStats, errorMessage, errorStack, runCronWithSummary } from 'src/common/utils/logging';

// Job unico generico de ADR-002: recorre las reglas activas de
// LabelMessageRule y, por cada una, busca las asignaciones de esa etiqueta
// que ya llevan >= triggerAfterDays sin haber sido removidas, y aun no
// tienen un LeadCampaign(type=LABEL_RULE) para esa combinacion regla+
// asignacion (dedupe: si la etiqueta se quita y se vuelve a asignar despues,
// cuenta como una asignacion nueva y puede volver a disparar).
@Injectable()
export class LabelMessageRuleSchedulerService {
  private readonly logger = new Logger(LabelMessageRuleSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly rabbitPublisher: RabbitmqService,
    private readonly businessDays: BusinessDaysService,
  ) {}

  // Bug reportado por el usuario, 30/nov/2026: el cron corria TODOS los
  // dias (sin restriccion de dia de semana), a diferencia de sus
  // hermanos ReengagementScheduler/RepetitionReminderScheduler (ambos
  // '* * 1-5'). El conteo de "dias en etiqueta" ya usaba dias habiles
  // (BusinessDaysService.isBusinessDaysDue), pero isBusinessDaysDue()
  // devuelve true de forma PERMANENTE una vez alcanzado el umbral -- no
  // vuelve a false el fin de semana. Entonces una asignacion que recien
  // se volvia candidata (filtro SQL por dias calendario) un viernes
  // despues de la corrida de las 9:30, o que por cualquier motivo no se
  // proceso ese viernes, quedaba pendiente y la SIGUIENTE corrida (sabado
  // o domingo, porque el cron si corria esos dias) la encolaba y
  // disparaba el envio real por WhatsApp en fin de semana. Caso real:
  // una regla de boceto disparo un envio el domingo 29/nov/2026. Fix:
  // restringir el cron a L-V, igual que los otros dos schedulers --
  // si una asignacion queda pendiente un viernes, se procesa el lunes
  // siguiente en vez de el sabado/domingo.
  @Cron('30 9 * * 1-5', { timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    await runCronWithSummary(this.logger, 'label-message-rules', (stats) =>
      this.execute(stats),
    );
  }

  private async execute(stats: CronRunStats): Promise<void> {
    const holidaySet = await this.businessDays.loadHolidaySet();

    // Pedido explicito del usuario, 02/dic/2026: el cron ya no corre en
    // fin de semana (fix 30/nov/2026 de arriba), pero seguia sin
    // verificar feriados -- un feriado entre semana no frenaba el envio
    // de asignaciones ya vencidas en dias habiles (isBusinessDaysDue()
    // devuelve true de forma permanente una vez cumplido el umbral). Al
    // saltarse la corrida entera, lo pendiente se queda tal cual y la
    // SIGUIENTE corrida de un dia habil real lo procesa sin perdida --
    // mismo mecanismo que ya protege el fin de semana.
    if (!this.businessDays.isTodayBusinessDay(holidaySet)) {
      this.logger.log('Hoy es feriado, se salta la corrida de reglas de mensajes');
      stats.holiday = 1;
      return;
    }

    const limit = this.resolveBatchLimit();
    const routingKey =
      process.env.RABBITMQ_RK_LABEL_MESSAGE_RULE ??
      LABEL_MESSAGE_RULE_ROUTING_KEY;

    const rules = await this.prisma.labelMessageRule.findMany({
      where: { active: true },
    });
    const now = new Date();

    this.logger.log(`Found ${rules.length} active label message rules`);
    stats.rules = rules.length;
    stats.found = 0;
    stats.enqueued = 0;
    stats.skipped = 0;
    stats.failed = 0;

    for (const rule of rules) {
      // Filtro SQL amplio por dias calendario (superconjunto seguro: los
      // dias habiles transcurridos siempre son <= los dias calendario
      // transcurridos). El corte exacto en dias habiles se aplica abajo,
      // en memoria, con BusinessDaysService.
      const threshold = new Date(
        now.getTime() - rule.triggerAfterDays * 24 * 60 * 60 * 1000,
      );

      const candidateAssignments = await this.prisma.leadLabelAssignment.findMany({
        where: {
          label: rule.labelCode,
          removedAt: null,
          assignedAt: { lte: threshold },
          lead: { accountId: { not: null } },
        },
        orderBy: { assignedAt: 'asc' },
        take: limit,
        select: {
          id: true,
          leadId: true,
          accountId: true,
          assignedAt: true,
        },
      });

      const assignments = candidateAssignments.filter((assignment) =>
        this.businessDays.isBusinessDaysDue(
          assignment.assignedAt,
          rule.triggerAfterDays,
          now,
          holidaySet,
        ),
      );

      this.logger.log(
        `Rule "${rule.name}" (${rule.id}) matched ${assignments.length} label assignments`,
      );
      bump(stats, 'found', assignments.length);

      for (const assignment of assignments) {
        const businessWindowKey = this.businessWindowKey(
          rule.id,
          assignment.id,
        );

        try {
          const existingLeadCampaign = await this.prisma.leadCampaign.findUnique({
            where: {
              leadId_type_businessWindowKey: {
                leadId: assignment.leadId,
                type: LeadCampaignType.LABEL_RULE,
                businessWindowKey,
              },
            },
            select: { id: true, status: true },
          });

          if (existingLeadCampaign) {
            bump(stats, 'skipped');
            continue;
          }

          const externalId = `label-rule:${rule.id}:${assignment.id}`;
          const leadCampaign = await this.prisma.leadCampaign.create({
            data: {
              leadId: assignment.leadId,
              accountId: assignment.accountId,
              externalId,
              type: LeadCampaignType.LABEL_RULE,
              status: 'ENQUEUED',
              businessWindowKey,
              scheduledFor: new Date(),
              enqueuedAt: new Date(),
            },
            select: { id: true },
          });

          await this.rabbitPublisher.publish(routingKey, {
            leadCampaignId: leadCampaign.id,
          });

          this.logger.log(
            `Label message rule enqueued ruleId=${rule.id} assignmentId=${assignment.id} leadId=${assignment.leadId} leadCampaignId=${leadCampaign.id}`,
          );
          bump(stats, 'enqueued');
        } catch (error) {
          bump(stats, 'failed');
          this.logger.error(
            `Failed to enqueue label message rule ruleId=${rule.id} assignmentId=${assignment.id}: ${errorMessage(error)}`,
            errorStack(error),
          );
        }
      }
    }
  }

  private businessWindowKey(ruleId: string, assignmentId: string) {
    return `${LABEL_MESSAGE_RULE_BUSINESS_WINDOW_PREFIX}:${ruleId}:${assignmentId}`;
  }

  private resolveBatchLimit() {
    const raw = Number(process.env.LABEL_MESSAGE_RULE_SCHEDULER_LIMIT ?? 200);
    if (!Number.isInteger(raw) || raw < 1) return 200;
    return Math.min(raw, 1000);
  }
}
