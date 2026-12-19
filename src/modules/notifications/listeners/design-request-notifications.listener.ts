import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AppNotificationType, Role } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  DESIGN_REQUEST_EVENTS,
  DesignRequestApprovedEvent,
  DesignRequestCommentedEvent,
  DesignRequestInReviewEvent,
  DesignRequestReadyEvent,
  DesignRequestSentToModificationEvent,
  DesignRequestUpdatedEvent,
} from '../../design-board/events/design-board.events';
import { NotificationsService } from '../notifications.service';

// ADR-004 Submodulo 6, reescrito con el patron Observer (EventEmitter2) a
// pedido del cliente: DesignBoardService ya no sabe nada de notificaciones,
// solo publica "esto paso en el tablero" (ver
// design-board/events/design-board.events.ts). Este listener es el UNICO
// lugar del codigo que decide QUIEN se entera de cada evento -- si mañana
// cambia esa regla de negocio, o se agrega un canal nuevo (email, Slack),
// se toca aca, nunca design-board.service.ts. NotificationsModule no
// importa DesignBoardModule ni viceversa: quedan totalmente desacoplados,
// conectados solo por el nombre del evento.
@Injectable()
export class DesignRequestNotificationsListener {
  private readonly logger = new Logger(DesignRequestNotificationsListener.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly prisma: PrismaService,
  ) {}

  // Bug encontrado al revisar el ciclo Terminado -> Modificacion ->
  // Terminado (23/oct/2026): el dedupeKey no llevaba timestamp, asi que
  // si la misma solicitud volvia a llegar a "Terminado" una segunda vez,
  // esta alerta se descartaba por dedupe (ya existia una con esa misma
  // clave de la primera vez) y la comercial nunca se enteraba -- se
  // incluye occurredAt, mismo criterio que SENT_TO_MODIFICATION/APPROVED/
  // IN_REVIEW.
  @OnEvent(DESIGN_REQUEST_EVENTS.READY)
  async onReady(event: DesignRequestReadyEvent) {
    await this.safely(() =>
      this.notifications.createNotification({
        accountId: event.accountId,
        leadId: event.leadId,
        recipientUserId: event.createdByUserId,
        type: AppNotificationType.DESIGN_REQUEST_READY,
        dedupeKey: `design_request_ready:${event.designRequestId}:${event.occurredAt.getTime()}`,
        title: 'Boceto terminado',
        message: 'Un boceto que pediste ya está listo para tu revisión.',
        metadata: { designRequestId: event.designRequestId },
      }),
    );
  }

  @OnEvent(DESIGN_REQUEST_EVENTS.COMMENTED)
  async onCommented(event: DesignRequestCommentedEvent) {
    // ADR-004 §9.8: "a la otra parte" -- si comenta el lado de diseño
    // (DESIGNER/DESIGNER_MANAGER), avisa a la comercial creadora; si
    // comenta cualquier otro rol (SALES, o ADMIN actuando por ella), avisa
    // al diseñador asignado. Si todavia no hay nadie asignado del lado de
    // diseño, no hay a quien avisar -- se omite en vez de fallar.
    const isDesignSide =
      event.authorRole === Role.DESIGNER || event.authorRole === Role.DESIGNER_MANAGER;
    const recipientUserId = isDesignSide ? event.createdByUserId : event.assignedUserId;

    if (!recipientUserId) return;

    await this.safely(() =>
      this.notifications.createNotification({
        accountId: event.accountId,
        leadId: event.leadId,
        recipientUserId,
        type: AppNotificationType.DESIGN_REQUEST_COMMENTED,
        dedupeKey: `design_request_commented:${event.commentId}`,
        title: 'Nuevo comentario en un boceto',
        message: 'Hay un comentario nuevo en una solicitud de boceto.',
        metadata: { designRequestId: event.designRequestId },
      }),
    );
  }

  @OnEvent(DESIGN_REQUEST_EVENTS.SENT_TO_MODIFICATION)
  async onSentToModification(event: DesignRequestSentToModificationEvent) {
    if (!event.assignedUserId) return;

    await this.safely(() =>
      this.notifications.createNotification({
        accountId: event.accountId,
        leadId: event.leadId,
        recipientUserId: event.assignedUserId,
        type: AppNotificationType.DESIGN_REQUEST_SENT_TO_MODIFICATION,
        dedupeKey: `design_request_sent_to_modification:${event.designRequestId}:${event.occurredAt.getTime()}`,
        title: 'Boceto enviado a modificación',
        message: 'Un boceto que tenías asignado volvió a "Modificación".',
        metadata: { designRequestId: event.designRequestId },
      }),
    );
  }

  // Al aprobar (approve(), único camino desde 16/nov/2026) avisamos a DOS destinatarios
  // distintos: el diseñador asignado (su trabajo quedo aprobado) y, a
  // diferencia de los demas eventos de este listener, a TODO el Jefe de
  // Diseño (Role.DESIGNER_MANAGER) -- no hay un unico "manager asignado" a
  // la solicitud, asi que se notifica a cada DESIGNER_MANAGER activo con
  // su propio dedupeKey para que la campanita de cada uno se actualice
  // independientemente.
  @OnEvent(DESIGN_REQUEST_EVENTS.APPROVED)
  async onApproved(event: DesignRequestApprovedEvent) {
    const recipientIds = new Set<string>();

    if (event.assignedUserId) {
      recipientIds.add(event.assignedUserId);
    }

    await this.safely(async () => {
      const managers = await this.prisma.user.findMany({
        where: { role: Role.DESIGNER_MANAGER, isActive: true },
        select: { id: true },
      });
      for (const manager of managers) {
        recipientIds.add(manager.id);
      }
    });

    await Promise.all(
      Array.from(recipientIds).map((recipientUserId) =>
        this.safely(() =>
          this.notifications.createNotification({
            accountId: event.accountId,
            leadId: event.leadId,
            recipientUserId,
            type: AppNotificationType.DESIGN_REQUEST_APPROVED,
            // Con la fecha: una solicitud devuelta desde "Aprobados" puede
            // aprobarse mas de una vez y cada aprobacion debe avisar.
            dedupeKey: `design_request_approved:${event.designRequestId}:${event.occurredAt.getTime()}:${recipientUserId}`,
            title: 'Boceto aprobado',
            message: 'Un boceto fue aprobado.',
            metadata: { designRequestId: event.designRequestId },
          }),
        ),
      ),
    );
  }

  // Pedido explicito del usuario, 23/oct/2026: avisar a TODO el Jefe de
  // Diseño cuando una solicitud entra a "Boceto en revision" -- es quien
  // la revisa antes de aprobarla (mismo criterio que onApproved: no hay un
  // "manager asignado" a la solicitud, asi que se notifica a cada
  // DESIGNER_MANAGER activo con su propio dedupeKey, incluyendo
  // occurredAt para permitir que la misma solicitud vuelva a notificar si
  // entra a revision mas de una vez, ej. tras pasar de nuevo por
  // "Modificacion").
  @OnEvent(DESIGN_REQUEST_EVENTS.IN_REVIEW)
  async onInReview(event: DesignRequestInReviewEvent) {
    const managers = await this.safelyList(() =>
      this.prisma.user.findMany({
        where: { role: Role.DESIGNER_MANAGER, isActive: true },
        select: { id: true },
      }),
    );

    await Promise.all(
      managers.map((manager) =>
        this.safely(() =>
          this.notifications.createNotification({
            accountId: event.accountId,
            leadId: event.leadId,
            recipientUserId: manager.id,
            type: AppNotificationType.DESIGN_REQUEST_IN_REVIEW,
            dedupeKey: `design_request_in_review:${event.designRequestId}:${event.occurredAt.getTime()}:${manager.id}`,
            title: 'Boceto en revisión',
            message: 'Un boceto está listo para revisar.',
            metadata: { designRequestId: event.designRequestId },
          }),
        ),
      ),
    );
  }

  // Pedido explicito del usuario, 27/oct/2026: avisa al diseñador
  // asignado cuando la comercial propietaria (o ADMIN) edita un dato de
  // la solicitud (ver updateRequest() en DesignBoardService, que ya
  // filtra el caso "sin asignado" y "editor == asignado" antes de emitir
  // este evento -- aca solo falta armar el mensaje). occurredAt entra en
  // el dedupeKey por el mismo motivo que READY/SENT_TO_MODIFICATION/
  // APPROVED/IN_REVIEW: la misma solicitud puede editarse mas de una vez.
  @OnEvent(DESIGN_REQUEST_EVENTS.UPDATED)
  async onUpdated(event: DesignRequestUpdatedEvent) {
    if (!event.assignedUserId) return;

    const fieldLabels: Record<string, string> = {
      title: 'título',
      instructions: 'instrucciones',
      country: 'país',
      requestType: 'tipo de solicitud',
      categories: 'categorías',
    };
    const changedLabels = event.changedFields
      .map((field) => fieldLabels[field] ?? field)
      .join(', ');

    await this.safely(() =>
      this.notifications.createNotification({
        accountId: event.accountId,
        leadId: event.leadId,
        recipientUserId: event.assignedUserId as string,
        type: AppNotificationType.DESIGN_REQUEST_UPDATED,
        dedupeKey: `design_request_updated:${event.designRequestId}:${event.occurredAt.getTime()}`,
        title: 'Solicitud de boceto editada',
        message: changedLabels
          ? `Se editó: ${changedLabels}.`
          : 'Se editó un dato de un boceto que tenías asignado.',
        metadata: { designRequestId: event.designRequestId },
      }),
    );
  }

  // Igual que safely() pero para una consulta que devuelve una lista (la
  // necesitamos ANTES de poder crear las notificaciones) -- si falla,
  // simplemente no hay a quien avisar en este disparo, sin tumbar el
  // flujo del tablero.
  private async safelyList<T>(fn: () => Promise<T[]>): Promise<T[]> {
    try {
      return await fn();
    } catch (error) {
      this.logger.warn(`No se pudo listar destinatarios para notificacion de boceto: ${String(error)}`);
      return [];
    }
  }

  // EventEmitter2.emit() no espera a los listeners (fire-and-forget): un
  // error aca no debe tumbar el flujo del tablero (mover/comentar ya se
  // guardo bien), asi que se loguea y listo -- mismo criterio que ya usa
  // ChatEventsService.publish() para sus propios fallos.
  private async safely(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (error) {
      this.logger.warn(`No se pudo crear la notificacion de boceto: ${String(error)}`);
    }
  }
}
