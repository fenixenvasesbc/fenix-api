import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  DesignAttachmentKind,
  DesignRequestCountry,
  MessageStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from 'src/prisma/prisma.service';
import { SYSTEM_LABEL_CODES } from 'src/common/constants/lead-labels';
import { LeadsService } from '../leads/leads.service';
import { OutboundService } from '../outbound/outbound.service';
import { ChatPolicyService } from '../outbound/chat-policy.service';
import { BusinessDaysService } from 'src/common/business-days/business-days.service';
import { ChatEventsService } from '../chat-events/chat-events.service';
import { MessageMediaService } from '../message-media/message-media.service';
import { YcloudService } from '../ycloud/ycloud.service';
import {
  AttachmentForwardDelivery,
  buildForwardDeliveryMap,
  FORWARD_MEDIA_PREFIX,
  FORWARD_TEMPLATE_PREFIX,
} from './attachment-forward-status';
import { DesignRequestCategoriesService } from '../design-request-categories/design-request-categories.service';
import { withLeadDisplayName } from 'src/common/utils/lead-name';
// Resuelve el mismo 'nombre a mostrar' que usa el resto de la app (para
// SALES: Account.name; para el resto: User.name) -- pedido explicito del
// usuario, 23/oct/2026: 'Creado por' en el detalle de una solicitud de
// boceto mostraba un id truncado (p.ej. 'a3b7079f') en vez del nombre
// cuando quien veia el detalle no tenia acceso a GET /users/:id (SALES
// normal viendo su propia solicitud). Se adjunta directamente en la
// respuesta en vez de ampliar ese endpoint (que sigue restringido a
// ADMIN/SALES_MANAGER/DESIGNER_MANAGER por ser el directorio general de
// usuarios).
import { resolveDisplayName } from '../users/users.service';
import {
  AddDesignRequestCommentDto,
  AssignDesignRequestDto,
  EditDesignRequestCommentDto,
  CreateDesignRequestAttachmentDto,
  CreateDesignRequestDto,
  DesignRequestType,
  ListDesignRequestsQueryDto,
  MoveDesignRequestDto,
  QuickSearchDesignRequestsQueryDto,
  SearchArchivedDesignRequestsQueryDto,
  UpdateDesignRequestDto,
} from './dto/create-design-request.dto';
import {
  DESIGN_REQUEST_EVENTS,
  DesignRequestApprovedEvent,
  DesignRequestCommentedEvent,
  DesignRequestInReviewEvent,
  DesignRequestReadyEvent,
  DesignRequestSentToModificationEvent,
  DesignRequestUpdatedEvent,
} from './events/design-board.events';

export type AuthUser = {
  userId: string;
  role: Role;
  accountId?: string | null;
};

// Nombre/codigo del tablero unico y global (ver ADR-004 §2 y §7, decision
// confirmada: "un solo tablero, global"). El MVP crea este tablero y sus 4
// columnas de forma perezosa (lazy) la primera vez que se necesitan, en vez
// de requerir un seed/migracion de datos separado.
const DEFAULT_BOARD_NAME = 'Bocetos';
const DEFAULT_COLUMNS = [
  { code: 'NEW', name: 'Bocetos nuevos', sortOrder: 0, isInitial: true },
  // Submodulo 4: se alcanza SOLO via sendToModification() (accion explicita
  // desde la columna isFinal), nunca por el movimiento generico +-1 -- ver
  // move() mas abajo, que salta esta columna al calcular el destino normal.
  {
    code: 'MODIFICATION',
    name: 'Modificación',
    sortOrder: 1,
    isModification: true,
    modificationSlaBusinessDays: 1,
  },
  { code: 'IN_REVIEW', name: 'Boceto en revisión', sortOrder: 2, isInReview: true },
  { code: 'DONE', name: 'Boceto terminado', sortOrder: 3, isFinal: true },
  { code: 'APPROVED', name: 'Aprobados', sortOrder: 4, isApproved: true },
] as const;

@Injectable()
export class DesignBoardService {
  private readonly logger = new Logger(DesignBoardService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leadsService: LeadsService,
    private readonly outboundService: OutboundService,
    private readonly chatPolicyService: ChatPolicyService,
    private readonly businessDaysService: BusinessDaysService,
    private readonly chatEvents: ChatEventsService,
    // Pedido explicito del usuario, 27/oct/2026: valida los categoryIds
    // que llegan en create/update (existen y estan activos) -- el CRUD
    // del catalogo en si vive aparte (Configuracion > Categorias, solo
    // ADMIN), este servicio solo se usa aqui para esa validacion.
    private readonly designRequestCategories: DesignRequestCategoriesService,
    // Bus de eventos de dominio EN PROCESO (Observer/EventEmitter2, ver
    // events/design-board.events.ts): este servicio publica "esto paso en
    // el tablero" y no conoce ni depende del sistema de notificaciones --
    // quien decide a quien avisar y como es DesignRequestNotificationsListener
    // (src/modules/notifications/listeners), no este archivo.
    private readonly eventEmitter: EventEmitter2,
    // 16/dic/2026: para subir el boceto a WhatsApp antes de reenviarlo
    // (ver prepareProviderMediaId()).
    private readonly messageMedia: MessageMediaService,
    private readonly ycloudService: YcloudService,
  ) {}

  // Pedido explicito del usuario, 27/oct/2026: las 3 etiquetas que
  // representan el "estado del boceto" sobre un lead -- BOCETO_EN_PROCESO,
  // "Boceto enviado" (custom) y BOCETO_APROBADO -- son MUTUAMENTE
  // EXCLUYENTES: en todo momento el lead debe tener activa como maximo
  // una de ellas. `LeadsService.setLabel()` por si solo NO lo garantiza
  // -- marca la nueva como activa pero nunca desactiva (removedAt) las
  // anteriores. Sin este helper, un boceto reenviado (BOCETO_ENVIADO)
  // que luego vuelve a "Modificacion" se quedaba enganchado en
  // BOCETO_ENVIADO para siempre, lo que podia disparar por error una
  // automatizacion atada a esa etiqueta (ver LabelMessageRule) aunque el
  // boceto ya no estuviera "enviado" de verdad.
  private static readonly BOCETO_STAGE_LABELS = [
    SYSTEM_LABEL_CODES.BOCETO_EN_PROCESO,
    'BOCETO_ENVIADO',
    SYSTEM_LABEL_CODES.BOCETO_APROBADO,
  ] as const;

  // Aplica una de las 3 etiquetas de estado y desactiva las otras dos
  // (removeLabel ya es un no-op seguro si esa otra etiqueta no estaba
  // activa en el lead -- no hace falta saber de antemano cual estaba
  // puesta). Si aplicar la nueva falla (ej. "Boceto enviado" todavia no
  // se creo como etiqueta personalizada desde Configuracion > Etiquetas),
  // NO se desactivan las demas -- el lead se queda en el estado anterior
  // en vez de quedar sin ninguna etiqueta de estado.
  private async applyBocetoStageLabel(
    accountId: string,
    leadId: string,
    label: string,
    changedByUserId?: string | null,
  ) {
    try {
      await this.leadsService.setLabel({
        accountId,
        leadId,
        label,
        changedByUserId,
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo aplicar la etiqueta de estado de boceto "${label}": ${String(error)}`,
      );
      return;
    }

    const others = DesignBoardService.BOCETO_STAGE_LABELS.filter(
      (code) => code !== label,
    );
    await Promise.all(
      others.map((code) =>
        this.leadsService
          .removeLabel({ accountId, leadId, label: code, changedByUserId })
          .catch((error) =>
            this.logger.warn(
              `No se pudo quitar la etiqueta de estado de boceto "${code}": ${String(error)}`,
            ),
          ),
      ),
    );
  }

  // Pedido explicito del usuario: en el modulo de bocetos, SALES_MANAGER
  // debe comportarse EXACTAMENTE igual que SALES (misma visibilidad, mismas
  // restricciones de cuenta, no puede mover tarjetas, etc.) -- a diferencia
  // de otros modulos (Leads, Dashboard) donde SALES_MANAGER si tiene mas
  // alcance que SALES. Centralizar esta equivalencia en un solo metodo evita
  // que un chequeo literal `user.role === Role.SALES` se quede desactualizado
  // si se agrega otro rol "tipo SALES" en el futuro.
  private isSalesLike(role: Role): boolean {
    return role === Role.SALES || role === Role.SALES_MANAGER;
  }

  // Pedido explicito del usuario, 21/nov/2026: SUPPORT debe tener los
  // mismos permisos que ADMIN en TODOS los modulos, incluido bocetos. A
  // nivel de rutas esto ya lo resuelve ROLE_INHERITANCE en roles.guard.ts
  // (SUPPORT hereda ADMIN), pero los chequeos literales `user.role ===
  // Role.ADMIN` dentro de este servicio no pasan por el guard y se
  // quedaban bloqueando a SUPPORT. Centralizar la equivalencia acá evita
  // que quede un chequeo desactualizado si se agrega otro caso. No toca
  // los permisos EXCLUSIVOS de SUPPORT (p. ej. LabelMessageRule), que
  // siguen intactos porque son chequeos aparte, no relacionados con ADMIN.
  private isAdminLike(role: Role): boolean {
    return role === Role.ADMIN || role === Role.SUPPORT;
  }

  // Pedido explicito del usuario, 15/dic/2026: el archivo historico de
  // bocetos (buscador "Archivo" y el detalle de un boceto archivado) queda
  // abierto a todos los roles del modulo. Solo SALES se limita a los suyos;
  // SALES_MANAGER, DESIGNER, DESIGNER_MANAGER y ADMIN/SUPPORT ven todos.
  // Devuelve null si el rol no tiene acceso al modulo.
  private archiveScopeWhere(user: AuthUser): Prisma.DesignRequestWhereInput | null {
    if (user.role === Role.SALES) {
      return { createdByUserId: user.userId, accountId: user.accountId ?? '__none__' };
    }
    if (
      user.role === Role.SALES_MANAGER ||
      user.role === Role.DESIGNER ||
      user.role === Role.DESIGNER_MANAGER ||
      this.isAdminLike(user.role)
    ) {
      return {};
    }
    return null;
  }

  // ADR-004 Submódulo 11: publica al mismo bus de eventos que ya usa el
  // chat (RabbitMQ + SSE vía ChatEventsService), en vez de una
  // infraestructura de tiempo real nueva. El payload es deliberadamente
  // liviano (solo IDs) -- la SPA reconsulta el estado real por REST al
  // recibir el evento, no confía en el contenido del evento en sí.
  private async emitDesignBoardEvent(
    type: 'design_request.created' | 'design_request.moved' | 'design_request.commented' | 'design_request.updated',
    request: { id: string; accountId: string; leadId: string },
    payload?: Record<string, unknown>,
  ) {
    await this.chatEvents.publish({
      type,
      accountId: request.accountId,
      leadId: request.leadId,
      payload: { designRequestId: request.id, ...payload },
    });
  }

  // -------------------------------------------------------------
  // Tablero / columnas (bootstrap perezoso del MVP)
  // -------------------------------------------------------------

  async getOrCreateDefaultBoard() {
    const existing = await this.prisma.designBoard.findFirst({
      where: { active: true },
      orderBy: { createdAt: 'asc' },
      include: { columns: { orderBy: { sortOrder: 'asc' } } },
    });

    if (existing && existing.columns.length > 0) return existing;

    if (existing) {
      // Tablero existe pero (por lo que sea) sin columnas: las completa.
      await this.prisma.designBoardColumn.createMany({
        data: DEFAULT_COLUMNS.map((col) => ({
          boardId: existing.id,
          code: col.code,
          name: col.name,
          sortOrder: col.sortOrder,
          isInitial: 'isInitial' in col ? col.isInitial : false,
          isModification: 'isModification' in col ? col.isModification : false,
          modificationSlaBusinessDays:
            'modificationSlaBusinessDays' in col
              ? col.modificationSlaBusinessDays
              : null,
          isInReview: 'isInReview' in col ? col.isInReview : false,
          isFinal: 'isFinal' in col ? col.isFinal : false,
          isApproved: 'isApproved' in col ? col.isApproved : false,
        })),
        skipDuplicates: true,
      });

      return this.prisma.designBoard.findFirstOrThrow({
        where: { id: existing.id },
        include: { columns: { orderBy: { sortOrder: 'asc' } } },
      });
    }

    return this.prisma.designBoard.create({
      data: {
        name: DEFAULT_BOARD_NAME,
        columns: {
          create: DEFAULT_COLUMNS.map((col) => ({
            code: col.code,
            name: col.name,
            sortOrder: col.sortOrder,
            isInitial: 'isInitial' in col ? col.isInitial : false,
            isModification: 'isModification' in col ? col.isModification : false,
            modificationSlaBusinessDays:
              'modificationSlaBusinessDays' in col
                ? col.modificationSlaBusinessDays
                : null,
            isInReview: 'isInReview' in col ? col.isInReview : false,
            isFinal: 'isFinal' in col ? col.isFinal : false,
            isApproved: 'isApproved' in col ? col.isApproved : false,
          })),
        },
      },
      include: { columns: { orderBy: { sortOrder: 'asc' } } },
    });
  }

  // -------------------------------------------------------------
  // Crear solicitud
  // -------------------------------------------------------------

  // Arma el `create` anidado de DesignRequestAttachment a partir de los
  // DTOs recibidos (createRequest y addComment comparten este shape).
  //
  // FROM_CHAT: el DTO solo trae sourceMessageId ("referencia a un Message
  // ya existente, sin copiar/descargar nada de nuevo" -- comentario
  // original del DTO). Eso significaba, hasta este fix, que el adjunto
  // quedaba SIN mediaUrl/mimeType/fileName propios -- lo cual rompia
  // forwardAttachment() (exige attachment.mediaUrl) y dejaba la UI sin
  // nada que mostrar. Se resuelve aca: se busca el Message, se valida que
  // sea del mismo lead (nunca confiar en un sourceMessageId arbitrario
  // que mande el cliente -- podria ser de otro lead/cuenta), y se
  // denormalizan sus campos de media sobre el attachment. Sigue sin
  // re-subir ni duplicar el archivo: mediaUrl apunta al mismo storage.
  private async buildAttachmentsCreateInput(
    leadId: string,
    attachments: CreateDesignRequestAttachmentDto[] | undefined,
    uploadedByUserId: string,
  ) {
    if (!attachments?.length) return undefined;

    const resolved = await Promise.all(
      attachments.map(async (att) => {
        if (att.kind !== DesignAttachmentKind.FROM_CHAT) {
          return {
            kind: att.kind,
            sourceMessageId: null,
            mediaUrl: att.mediaUrl ?? null,
            mediaStorageKey: att.mediaStorageKey ?? null,
            mimeType: att.mimeType ?? null,
            fileName: att.fileName ?? null,
            sizeBytes: att.sizeBytes ?? null,
            uploadedByUserId,
          };
        }

        if (!att.sourceMessageId) {
          throw new BadRequestException(
            'sourceMessageId es requerido para adjuntos FROM_CHAT',
          );
        }

        const message = await this.prisma.message.findUnique({
          where: { id: att.sourceMessageId },
          select: {
            id: true,
            leadId: true,
            mediaUrl: true,
            mediaStorageKey: true,
            mimeType: true,
            fileName: true,
            mediaSizeBytes: true,
          },
        });

        if (!message || message.leadId !== leadId) {
          throw new BadRequestException(
            'El mensaje referenciado no existe o no pertenece a este lead',
          );
        }

        if (!message.mediaUrl) {
          throw new BadRequestException(
            'El mensaje referenciado no tiene un archivo adjunto',
          );
        }

        return {
          kind: DesignAttachmentKind.FROM_CHAT,
          sourceMessageId: message.id,
          mediaUrl: message.mediaUrl,
          mediaStorageKey: message.mediaStorageKey,
          mimeType: message.mimeType,
          fileName: message.fileName,
          sizeBytes: message.mediaSizeBytes,
          uploadedByUserId,
        };
      }),
    );

    return resolved;
  }

  // -------------------------------------------------------------
  // Plazos diferenciados por tipo de solicitud (acordado con el cliente,
  // 02/oct/2026, a partir del documento "Explicacion boceto/modificacion/
  // repeticion"; actualizado 06/oct/2026: el tipo ya NO se infiere del
  // titulo por regex -- SALES/ADMIN lo elige explicitamente en el modal
  // de creacion via dto.requestType):
  //   - BOCETO (default si no se manda requestType): 3 dias habiles
  //     (default del tablero), salvo que la descripcion mencione un
  //     producto de plazo extendido (4 dias, ver mas abajo).
  //   - MOD: 1 dia habil (mismo plazo que las demas MOD -- REPET_MOD y
  //     REPET_ANADE -- agregado a pedido del usuario, 22/oct/2026).
  //   - REPET_BOCETO: 2 dias habiles.
  //   - REPET_MOD / REPET_ANADE: 1 dia habil.
  //   - Enviar a la columna "Modificacion" de una solicitud YA creada
  //     (sendToModification(), para cualquier tipo): mecanismo aparte,
  //     tambien 1 dia habil -- no se confunde con el tipo MOD de arriba,
  //     que es para crear una solicitud NUEVA que ya nace como mod.
  // La excepcion de 4 dias por producto (vasos/palas/paninis/hamburguesa
  // folding/ensaladeras) sigue detectandose por texto en la DESCRIPCION
  // (sin cambios), y solo aplica cuando el tipo elegido es BOCETO --
  // un REPET_BOCETO con esos productos en la descripcion sigue dando 2
  // dias (el tipo elegido manda).
  private static readonly REQUEST_TYPE_SLA_BUSINESS_DAYS: Partial<
    Record<DesignRequestType, number>
  > = {
    MOD: 1,
    REPET_BOCETO: 2,
    REPET_MOD: 1,
    REPET_ANADE: 1,
  };

  private static readonly EXTENDED_SLA_PRODUCT_KEYWORDS = [
    'vaso',
    'pala',
    'panini',
    'hamburguesa folding',
    'ensaladera',
  ];

  private static readonly EXTENDED_SLA_BUSINESS_DAYS = 4;

  // Quita tildes/diacriticos y pasa a minusculas, para comparar texto
  // escrito a mano sin depender de que todos tipeen igual (con/sin tilde,
  // con/sin eñe, mayus/minus).
  private static normalizeForMatch(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  // Bug reportado por el usuario, 28/oct/2026: tres "Boceto" creados el
  // mismo dia a la misma hora (todos de manana, antes del corte de las
  // 14:00) terminaron con dueAt distinto -- dos con 3 dias habiles
  // (correcto) y uno con 4 (el plazo "extendido" de
  // EXTENDED_SLA_BUSINESS_DAYS). Causa real: el chequeo de abajo usaba
  // `String.includes()` (substring plano) contra palabras sueltas como
  // "pala" -- que son substring de palabras comunes del castellano
  // ("palabra", "paladar", "palacio", "paliar"...), asi que cualquier
  // instruccion que mencionara, por ejemplo, "revisar la palabra del
  // eslogan" disparaba el plazo de 4 dias por error, sin que la solicitud
  // tuviera nada que ver con el producto "pala". Fix: exigir limite de
  // palabra (\b) en vez de un substring suelto, para que "pala" solo
  // matchee la palabra "pala" en si (y no como prefijo/infijo de otra).
  private static buildExtendedSlaKeywordPattern(): RegExp {
    const escaped = DesignBoardService.EXTENDED_SLA_PRODUCT_KEYWORDS.map(
      (keyword) => keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    );
    // `s?` antes del limite de palabra final: admite el plural
    // ("vasos", "palas", "paninis", "ensaladeras") sin volver a abrir
    // la puerta a infijos ("palabra" sigue sin matchear: despues de
    // "pala" viene "b", no fin de palabra ni "s").
    return new RegExp(`\\b(?:${escaped.join('|')})s?\\b`);
  }

  // Devuelve los dias habiles de plazo para una solicitud NUEVA segun el
  // tipo elegido explicitamente (requestType) y la descripcion, o null si
  // no aplica ninguna regla especial (en ese caso el caller usa el
  // default del tablero).
  private resolveCreationSlaBusinessDays(
    requestType: DesignRequestType | null | undefined,
    instructions: string | null | undefined,
  ): number | null {
    if (requestType && requestType !== 'BOCETO') {
      const days =
        DesignBoardService.REQUEST_TYPE_SLA_BUSINESS_DAYS[requestType];
      if (days !== undefined) {
        return days;
      }
    }

    // BOCETO (o sin requestType, que se trata como BOCETO) revisa la
    // descripcion por productos de plazo extendido.
    if (instructions) {
      const normalizedInstructions =
        DesignBoardService.normalizeForMatch(instructions);
      const hasExtendedProduct =
        DesignBoardService.buildExtendedSlaKeywordPattern().test(
          normalizedInstructions,
        );
      if (hasExtendedProduct) {
        return DesignBoardService.EXTENDED_SLA_BUSINESS_DAYS;
      }
    }

    return null;
  }

  async createRequest(user: AuthUser, dto: CreateDesignRequestDto) {
    // El guard del controller (@Roles(Role.ADMIN, Role.SALES)) ya deja
    // pasar a SALES_MANAGER via ROLE_INHERITANCE (ver roles.guard.ts), pero
    // este chequeo literal no lo respetaba y lo bloqueaba de todas formas.
    // SALES_MANAGER debe comportarse EXACTAMENTE como SALES en este modulo
    // (ver isSalesLike()), asi que tambien queda acotado a su propia cuenta
    // -- a diferencia de otros modulos (Leads), donde si tiene mas alcance.
    if (!this.isSalesLike(user.role) && !this.isAdminLike(user.role)) {
      throw new ForbiddenException(
        'Solo SALES, SALES_MANAGER o ADMIN pueden crear solicitudes de boceto',
      );
    }

    const lead = await this.prisma.lead.findUnique({
      where: { id: dto.leadId },
      select: { id: true, accountId: true },
    });

    if (!lead || !lead.accountId) {
      throw new NotFoundException('Lead not found');
    }

    if (this.isSalesLike(user.role) && lead.accountId !== user.accountId) {
      throw new ForbiddenException('El lead no pertenece a tu cuenta');
    }

    const board = await this.getOrCreateDefaultBoard();
    const initialColumn = board.columns.find((c) => c.isInitial);
    if (!initialColumn) {
      throw new BadRequestException(
        'El tablero no tiene una columna inicial configurada',
      );
    }

    const holidaySet = await this.businessDaysService.loadHolidaySet();
    const now = new Date();
    // Plazo segun tipo de solicitud (ver resolveCreationSlaBusinessDays):
    // Repeticion Boceto/Mod/Añade detectado en el titulo, o el producto de
    // plazo extendido detectado en la descripcion; si ninguno aplica, cae
    // al default del tablero (3 dias habiles = Boceto normal).
    const requestSlaBusinessDays =
      this.resolveCreationSlaBusinessDays(dto.requestType, dto.instructions) ??
      board.defaultSlaDays;
    // ADR-004 SS7 (Submodulo 1): dias habiles + corte de las 14:00 hora
    // Europe/Madrid, en vez del placeholder de dias corridos del MVP core.
    const dueAt = this.businessDaysService.computeBusinessDueAt(
      now,
      requestSlaBusinessDays,
      holidaySet,
      { cutoffHour: board.slaCutoffHour },
    );

    const attachmentsCreateInput = await this.buildAttachmentsCreateInput(
      lead.id,
      dto.attachments,
      user.userId,
    );

    // Pedido explicito del usuario, 27/oct/2026: valida ANTES de abrir la
    // transaccion (si alguna categoria no existe/esta inactiva, falla
    // rapido sin haber tocado nada).
    const categoryIds = Array.from(new Set(dto.categoryIds ?? []));
    await this.designRequestCategories.assertActiveCategoryIds(categoryIds);

    const designRequest = await this.prisma.$transaction(async (tx) => {
      const created = await tx.designRequest.create({
        data: {
          boardId: board.id,
          columnId: initialColumn.id,
          leadId: lead.id,
          accountId: lead.accountId!,
          title: dto.title,
          instructions: dto.instructions ?? null,
          country: dto.country ?? DesignRequestCountry.ES,
          // Se persiste normalizado (nunca queda null en una solicitud
          // NUEVA) para poder mostrarlo/editarlo despues -- antes se
          // usaba solo transitoriamente para calcular el plazo y se
          // descartaba (23/oct/2026).
          requestType: dto.requestType ?? 'BOCETO',
          createdByUserId: user.userId,
          slaBusinessDays: requestSlaBusinessDays,
          dueAt,
          attachments: attachmentsCreateInput
            ? { create: attachmentsCreateInput }
            : undefined,
          categories: categoryIds.length
            ? { create: categoryIds.map((categoryId) => ({ categoryId })) }
            : undefined,
        },
        include: { attachments: true, categories: { include: { category: true } } },
      });

      await tx.designRequestStatusEvent.create({
        data: {
          designRequestId: created.id,
          fromColumnId: null,
          toColumnId: initialColumn.id,
          direction: 'FORWARD',
          changedByUserId: user.userId,
        },
      });

      return created;
    });

    // Reusa el catalogo de labels ya existente (BOCETO_EN_PROCESO ya viene
    // sembrado como label de sistema, ver src/common/constants/lead-labels.ts)
    // en vez de crear infraestructura de etiquetas nueva. Pasa por
    // applyBocetoStageLabel() (no setLabel directo) para que, si este lead
    // ya tenia un boceto anterior aprobado/enviado, esas etiquetas se
    // desactiven al arrancar uno nuevo -- ver nota junto a
    // BOCETO_STAGE_LABELS en el constructor.
    await this.applyBocetoStageLabel(
      lead.accountId,
      lead.id,
      SYSTEM_LABEL_CODES.BOCETO_EN_PROCESO,
      user.userId,
    );

    await this.emitDesignBoardEvent('design_request.created', designRequest);

    return {
      ...designRequest,
      categories: designRequest.categories.map((assignment) => ({ ...assignment.category, approved: assignment.approved })),
    };
  }

  // -------------------------------------------------------------
  // Editar titulo/descripcion/pais/tipo (la comercial propietaria, o
  // ADMIN) -- pedido explicito del cliente: una vez enviada la solicitud,
  // la comercial puede corregir un typo o afinar las instrucciones sin
  // tener que pedirle al diseñador que adivine o crear una solicitud
  // nueva. Ampliado 23/oct/2026 a pais y tipo (mismos campos que el modal
  // de creacion) -- la gestion de adjuntos queda igual (endpoints
  // aparte, no se tocan aca).
  // -------------------------------------------------------------

  async updateRequest(
    user: AuthUser,
    id: string,
    dto: UpdateDesignRequestDto,
  ) {
    if (
      dto.title === undefined &&
      dto.instructions === undefined &&
      dto.country === undefined &&
      dto.requestType === undefined &&
      dto.categoryIds === undefined
    ) {
      throw new BadRequestException(
        'Debes indicar al menos un campo para editar',
      );
    }

    const request = await this.findOrThrow(id);

    const isOwnerSales =
      this.isSalesLike(user.role) && request.createdByUserId === user.userId;
    const isAdmin = this.isAdminLike(user.role);

    if (!isOwnerSales && !isAdmin) {
      throw new ForbiddenException(
        'Solo la comercial que creó la solicitud puede editarla',
      );
    }

    // Una solicitud archivada ("Aprobados" -> "Marcar como hecho") ya es
    // historico para estadisticas/reportes -- no se edita retroactivamente.
    if (request.archivedAt) {
      throw new BadRequestException(
        'No se puede editar una solicitud ya archivada',
      );
    }

    const data: {
      title?: string;
      instructions?: string | null;
      country?: DesignRequestCountry;
      requestType?: string;
      slaBusinessDays?: number;
      dueAt?: Date;
      lastEditedAt?: Date;
      lastEditedByUserId?: string;
    } = {};
    if (dto.title !== undefined) data.title = dto.title.trim();
    if (dto.instructions !== undefined) {
      data.instructions = dto.instructions.trim() || null;
    }
    if (dto.country !== undefined) data.country = dto.country;

    if (dto.requestType !== undefined) {
      // Las solicitudes creadas antes de persistir requestType (ver
      // migracion 20261023100000) tienen el campo en null -- se trata
      // como 'BOCETO' (el default historico) solo para esta comparacion,
      // asi no se dispara un recalculo de plazo la primera vez que se
      // edita una de esas solicitudes sin tocar realmente el tipo.
      const currentEffectiveType = (request.requestType ??
        'BOCETO') as DesignRequestType;

      data.requestType = dto.requestType;

      // Pedido explicito del usuario (23/oct/2026): si el tipo
      // REALMENTE cambia, se recalcula el plazo con las mismas reglas
      // que al crear (resolveCreationSlaBusinessDays), tomando "ahora"
      // como nuevo punto de partida -- no se toca si se vuelve a
      // enviar el mismo tipo que ya tenia (p.ej. una edicion que solo
      // corrige el titulo no debe resetear el plazo).
      if (dto.requestType !== currentEffectiveType) {
        const holidaySet = await this.businessDaysService.loadHolidaySet();
        const effectiveInstructions =
          dto.instructions !== undefined
            ? dto.instructions
            : request.instructions;

        const slaBusinessDays =
          this.resolveCreationSlaBusinessDays(
            dto.requestType,
            effectiveInstructions,
          ) ?? request.board.defaultSlaDays;

        data.slaBusinessDays = slaBusinessDays;
        data.dueAt = this.businessDaysService.computeBusinessDueAt(
          new Date(),
          slaBusinessDays,
          holidaySet,
          { cutoffHour: request.board.slaCutoffHour },
        );
      }
    }

    // Pedido explicito del usuario, 27/oct/2026: categoryIds reemplaza el
    // set COMPLETO de categorias (no es un "agregar" incremental) --
    // mandar [] las quita todas. Se valida ANTES de tocar nada (igual
    // criterio que createRequest()).
    const categoryIdsChanged = dto.categoryIds !== undefined;
    const nextCategoryIds = categoryIdsChanged
      ? Array.from(new Set(dto.categoryIds))
      : [];
    if (categoryIdsChanged) {
      await this.designRequestCategories.assertActiveCategoryIds(nextCategoryIds);
    }

    // `data` ya tiene exactamente los campos de informacion que de verdad
    // se pidio cambiar (los `if (dto.X !== undefined)` de arriba) --
    // slaBusinessDays/dueAt quedan afuera porque son derivados de
    // requestType, no un campo editable por si solo. categoryIds es aparte
    // (no vive en `data`, tabla de asignacion propia).
    const changedFields = Object.keys(data).filter((key) =>
      ['title', 'instructions', 'country', 'requestType'].includes(key),
    );
    if (categoryIdsChanged) changedFields.push('categories');

    // Pedido explicito del usuario, 03/dic/2026: la misma tarjeta de
    // "comentario nuevo" (ver loadHasNewCommentsMap) tambien se enciende
    // cuando se edita la informacion de la solicitud -- para TODOS los
    // que miran el tablero, no solo para quien tiene la solicitud
    // asignada (eso ya lo cubre el evento DESIGN_REQUEST_EVENTS.UPDATED
    // de abajo, que es una notificacion aparte, no el indicador de la
    // tarjeta). Solo si de verdad hubo algun cambio.
    if (changedFields.length > 0) {
      data.lastEditedAt = new Date();
      data.lastEditedByUserId = user.userId;
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.designRequest.update({
        where: { id: request.id },
        data,
      }),
      ...(categoryIdsChanged
        ? [
            this.prisma.designRequestCategoryAssignment.deleteMany({
              where: { designRequestId: request.id },
            }),
            ...(nextCategoryIds.length
              ? [
                  this.prisma.designRequestCategoryAssignment.createMany({
                    data: nextCategoryIds.map((categoryId) => ({
                      designRequestId: request.id,
                      categoryId,
                    })),
                  }),
                ]
              : []),
          ]
        : []),
    ]);

    await this.emitDesignBoardEvent('design_request.updated', request);

    // Pedido explicito del usuario, 27/oct/2026: avisar al diseñador
    // asignado de que un dato de la solicitud cambio -- para que no siga
    // trabajando sobre instrucciones ya desactualizadas. Si todavia no
    // hay nadie asignado, o quien edita es la misma persona asignada (caso
    // raro: ADMIN autoasignado editando su propia solicitud), no hay a
    // quien avisar -- se omite en vez de notificarse a si mismo. `changedFields`
    // ya se calculo arriba (se reusa tambien para lastEditedAt/lastEditedByUserId).
    if (request.assignedUserId && request.assignedUserId !== user.userId) {
      if (changedFields.length > 0) {
        this.eventEmitter.emit(
          DESIGN_REQUEST_EVENTS.UPDATED,
          new DesignRequestUpdatedEvent(
            request.id,
            request.accountId,
            request.leadId,
            request.assignedUserId,
            changedFields,
            new Date(),
          ),
        );
      }
    }

    return updated;
  }

  // -------------------------------------------------------------
  // Eliminar (eliminacion logica) -- pedido explicito del usuario,
  // 23/oct/2026: la comercial propietaria (o ADMIN) puede eliminar su
  // propia solicitud solo mientras sigue en la columna inicial "Nuevos"
  // (si Diseño ya la tomo -- Modificacion/En revision/Terminado -- ya no
  // se puede, evita perder trabajo o historial de SLA en curso). Igual
  // criterio que archivedAt: el registro se conserva en la base (ver
  // deletedAt/deletedByUserId en el schema) pero deja de ser visible en
  // el tablero y en los listados (findOrThrow/listRequests/
  // getRequestDetail ya filtran deletedAt: null).
  // -------------------------------------------------------------

  async deleteRequest(user: AuthUser, id: string) {
    const request = await this.findOrThrow(id);

    const isOwnerSales =
      this.isSalesLike(user.role) && request.createdByUserId === user.userId;
    const isAdmin = this.isAdminLike(user.role);

    if (!isOwnerSales && !isAdmin) {
      throw new ForbiddenException(
        'Solo la comercial que creó la solicitud puede eliminarla',
      );
    }

    if (!request.column.isInitial) {
      throw new BadRequestException(
        'Solo se puede eliminar una solicitud que todavía está en "Nuevos"',
      );
    }

    await this.prisma.designRequest.update({
      where: { id: request.id },
      data: { deletedAt: new Date(), deletedByUserId: user.userId },
    });

    await this.emitDesignBoardEvent('design_request.updated', request);

    return { id: request.id };
  }

  // -------------------------------------------------------------
  // Listar / detalle (con reglas de visibilidad por rol, ver ADR-004 §5)
  // -------------------------------------------------------------

  private visibilityWhere(
    user: AuthUser,
    query?: ListDesignRequestsQueryDto,
  ): Prisma.DesignRequestWhereInput {
    // ADR-004 Submódulo 8: "Aprobados" (isApproved) queda restringida a
    // DESIGNER_MANAGER/ADMIN -- SALES y DESIGNER nunca ven esas tarjetas,
    // archivadas o no.
    // Ademas (pedido explicito de negocio, 2026-09-30, ampliado 23/oct/2026
    // y 16/nov/2026): SALES (y SALES_MANAGER, tratado igual en este modulo
    // -- ver isSalesLike()) solo ve sus propios bocetos. Esto aplica tanto
    // al listado (listRequests) como al detalle (getRequestDetail, que
    // reusa este mismo where) -- assertCanView() (usado por comentarios/
    // adjuntos) es un chequeo aparte y no se ve afectado, asi que SALES ya
    // podia comentar aunque su boceto no fuera visible en el tablero.
    if (this.isSalesLike(user.role)) {
      return {
        createdByUserId: user.userId,
        accountId: user.accountId ?? '__none__',
        // Pedido explicito del usuario, 23/oct/2026: tambien ve la columna
        // "Modificacion" (antes solo Nuevos/Terminado).
        // Pedido explicito del usuario, 30/oct/2026: ahora tambien ve
        // "Aprobados" (isApproved) -- antes quedaba oculta para SIEMPRE,
        // incluso para sus propios bocetos ya aprobados (ni en el tablero
        // ni abriendo el detalle por id). Sigue acotado a sus propias
        // solicitudes (createdByUserId arriba) y es solo lectura: las
        // acciones de esa columna (archivar, etc.) siguen gateadas aparte
        // por rol en cada metodo (ver archive()), esto solo cambia que
        // ahora puede verlas.
        // Pedido explicito del usuario, 16/nov/2026: ahora tambien ve
        // "En revision" (isInReview) -- antes era el unico estado interno
        // del area de Diseno oculto para SALES. Tambien es solo lectura:
        // el endpoint move() (unico que mueve tarjetas dentro/fuera de
        // esta columna) ya excluye SALES de @Roles en el controller, asi
        // que esto solo cambia que ahora puede verla, no que pueda
        // mover/gestionar desde ahi.
        column: {
          OR: [
            { isInitial: true },
            { isModification: true },
            { isInReview: true },
            { isFinal: true },
            { isApproved: true },
          ],
        },
      };
    }

    if (user.role === Role.DESIGNER) {
      return { assignedUserId: user.userId, column: { isApproved: false } };
    }

    // DESIGNER_MANAGER / ADMIN: sin restriccion, con filtros opcionales.
    // Pedido explicito del usuario, 27/oct/2026: "sin asignar"
    // (unassignedOnly) prioriza sobre assignedUserId -- no tendria
    // sentido pedir los dos filtros a la vez, y la SPA deshabilita el
    // selector de diseñador mientras este activo.
    return {
      ...(query?.unassignedOnly
        ? { assignedUserId: null }
        : query?.assignedUserId
          ? { assignedUserId: query.assignedUserId }
          : {}),
      ...(query?.createdByUserId
        ? { createdByUserId: query.createdByUserId }
        : {}),
    };
  }

  async listRequests(user: AuthUser, query: ListDesignRequestsQueryDto) {
    const where: Prisma.DesignRequestWhereInput = {
      ...this.visibilityWhere(user, query),
      // Eliminacion logica (23/oct/2026): a diferencia de archivedAt, una
      // solicitud eliminada nunca se vuelve a mostrar, ni con
      // includeArchived -- el registro sigue en la base para reportes/
      // auditoria, pero no para nadie que use la app.
      deletedAt: null,
      ...(query.columnId ? { columnId: query.columnId } : {}),
      // ADR-004 Submódulo 8: el tablero excluye archivadas por defecto
      // (siguen existiendo íntegras para reportes/historial -- ver
      // getRequestDetail(), que sí las deja consultar por id).
      ...(query.includeArchived ? {} : { archivedAt: null }),
      // Pedido explicito del usuario, 23/oct/2026: buscar por titulo
      // (contains, insensible a mayusculas) -- se aplica DESPUES de
      // visibilityWhere(), asi que respeta igual las reglas de visibilidad
      // de cada rol (SALES solo busca dentro de sus propias solicitudes).
      ...(query.title?.trim()
        ? { title: { contains: query.title.trim(), mode: 'insensitive' } }
        : {}),
    };

    // Pedido explicito del usuario, 23/oct/2026: filtro general del
    // tablero por mes (TODAS las columnas, segun createdAt -- cuando se
    // creo la solicitud, el unico campo de fecha que absolutamente todas
    // tienen desde el dia 1) -- por defecto el mes actual (dia 1 al
    // ultimo dia de ese mes, el que sea segun el mes: 28/29/30/31, ver
    // monthRange()), 'all' para ver el historico completo, o "YYYY-MM"
    // para un mes puntual. Distinto del filtro completedMonth de
    // Submodulo 9 (que solo afecta a la columna "Terminado" cuando se
    // pide con columnId, usado hoy por la pestaña de Reportes) -- este es
    // independiente y se aplica siempre, salvo que se pida "all".
    if (query.month !== 'all') {
      const { start, end } = this.monthRange(query.month);
      const inMonth = { gte: start, lt: end };
      // Va en AND para no pisar el `column` de visibilityWhere()
      // (SALES/DESIGNER) ni otros filtros.
      where.AND = [
        {
          OR: [
            { createdAt: inMonth },
            // 19/dic/2026: una solicitud de un mes anterior que vuelve a
            // "Modificacion" es trabajo de este mes; sin esto desapareceria
            // del tablero al devolverla (sobre todo desde "Aprobados", que
            // si muestra todos los meses).
            {
              sentToModificationAt: inMonth,
              column: { isApproved: false },
            },
            // Pedido del usuario, 14/dic/2026: "Aprobados" muestra todos
            // los aprobados sin archivar de cualquier mes.
            ...(query.approvedAllMonths
              ? [{ column: { isApproved: true } }]
              : []),
          ],
        },
      ];
    }

    // ADR-004 Submódulo 9: la columna "Terminado" (isFinal) filtra por
    // defecto al mes actual (según completedAt); completedMonth="all" ve
    // el histórico completo, o "YYYY-MM" un mes puntual.
    if (query.columnId) {
      const board = await this.getOrCreateDefaultBoard();
      const column = board.columns.find((c) => c.id === query.columnId);

      if (column?.isFinal && query.completedMonth !== 'all') {
        const { start, end } = this.monthRange(query.completedMonth);
        where.completedAt = { gte: start, lt: end };
      }
    }

    const requests = await this.prisma.designRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        column: true,
        attachments: true,
        // Pedido explicito del usuario, 27/oct/2026: categorias de la
        // solicitud (catalogo aparte de las labels de lead) -- se
        // aplanan a `categories: DesignRequestCategory[]` mas abajo
        // (sin el wrapper de la tabla de asignacion).
        categories: { include: { category: true } },
        lead: {
          select: {
            id: true,
            name: true,
            manualName: true,
            ycloudNickname: true,
            whatsappContactName: true,
            whatsappProfileName: true,
            phoneE164: true,
            accountId: true,
          },
        },
      },
    });

    if (requests.length === 0) return [];

    const holidaySet = await this.businessDaysService.loadHolidaySet();
    const userDisplayMap = await this.loadUserDisplayMap(
      requests.flatMap((r) => [r.createdByUserId, r.assignedUserId]),
    );
    const hasNewCommentsByRequestId = await this.loadHasNewCommentsMap(
      user.userId,
      requests.map((r) => ({
        id: r.id,
        lastEditedAt: r.lastEditedAt,
        lastEditedByUserId: r.lastEditedByUserId,
      })),
    );
    return requests.map((request) =>
      this.withSlaStatus(
        {
          ...request,
          lead: request.lead ? withLeadDisplayName(request.lead) : null,
          createdByUser: userDisplayMap.get(request.createdByUserId) ?? null,
          assignedUser: request.assignedUserId
            ? userDisplayMap.get(request.assignedUserId) ?? null
            : null,
          hasNewComments: hasNewCommentsByRequestId.get(request.id) ?? false,
          categories: request.categories.map((assignment) => ({ ...assignment.category, approved: assignment.approved })),
        },
        holidaySet,
      ),
    );
  }

  // Pedido explicito del usuario, 26/oct/2026: indicador de "comentario
  // nuevo" por card, independiente para cada persona que mira el tablero.
  // "Nuevo" = existe un comentario de OTRO autor (no cuenta los propios --
  // si solo comente yo, no me marca nada a mi mismo) posterior al ultimo
  // momento en que ESTE usuario abrio el detalle de esa solicitud (ver
  // getRequestDetail(), que upsertea DesignRequestCommentView al abrir).
  // Si el usuario nunca abrio el detalle, cualquier comentario de otro
  // autor cuenta como nuevo.
  //
  // Ampliado 03/dic/2026 (pedido explicito del usuario): el mismo
  // indicador tambien se enciende si OTRA persona edito la informacion de
  // la solicitud (updateRequest() escribe lastEditedAt/lastEditedByUserId)
  // despues de la ultima vez que este usuario abrio el detalle -- incluso
  // si nunca hubo un comentario. Se toma el mas reciente entre "ultimo
  // comentario de otro autor" y "ultima edicion de otro autor".
  private async loadHasNewCommentsMap(
    userId: string,
    requests: {
      id: string;
      lastEditedAt: Date | null;
      lastEditedByUserId: string | null;
    }[],
  ): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    if (requests.length === 0) return result;

    const designRequestIds = requests.map((r) => r.id);

    const [latestOtherComments, views] = await Promise.all([
      this.prisma.designRequestComment.groupBy({
        by: ['designRequestId'],
        where: {
          designRequestId: { in: designRequestIds },
          authorUserId: { not: userId },
        },
        _max: { createdAt: true },
      }),
      this.prisma.designRequestCommentView.findMany({
        where: { userId, designRequestId: { in: designRequestIds } },
        select: { designRequestId: true, lastViewedAt: true },
      }),
    ]);

    const lastViewedByRequestId = new Map(
      views.map((view) => [view.designRequestId, view.lastViewedAt]),
    );
    const latestOtherCommentByRequestId = new Map(
      latestOtherComments
        .filter((row) => row._max.createdAt)
        .map((row) => [row.designRequestId, row._max.createdAt as Date]),
    );

    for (const request of requests) {
      const latestCommentAt =
        latestOtherCommentByRequestId.get(request.id) ?? null;
      const latestOtherEditAt =
        request.lastEditedByUserId && request.lastEditedByUserId !== userId
          ? request.lastEditedAt
          : null;

      const latestActivityAt =
        latestCommentAt && latestOtherEditAt
          ? latestCommentAt > latestOtherEditAt
            ? latestCommentAt
            : latestOtherEditAt
          : latestCommentAt ?? latestOtherEditAt;

      if (!latestActivityAt) continue;

      const lastViewedAt = lastViewedByRequestId.get(request.id);
      result.set(request.id, !lastViewedAt || latestActivityAt > lastViewedAt);
    }

    return result;
  }

  // "YYYY-MM" (o vacío/undefined = mes actual, en UTC) -> límites
  // [inicio, fin) del mes, para el filtro de la columna "Terminado".
  private monthRange(monthKey?: string): { start: Date; end: Date } {
    const now = new Date();
    const [year, month] = monthKey
      ? monthKey.split('-').map(Number)
      : [now.getUTCFullYear(), now.getUTCMonth() + 1];

    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 1));
    return { start, end };
  }

  async getRequestDetail(user: AuthUser, id: string) {
    // 15/dic/2026: ademas de lo visible en el tablero, cualquier boceto
    // archivado dentro del alcance del archivo (ver archiveScopeWhere).
    //
    // 16/dic/2026 (bug): Prisma descarta un `{}` dentro de OR en vez de
    // tratarlo como "sin restriccion". Para ADMIN/DESIGNER_MANAGER
    // (visibilidad = {}) el OR quedaba solo con "archivado" y el detalle de
    // cualquier boceto activo daba 404. Si la visibilidad no restringe nada,
    // no hace falta el OR.
    const visibility = this.visibilityWhere(user);
    const archiveScope = this.archiveScopeWhere(user);
    const unrestricted = Object.keys(visibility).length === 0;
    const where: Prisma.DesignRequestWhereInput =
      archiveScope && !unrestricted
        ? {
            id,
            deletedAt: null,
            OR: [visibility, { archivedAt: { not: null }, ...archiveScope }],
          }
        : {
            id,
            deletedAt: null,
            ...visibility,
          };

    const request = await this.prisma.designRequest.findFirst({
      where,
      include: {
        column: true,
        board: true,
        attachments: true,
        categories: { include: { category: true } },
        lead: {
          select: {
            id: true,
            name: true,
            manualName: true,
            ycloudNickname: true,
            whatsappContactName: true,
            whatsappProfileName: true,
            phoneE164: true,
            accountId: true,
          },
        },
        comments: {
          orderBy: { createdAt: 'asc' },
          include: { attachments: true },
        },
        statusEvents: { orderBy: { changedAt: 'asc' } },
      },
    });

    if (!request) throw new NotFoundException('Design request not found');

    // Pedido explicito del usuario, 26/nov/2026: aunque SALES ve la
    // tarjeta en el tablero mientras esta en "En revision" (visibilityWhere
    // ya se lo permite desde el 16/nov/2026), NO puede abrir su detalle --
    // es la fase en la que el Jefe de Diseño la revisa antes de aprobarla,
    // y el pedido explicito fue "que ninguna comercial pueda abrirlo para
    // ver el detalle" mientras esta ahi. Se mantiene visible en el tablero
    // (la comercial sabe que existe y en que estado esta) pero el backend
    // rechaza este fetch puntual -- es la unica fuente real de verdad,
    // listRequests()/getLatestRequestIdForLead()/quickSearchRequests() se
    // ajustan aparte para no ni siquiera ofrecerla como destino. No aplica
    // a DESIGNER_MANAGER/ADMIN/DESIGNER, que siguen viendo el detalle
    // normalmente.
    if (this.isSalesLike(user.role) && request.column.isInReview) {
      throw new ForbiddenException(
        'No puedes ver el detalle de este boceto mientras está en revisión',
      );
    }

    // Pedido explicito del usuario, 26/oct/2026: abrir el detalle marca
    // este boceto como "visto" para ESTE usuario -- limpia el indicador de
    // comentario nuevo solo en su propia card (ver listRequests() /
    // loadHasNewCommentsMap()). No debe tumbar el fetch del detalle si
    // falla por lo que sea.
    try {
      await this.prisma.designRequestCommentView.upsert({
        where: {
          designRequestId_userId: {
            designRequestId: request.id,
            userId: user.userId,
          },
        },
        update: { lastViewedAt: new Date() },
        create: { designRequestId: request.id, userId: user.userId },
      });
    } catch (error) {
      this.logger.warn(`No se pudo marcar el boceto como visto: ${String(error)}`);
    }

    const holidaySet = await this.businessDaysService.loadHolidaySet();
    const userDisplayMap = await this.loadUserDisplayMap([
      request.createdByUserId,
      request.assignedUserId,
      ...request.comments.map((c) => c.authorUserId),
    ]);

    // 18/dic/2026: forwardedToLeadAt solo dice que YCloud acepto el envio;
    // WhatsApp puede rechazarlo segundos despues. Ver loadForwardState().
    const { deliveries, isCustomerWindowOpen } = await this.loadForwardState(
      request.accountId,
      request.leadId,
      [
        ...(request.attachments ?? []),
        ...request.comments.flatMap((comment) => comment.attachments ?? []),
      ],
    );
    const withDelivery = <T extends { id: string }>(attachment: T) => ({
      ...attachment,
      forwardDelivery: deliveries.get(attachment.id) ?? null,
    });

    return this.withSlaStatus(
      {
        ...request,
        attachments: request.attachments?.map(withDelivery),
        isCustomerWindowOpen,
        lead: request.lead ? withLeadDisplayName(request.lead) : null,
        createdByUser: userDisplayMap.get(request.createdByUserId) ?? null,
        assignedUser: request.assignedUserId
          ? userDisplayMap.get(request.assignedUserId) ?? null
          : null,
        comments: request.comments.map((comment) => ({
          ...comment,
          attachments: comment.attachments?.map(withDelivery),
          author: userDisplayMap.get(comment.authorUserId) ?? null,
        })),
        categories: request.categories.map((assignment) => ({ ...assignment.category, approved: assignment.approved })),
      },
      holidaySet,
    );
  }

  // Semáforo de 3 colores (ADR-004 §8, Submódulo 1): verde si queda más de
  // 1 día hábil para `dueAt`, naranja si queda 1 día hábil o menos (vence
  // hoy o mañana hábil), rojo si ya venció. Una solicitud que ya llegó a
  // "Terminado" deja de considerarse en riesgo de atraso.
  // Devuelve un Map id -> {id,email,name} con el mismo 'nombre a mostrar'
  // que el resto de la app (ver resolveDisplayName en users.service.ts),
  // para poder mostrar 'Creado por'/'Asignado a'/autor de comentario sin
  // depender de GET /users/:id (restringido a ADMIN/SALES_MANAGER/
  // DESIGNER_MANAGER) -- pedido explicito del usuario, 23/oct/2026.
  private async loadUserDisplayMap(
    userIds: Array<string | null | undefined>,
  ): Promise<Map<string, { id: string; email: string; name: string | null }>> {
    const ids = Array.from(
      new Set(userIds.filter((id): id is string => Boolean(id))),
    );

    if (ids.length === 0) return new Map();

    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        account: { select: { name: true } },
      },
    });

    return new Map(
      users.map((u) => [
        u.id,
        { id: u.id, email: u.email, name: resolveDisplayName(u) },
      ]),
    );
  }

  private withSlaStatus<
    T extends { dueAt: Date; completedAt: Date | null; pausedAt?: Date | null },
  >(
    request: T,
    holidaySet: Set<string>,
  ): T & { slaStatus: 'GREEN' | 'ORANGE' | 'RED' | 'CLOSED' } {
    if (request.completedAt) {
      return { ...request, slaStatus: 'CLOSED' };
    }

    // ADR-004 Submódulo 5 (§4, §8): mientras está pausada, el semáforo se
    // "congela" -- en vez de guardar un color aparte, se recalcula usando
    // pausedAt como si fuera "ahora", así el color siempre refleja lo que
    // sería en el instante exacto de la pausa, sin un campo extra que
    // pueda desincronizarse.
    const now = request.pausedAt ?? new Date();
    if (now > request.dueAt) {
      return { ...request, slaStatus: 'RED' };
    }

    const businessDaysUntilDue = this.businessDaysService.businessDaysUntilDue(
      now,
      request.dueAt,
      holidaySet,
    );

    const slaStatus: 'GREEN' | 'ORANGE' =
      businessDaysUntilDue <= 1 ? 'ORANGE' : 'GREEN';

    return { ...request, slaStatus };
  }

  // Carga la solicitud sin filtro de visibilidad (uso interno, tras validar
  // el permiso especifico de cada accion) pero SIEMPRE existe / 404 si no.
  private async findOrThrow(id: string) {
    const request = await this.prisma.designRequest.findUnique({
      where: { id },
      // categories: necesario para approve() (ver rejectedCategoryIds,
      // 21/nov/2026) -- el resto de los ~15 llamadores de findOrThrow
      // simplemente ignoran este campo extra, no rompe nada.
      include: {
        column: true,
        board: { include: { columns: true } },
        categories: true,
      },
    });

    // Eliminacion logica (23/oct/2026): una vez eliminada, ninguna accion
    // (comentar, mover, aprobar, editar, etc.) debe poder seguir operando
    // sobre ella, igual que si no existiera -- se trata exactamente igual
    // que "no encontrada" en vez de exponer que existio.
    if (!request || request.deletedAt) {
      throw new NotFoundException('Design request not found');
    }

    return request;
  }

  private assertCanView(
    user: AuthUser,
    request: { createdByUserId: string; assignedUserId: string | null },
  ) {
    if (this.isAdminLike(user.role) || user.role === Role.DESIGNER_MANAGER) return;

    if (this.isSalesLike(user.role)) {
      if (request.createdByUserId !== user.userId) {
        throw new NotFoundException('Design request not found');
      }
      return;
    }

    if (user.role === Role.DESIGNER) {
      if (request.assignedUserId !== user.userId) {
        throw new NotFoundException('Design request not found');
      }
      return;
    }

    throw new ForbiddenException('No tienes acceso a este módulo');
  }

  // -------------------------------------------------------------
  // Asignar diseñador (solo DESIGNER_MANAGER/ADMIN)
  // -------------------------------------------------------------

  async assign(user: AuthUser, id: string, dto: AssignDesignRequestDto) {
    if (user.role !== Role.DESIGNER_MANAGER && !this.isAdminLike(user.role)) {
      throw new ForbiddenException(
        'Solo el Jefe de Diseño puede asignar solicitudes',
      );
    }

    const request = await this.findOrThrow(id);

    const designer = await this.prisma.user.findUnique({
      where: { id: dto.assignedUserId },
      select: { id: true, role: true },
    });

    // Pedido explicito del usuario, 23/oct/2026: el Jefe de Diseño puede
    // autoasignarse una solicitud (para poder tener sus propias tareas y
    // contarlas luego con los filtros), aunque su rol no sea DESIGNER --
    // sigue viendo/gestionando TODAS las solicitudes igual que antes, esto
    // solo habilita asignarse a si mismo, nunca a otro DESIGNER_MANAGER.
    const isSelfAssignByManager =
      user.role === Role.DESIGNER_MANAGER && dto.assignedUserId === user.userId;

    if (!designer || (designer.role !== Role.DESIGNER && !isSelfAssignByManager)) {
      throw new BadRequestException('El usuario indicado no es un diseñador');
    }

    const updated = await this.prisma.designRequest.update({
      where: { id: request.id },
      data: {
        assignedUserId: designer.id,
        assignedAt: new Date(),
        assignedByUserId: user.userId,
      },
    });

    await this.emitDesignBoardEvent('design_request.updated', request);

    return updated;
  }

  // -------------------------------------------------------------
  // Mover ±1 columna (ver ADR-004 §2: nunca saltar mas de un paso)
  // -------------------------------------------------------------

  async move(user: AuthUser, id: string, dto: MoveDesignRequestDto) {
    if (this.isSalesLike(user.role)) {
      throw new ForbiddenException('Las comerciales no mueven tarjetas del tablero');
    }

    const request = await this.findOrThrow(id);

    if (user.role === Role.DESIGNER && request.assignedUserId !== user.userId) {
      throw new NotFoundException('Design request not found');
    }

    // De "Aprobados" solo se sale con sendToModification(), que deshace la
    // aprobacion: un movimiento normal dejaria approvedAt y la etiqueta
    // puestos, y la tarjeta seguiria contando como aprobada.
    if (request.column.isApproved) {
      throw new BadRequestException(
        'Una solicitud aprobada solo se puede devolver a "Modificación"',
      );
    }

    // ADR-004 Submódulo 4: "Modificación" nunca se alcanza por el
    // movimiento genérico ±1 (solo vía sendToModification(), una acción
    // explícita desde la columna isFinal) -- así que el cálculo de destino
    // se hace sobre la secuencia de columnas SIN contar "Modificación",
    // salvo cuando la tarjeta ya está en esa columna (desde ahí, avanzar
    // ±1 sí es el movimiento normal hacia/desde "En revisión", ver §9.2).
    const ordered = request.board.columns.slice().sort((a, b) => a.sortOrder - b.sortOrder);
    const step = dto.direction === 'FORWARD' ? 1 : -1;

    let targetColumn: (typeof ordered)[number] | undefined;

    if (request.column.isModification) {
      const currentIndex = ordered.findIndex((c) => c.id === request.column.id);
      targetColumn = ordered[currentIndex + step];
    } else {
      const primaryPath = ordered.filter((c) => !c.isModification);
      const currentIndex = primaryPath.findIndex((c) => c.id === request.column.id);
      targetColumn = primaryPath[currentIndex + step];
    }

    if (!targetColumn) {
      throw new BadRequestException('No hay columna en esa dirección');
    }

    if (targetColumn.isApproved) {
      throw new BadRequestException(
        'Para pasar a "Aprobados" usa el endpoint de aprobación',
      );
    }

    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.designRequest.update({
        where: { id: request.id },
        data: {
          columnId: targetColumn.id,
          ...(targetColumn.isFinal ? { completedAt: now } : {}),
        },
      });

      await tx.designRequestStatusEvent.create({
        data: {
          designRequestId: request.id,
          fromColumnId: request.column.id,
          toColumnId: targetColumn.id,
          direction: dto.direction,
          changedByUserId: user.userId,
        },
      });

      return result;
    });

    if (targetColumn.isFinal) {
      this.eventEmitter.emit(
        DESIGN_REQUEST_EVENTS.READY,
        new DesignRequestReadyEvent(
          request.id,
          request.accountId,
          request.leadId,
          request.createdByUserId,
          now,
        ),
      );
    }

    // Pedido explicito del usuario, 23/oct/2026: avisar a TODO el Jefe de
    // Diseño cuando una solicitud entra a "Boceto en revision" -- es quien
    // la revisa antes de aprobarla. Puede volver a dispararse mas de una
    // vez para la misma solicitud (si vuelve a "Modificacion" y avanza de
    // nuevo), por eso incluye `now` en el dedupeKey del listener.
    if (targetColumn.isInReview) {
      this.eventEmitter.emit(
        DESIGN_REQUEST_EVENTS.IN_REVIEW,
        new DesignRequestInReviewEvent(
          request.id,
          request.accountId,
          request.leadId,
          now,
        ),
      );
    }

    await this.emitDesignBoardEvent('design_request.moved', request, {
      toColumnId: targetColumn.id,
    });

    return updated;
  }

  // -------------------------------------------------------------
  // Enviar a "Modificación" (ADR-004 Submódulo 4, §2/§6/§9.2): acción
  // explícita, solo desde "Terminado" (isFinal) o, sin archivar, desde
  // "Aprobados" (isApproved, deshace la aprobación), reservada a
  // SALES (dueño de la solicitud), DESIGNER_MANAGER o ADMIN -- no es un
  // movimiento ±1 genérico. Reinicia el plazo (por defecto 1 día hábil) con
  // el mismo corte de las 14:00 hora España que usa createRequest().
  // -------------------------------------------------------------

  async sendToModification(user: AuthUser, id: string) {
    const request = await this.findOrThrow(id);

    const isOwnerSales = this.isSalesLike(user.role) && request.createdByUserId === user.userId;
    const isManagerOrAdmin = user.role === Role.DESIGNER_MANAGER || this.isAdminLike(user.role);

    if (!isOwnerSales && !isManagerOrAdmin) {
      throw new ForbiddenException(
        'No tienes permiso para enviar esta solicitud a modificación',
      );
    }

    // Desde 19/dic/2026 tambien se puede devolver desde "Aprobados" (el
    // cliente pide cambios despues de aprobar), con los mismos permisos.
    // Una archivada ("Marcar como hecho") es historico cerrado.
    const wasApproved = request.column.isApproved;
    if (!request.column.isFinal && !wasApproved) {
      throw new BadRequestException(
        'Solo se puede enviar a "Modificación" desde "Boceto terminado" o "Aprobados"',
      );
    }
    if (request.archivedAt) {
      throw new BadRequestException(
        'No se puede enviar a "Modificación" una solicitud ya archivada',
      );
    }

    const modificationColumn = request.board.columns.find((c) => c.isModification);
    if (!modificationColumn) {
      throw new BadRequestException(
        'El tablero no tiene una columna de "Modificación" configurada',
      );
    }

    const holidaySet = await this.businessDaysService.loadHolidaySet();
    const now = new Date();
    const slaBusinessDays = modificationColumn.modificationSlaBusinessDays ?? 1;
    const dueAt = this.businessDaysService.computeBusinessDueAt(
      now,
      slaBusinessDays,
      holidaySet,
      { cutoffHour: request.board.slaCutoffHour },
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.designRequest.update({
        where: { id: request.id },
        data: {
          columnId: modificationColumn.id,
          slaBusinessDays,
          dueAt,
          sentToModificationAt: now,
          // Se reinicia para que el cron de SLA (Submódulo 1) pueda volver
          // a aplicar BOCETOS_ATRASADOS bajo el nuevo plazo si corresponde.
          overdueLabelAppliedAt: null,
          // Fix: la tarjeta sale de "Terminado" -- si no se limpia,
          // completedAt queda con la fecha de la primera vez que llego a
          // "Terminado" y el filtro por mes / los reportes (que leen
          // completedAt) la siguen contando como terminada en ese mes
          // mientras esta dando vueltas en Modificacion/En revision.
          // move() ya vuelve a setear completedAt = now cuando la tarjeta
          // reingresa a "Terminado", asi que limpiarlo aca no pierde nada.
          completedAt: null,
          // Deja de contar como aprobada en reportes y ROI (todos leen
          // approvedAt) hasta que se vuelva a aprobar: asi cuenta una sola
          // vez, en el mes en que se termina de nuevo.
          approvedAt: null,
          approvedViaLabel: false,
        },
      });

      if (wasApproved) {
        // La version y las categorias aceptadas eran de la aprobacion que
        // se deshace: hay que volver a elegirlas al aprobar el boceto nuevo.
        await tx.designRequestAttachment.updateMany({
          where: {
            isApprovedVersion: true,
            OR: [
              { designRequestId: request.id },
              { comment: { designRequestId: request.id } },
            ],
          },
          data: { isApprovedVersion: false },
        });
        await tx.designRequestCategoryAssignment.updateMany({
          where: { designRequestId: request.id, approved: false },
          data: { approved: true },
        });
      }

      await tx.designRequestStatusEvent.create({
        data: {
          designRequestId: request.id,
          fromColumnId: request.column.id,
          toColumnId: modificationColumn.id,
          direction: 'SENT_TO_MODIFICATION',
          changedByUserId: user.userId,
        },
      });

      return result;
    });

    // Pedido explicito del usuario, 27/oct/2026: si el boceto ya habia
    // sido reenviado al lead (BOCETO_ENVIADO) y el lead pide cambios, el
    // boceto vuelve a estar "en proceso" -- sin esto, la etiqueta se
    // quedaba en BOCETO_ENVIADO para siempre aunque el boceto ya no
    // estuviera enviado de verdad (riesgo real: una automatizacion de
    // mensajes atada a esa etiqueta, ver LabelMessageRule, podia
    // disparar por error). applyBocetoStageLabel() desactiva
    // BOCETO_ENVIADO al reactivar BOCETO_EN_PROCESO.
    await this.applyBocetoStageLabel(
      request.accountId,
      request.leadId,
      SYSTEM_LABEL_CODES.BOCETO_EN_PROCESO,
      user.userId,
    );

    // ADR-004 Submódulo 6: alerta al diseñador asignado cuando su tarjeta
    // vuelve a "Modificación". Reescrito para publicar el evento de
    // dominio (ver events/design-board.events.ts) en vez de crear la
    // AppNotification aca mismo -- DesignRequestNotificationsListener
    // decide el destinatario (hoy: recipientUserId = assignedUserId).
    this.eventEmitter.emit(
      DESIGN_REQUEST_EVENTS.SENT_TO_MODIFICATION,
      new DesignRequestSentToModificationEvent(
        request.id,
        request.accountId,
        request.leadId,
        request.assignedUserId,
        now,
      ),
    );

    await this.emitDesignBoardEvent('design_request.moved', request, {
      toColumnId: modificationColumn.id,
    });

    return updated;
  }

  // -------------------------------------------------------------
  // Comentarios
  // -------------------------------------------------------------

  async addComment(user: AuthUser, id: string, dto: AddDesignRequestCommentDto) {
    const request = await this.findOrThrow(id);
    this.assertCanView(user, request);

    // Pedido explicito del usuario, 31/oct/2026: permitir comentar
    // adjuntando SOLO archivos, sin escribir texto -- el DTO ya dejo
    // `body` opcional; aca es donde se exige que venga al menos uno de
    // los dos (body con contenido real, o attachments), para no crear
    // comentarios completamente vacios.
    const trimmedBody = dto.body?.trim() ?? '';
    if (!trimmedBody && !dto.attachments?.length) {
      throw new BadRequestException(
        'El comentario necesita texto o al menos un adjunto.',
      );
    }

    // ADR-004 Submódulo 3: adjuntos dentro del comentario (mismo shape que
    // los adjuntos de la solicitud -- FROM_CHAT referencia un Message ya
    // existente, UPLOADED trae metadata de un archivo ya subido). Ver
    // buildAttachmentsCreateInput() para por que FROM_CHAT necesita
    // resolver el Message, no solo guardar el id.
    const attachmentsCreateInput = await this.buildAttachmentsCreateInput(
      request.leadId,
      dto.attachments,
      user.userId,
    );

    const comment = await this.prisma.designRequestComment.create({
      data: {
        designRequestId: request.id,
        authorUserId: user.userId,
        body: trimmedBody,
        attachments: attachmentsCreateInput
          ? { create: attachmentsCreateInput }
          : undefined,
      },
      include: { attachments: true },
    });

    // ADR-004 Submódulo 6 + §9.8: avisa "a la otra parte" -- si comenta la
    // comercial, al diseñador asignado; si comenta el diseñador o el
    // manager, a la comercial creadora. assertCanView() ya garantiza que
    // solo puede comentar la SALES dueña, el DESIGNER asignado, o
    // MANAGER/ADMIN. Reescrito para publicar el evento de dominio en vez
    // de decidir el destinatario aca -- DesignRequestNotificationsListener
    // (src/modules/notifications/listeners) es el UNICO lugar que aplica
    // esa regla ahora, con el campo AppNotification.recipientUserId.
    this.eventEmitter.emit(
      DESIGN_REQUEST_EVENTS.COMMENTED,
      new DesignRequestCommentedEvent(
        request.id,
        comment.id,
        request.accountId,
        request.leadId,
        user.userId,
        user.role,
        request.createdByUserId,
        request.assignedUserId,
      ),
    );

    await this.emitDesignBoardEvent('design_request.commented', request, {
      commentId: comment.id,
    });

    return comment;
  }

  // Solo el autor puede editar su propio comentario; nadie mas (ni ADMIN /
  // DESIGNER_MANAGER) puede reescribir palabras de otra persona -- eso es
  // distinto a moderar (borrar), que si se permite mas abajo.
  async editComment(
    user: AuthUser,
    id: string,
    commentId: string,
    dto: EditDesignRequestCommentDto,
  ) {
    const request = await this.findOrThrow(id);
    this.assertCanView(user, request);

    const comment = await this.prisma.designRequestComment.findFirst({
      where: { id: commentId, designRequestId: request.id },
    });
    if (!comment) throw new NotFoundException('Comentario no encontrado');

    if (comment.authorUserId !== user.userId) {
      throw new ForbiddenException('Solo puedes editar tus propios comentarios');
    }

    const updated = await this.prisma.designRequestComment.update({
      where: { id: comment.id },
      data: { body: dto.body, editedAt: new Date() },
      include: { attachments: true },
    });

    await this.emitDesignBoardEvent('design_request.updated', request, {
      commentId: comment.id,
    });

    return updated;
  }

  // El autor puede borrar su propio comentario; ADMIN/DESIGNER_MANAGER
  // pueden borrar cualquiera (moderacion), igual que ya pueden ver/operar
  // sobre cualquier solicitud del tablero (ADR-004 SS5).
  async deleteComment(user: AuthUser, id: string, commentId: string) {
    const request = await this.findOrThrow(id);
    this.assertCanView(user, request);

    const comment = await this.prisma.designRequestComment.findFirst({
      where: { id: commentId, designRequestId: request.id },
    });
    if (!comment) throw new NotFoundException('Comentario no encontrado');

    const isAuthor = comment.authorUserId === user.userId;
    const isModerator =
      this.isAdminLike(user.role) || user.role === Role.DESIGNER_MANAGER;
    if (!isAuthor && !isModerator) {
      throw new ForbiddenException('Solo puedes eliminar tus propios comentarios');
    }

    // onDelete: Cascade en DesignRequestAttachment.commentId se lleva
    // tambien los adjuntos colgados de este comentario (Submodulo 3).
    await this.prisma.designRequestComment.delete({ where: { id: comment.id } });

    await this.emitDesignBoardEvent('design_request.updated', request, {
      commentId: comment.id,
      deleted: true,
    });

    return { id: comment.id };
  }

  // -------------------------------------------------------------
  // Adjuntos: eliminar (Submodulo 3)
  // -------------------------------------------------------------

  // Un adjunto puede colgar directo de la solicitud o de uno de sus
  // comentarios (ver nota en el schema) -- se busca en ambos lugares.
  private async findAttachmentInRequest(requestId: string, attachmentId: string) {
    const attachment = await this.prisma.designRequestAttachment.findFirst({
      where: {
        id: attachmentId,
        OR: [{ designRequestId: requestId }, { comment: { designRequestId: requestId } }],
      },
    });
    if (!attachment) throw new NotFoundException('Adjunto no encontrado');
    return attachment;
  }

  // Quien lo subio puede quitarlo, y ADMIN/DESIGNER_MANAGER pueden quitar
  // cualquier adjunto (moderacion). Esto no borra nada en el chat de
  // WhatsApp original si el adjunto vino de ahi (FROM_CHAT) -- solo quita
  // la referencia dentro del tablero de bocetos.
  async deleteAttachment(user: AuthUser, id: string, attachmentId: string) {
    const request = await this.findOrThrow(id);
    this.assertCanView(user, request);

    const attachment = await this.findAttachmentInRequest(request.id, attachmentId);

    const isUploader = attachment.uploadedByUserId === user.userId;
    const isModerator =
      this.isAdminLike(user.role) || user.role === Role.DESIGNER_MANAGER;
    if (!isUploader && !isModerator) {
      throw new ForbiddenException('No puedes eliminar este adjunto');
    }

    await this.prisma.designRequestAttachment.delete({ where: { id: attachment.id } });

    await this.emitDesignBoardEvent('design_request.updated', request, {
      attachmentId: attachment.id,
      deleted: true,
    });

    return { id: attachment.id };
  }

  // -------------------------------------------------------------
  // Aprobar (Terminado -> Aprobados)
  // -------------------------------------------------------------

  async approve(
    user: AuthUser,
    id: string,
    approvedAttachmentIds?: string[],
    rejectedCategoryIds?: string[],
  ) {
    const request = await this.findOrThrow(id);

    // Pedido explicito del usuario, 05/nov/2026: aprobar es exclusivo de
    // la comercial dueña de la solicitud (o ADMIN) -- el Jefe de Diseño
    // (DESIGNER_MANAGER) ya NO puede aprobar, antes podia hacerlo igual
    // que ADMIN/SALES propietaria. Su rol en el flujo termina en mover la
    // tarjeta a "Terminado"; de ahí en más la decisión de aprobar es de
    // la comercial, únicamente desde aca (el botón "Aprobar" de la
    // solicitud) -- desde 16/nov/2026 ya no existe un camino alternativo
    // por etiqueta (ver nota al final de este archivo).
    const isOwnerSales = this.isSalesLike(user.role) && request.createdByUserId === user.userId;
    const isAdmin = this.isAdminLike(user.role);

    if (!isOwnerSales && !isAdmin) {
      throw new ForbiddenException('No puedes aprobar esta solicitud');
    }

    if (!request.column.isFinal) {
      throw new BadRequestException(
        'Solo se puede aprobar una solicitud que esté en "Boceto terminado"',
      );
    }

    const approvedColumn = request.board.columns.find((c) => c.isApproved);
    if (!approvedColumn) {
      throw new BadRequestException(
        'El tablero no tiene una columna de aprobados configurada',
      );
    }

    // Pedido explicito del usuario, 28/oct/2026: el momento natural para
    // que la comercial diga "estos son los archivos que aprobo el
    // cliente" es justo al aprobar -- opcional, tambien se puede marcar
    // antes desde el detalle (ver markApprovedVersionAttachment()). Se
    // valida que los ids mandados sean adjuntos reales de ESTA solicitud
    // antes de tocar nada.
    // Pedido explicito del usuario, 21/nov/2026: el cliente puede aprobar
    // la solicitud pero rechazar alguna de sus categorias en particular
    // (ej. "cajas" en una solicitud de envio/vasos/bolsas/cajas) -- por
    // defecto TODAS quedan aprobadas, aca solo llegan las rechazadas.
    // Se valida que pertenezcan a esta solicitud antes de tocar nada,
    // mismo criterio que approvedAttachmentIds.
    const rejectedIds = [...new Set(rejectedCategoryIds ?? [])];
    if (rejectedIds.length > 0) {
      const requestCategoryIds = new Set(request.categories.map((a) => a.categoryId));
      const invalidRejected = rejectedIds.filter((cid) => !requestCategoryIds.has(cid));
      if (invalidRejected.length > 0) {
        throw new BadRequestException(
          'Alguna de las categorías indicadas como no aprobadas no pertenece a esta solicitud',
        );
      }
    }

    const ids = [...new Set(approvedAttachmentIds ?? [])];
    if (ids.length > 0) {
      const matching = await this.prisma.designRequestAttachment.findMany({
        where: {
          id: { in: ids },
          OR: [{ designRequestId: request.id }, { comment: { designRequestId: request.id } }],
        },
        select: { id: true },
      });

      if (matching.length !== ids.length) {
        throw new BadRequestException(
          'Alguno de los adjuntos indicados como versión aprobada no pertenece a esta solicitud',
        );
      }
    }

    // Pedido explicito del usuario, 16/nov/2026: no se puede aprobar sin
    // haber seleccionado antes cual version es la aprobada por el
    // cliente. Si este mismo llamado ya viene con approvedAttachmentIds
    // (ids.length > 0) alcanza -- se van a marcar mas abajo, dentro de la
    // misma transaccion; si no, tiene que haber quedado marcado algo de
    // antes (via markApprovedVersionAttachment(), el boton-estrella del
    // detalle). Este es, ademas, el ÚNICO camino para aprobar desde
    // 16/nov/2026 -- la aprobación automática por etiqueta desde el chat
    // (approveByLabel()) fue eliminada ese mismo día.
    if (ids.length === 0) {
      const hasApprovedVersion = await this.prisma.designRequestAttachment.count({
        where: {
          isApprovedVersion: true,
          OR: [{ designRequestId: request.id }, { comment: { designRequestId: request.id } }],
        },
      });
      if (hasApprovedVersion === 0) {
        throw new BadRequestException(
          'Debes marcar al menos un adjunto como "versión aprobada" antes de aprobar esta solicitud',
        );
      }
    }

    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.designRequest.update({
        where: { id: request.id },
        data: { columnId: approvedColumn.id, approvedAt: now },
      });

      await tx.designRequestStatusEvent.create({
        data: {
          designRequestId: request.id,
          fromColumnId: request.column.id,
          toColumnId: approvedColumn.id,
          direction: 'FORWARD',
          changedByUserId: user.userId,
        },
      });

      if (ids.length > 0) {
        // Marca los indicados y, a proposito, desmarca cualquier otro
        // adjunto de esta solicitud que hubiera quedado marcado antes
        // (p.ej. de un intento previo) -- la seleccion de este approve()
        // es la que manda.
        await tx.designRequestAttachment.updateMany({
          where: {
            isApprovedVersion: true,
            OR: [{ designRequestId: request.id }, { comment: { designRequestId: request.id } }],
          },
          data: { isApprovedVersion: false },
        });
        await tx.designRequestAttachment.updateMany({
          where: { id: { in: ids } },
          data: { isApprovedVersion: true },
        });
      }

      // Pedido explicito del usuario, 21/nov/2026: re-escribe el estado
      // `approved` de CADA categoria de la solicitud en esta misma
      // aprobacion (no solo las rechazadas) -- asi, si la tarjeta vuelve
      // a "Modificacion" y se re-aprueba despues, la decision de esta
      // llamada manda y no quedan rechazos de un intento anterior
      // pegados por error (mismo criterio que ya usaba approvedAttachmentIds
      // arriba).
      if (request.categories.length > 0) {
        const rejectedSet = new Set(rejectedIds);
        await Promise.all(
          request.categories.map((assignment) =>
            tx.designRequestCategoryAssignment.update({
              where: { id: assignment.id },
              data: { approved: !rejectedSet.has(assignment.categoryId) },
            }),
          ),
        );
      }

      return result;
    });

    // Pedido explicito del usuario, 23/oct/2026: al aprobar desde el
    // tablero (este boton), el lead debia dejar de mostrar "Boceto en
    // proceso"/"Boceto enviado" -- antes solo pasaba al aprobar
    // automaticamente por etiqueta (approveByLabel()). Usa
    // applyBocetoStageLabel() (27/oct/2026) para que BOCETO_APROBADO
    // realmente DESACTIVE las otras etiquetas de estado (setLabel por si
    // solo no lo hacia, ver nota junto a BOCETO_STAGE_LABELS).
    await this.applyBocetoStageLabel(
      request.accountId,
      request.leadId,
      SYSTEM_LABEL_CODES.BOCETO_APROBADO,
      user.userId,
    );

    this.eventEmitter.emit(
      DESIGN_REQUEST_EVENTS.APPROVED,
      new DesignRequestApprovedEvent(
        request.id,
        request.accountId,
        request.leadId,
        request.assignedUserId,
        now,
      ),
    );

    await this.emitDesignBoardEvent('design_request.moved', request, {
      toColumnId: approvedColumn.id,
    });

    return updated;
  }

  // -------------------------------------------------------------
  // Reenviar un adjunto (normalmente el boceto terminado) al lead por
  // WhatsApp, reusando el envío de medios ya implementado en OutboundService
  // (POST /outbound/media) en vez de construir un pipeline nuevo.
  // -------------------------------------------------------------

  async forwardAttachment(user: AuthUser, id: string, attachmentId: string) {
    const request = await this.findOrThrow(id);

    const isOwnerSales =
      this.isSalesLike(user.role) && request.createdByUserId === user.userId;
    const isAdmin = this.isAdminLike(user.role);

    if (!isOwnerSales && !isAdmin) {
      throw new ForbiddenException(
        'No puedes reenviar adjuntos de esta solicitud',
      );
    }

    // Los adjuntos que la propia comercial sube al crear la solicitud (o
    // luego, directo sobre la tarjeta) son material de ENTRADA para el
    // diseñador -- nunca lo que se reenvia al lead. Lo que se reenvia es el
    // boceto ya terminado, que el diseñador deja en un COMENTARIO al pasar
    // la tarjeta a "Terminado" -- por eso este lookup, igual que
    // findAttachmentInRequest(), busca tanto en designRequestId como dentro
    // de un comentario de esta misma solicitud.
    const attachment = await this.prisma.designRequestAttachment.findFirst({
      where: {
        id: attachmentId,
        OR: [{ designRequestId: request.id }, { comment: { designRequestId: request.id } }],
      },
    });

    if (!attachment) {
      throw new NotFoundException('Adjunto no encontrado');
    }

    if (!attachment.mediaUrl) {
      throw new BadRequestException(
        'Este adjunto no tiene un archivo asociado para reenviar',
      );
    }

    const mediaType = this.mapMimeTypeToOutboundMediaType(
      attachment.mimeType,
    );

    // WhatsApp solo permite mensajes libres (imagen/documento sueltos)
    // mientras la ventana de servicio al cliente de 24h esta abierta. Si ya
    // se cerro, la unica forma de reenviar es via plantilla aprobada -- acá
    // detectamos eso de antemano (en vez de dejar que YCloud/ChatPolicy
    // tire un 400) y elegimos automaticamente la plantilla generica de
    // "boceto terminado" que corresponda segun el tipo de archivo (jpg vs
    // pdf), inyectando el archivo real de esta solicitud como media del
    // header en ese envio puntual.
    const policy = await this.chatPolicyService.getPolicy(
      request.accountId,
      request.leadId,
    );

    // 16/dic/2026: retrasos de hasta 5 min en el reenvio. Enviando solo el
    // link, Meta tiene que venir a descargar el archivo de nuestro servidor
    // y a veces tarda minutos en hacerlo (comprobado en el log del proxy:
    // YCloud acepta al instante, Meta descarga ~3 min despues y marca
    // "sent" 2 s mas tarde). Subiendo antes el archivo a WhatsApp y
    // enviando su id, Meta ya lo tiene. Si la subida falla, null y se
    // envia por link como antes: el reenvio nunca se rompe por esto.
    const providerMediaId = await this.prepareProviderMediaId(
      request.accountId,
      attachment,
    );

    const sent = policy.isCustomerWindowOpen
      ? await this.outboundService.sendMediaMessage({
          accountId: request.accountId,
          leadId: request.leadId,
          clientRequestId: await this.nextForwardRequestId(
            request,
            `${FORWARD_MEDIA_PREFIX}${attachment.id}`,
          ),
          type: mediaType,
          mediaUrl: attachment.mediaUrl,
          providerMediaId,
          mediaStorageKey: attachment.mediaStorageKey ?? null,
          mediaSizeBytes: attachment.sizeBytes ?? null,
          caption: null,
          fileName: attachment.fileName ?? null,
        })
      : await this.forwardAttachmentViaTemplate(
          request,
          attachment,
          mediaType,
          providerMediaId,
        );

    await this.prisma.designRequestAttachment.update({
      where: { id: attachment.id },
      data: { forwardedToLeadAt: new Date() },
    });

    // Pedido explicito del usuario, 27/oct/2026: al reenviar el boceto
    // terminado al lead, pasa a mostrar "Boceto enviado" en vez de
    // "Boceto en proceso" -- solo mientras la tarjeta sigue en
    // "Terminado" (si ya esta en "Aprobados", un reenvio posterior no
    // debe pisar BOCETO_APROBADO). applyBocetoStageLabel() se encarga de
    // desactivar BOCETO_EN_PROCESO (y, defensivamente, BOCETO_APROBADO
    // si estuviera activo) y de no tumbar el reenvio si la etiqueta
    // personalizada "Boceto enviado" todavia no se creo (ver nota junto
    // a BOCETO_STAGE_LABELS en el constructor) -- el mensaje de WhatsApp
    // ya se mando con exito de todas formas.
    if (request.column.isFinal) {
      await this.applyBocetoStageLabel(
        request.accountId,
        request.leadId,
        'BOCETO_ENVIADO',
        user.userId,
      );
    }

    return sent;
  }

  // -------------------------------------------------------------
  // Marcar/desmarcar "version aprobada" (pedido explicito del usuario,
  // 28/oct/2026): dentro de una misma solicitud se pueden subir varios
  // archivos a lo largo de la conversacion (adjuntos de la tarjeta +
  // adjuntos de comentarios de revision), y solo la comercial sabe cual
  // de todos esos es el que el cliente dio por bueno -- por eso es un
  // marcado EXPLICITO (nunca inferido: "el ultimo adjunto", "el que esta
  // en el comentario mas reciente", etc. pueden no ser el correcto). El
  // Jefe de Diseño lo usa solo para FILTRAR la vista (ver
  // getRequestDetail(), que sigue devolviendo todos los adjuntos tal
  // cual, con este flag incluido) -- no cambia nada del flujo de
  // aprobacion/archivado en si.
  //
  // Mismo criterio de permisos que forwardAttachment(): solo la comercial
  // propietaria de la solicitud (o ADMIN) puede decidir esto, nunca el
  // Jefe de Diseño -- el no estuvo en la conversacion con el cliente.
  // Se puede marcar mas de un adjunto (p.ej. frontal y trasero de un
  // mismo diseño) llamando esto una vez por cada uno.
  async markApprovedVersionAttachment(
    user: AuthUser,
    id: string,
    attachmentId: string,
    approved: boolean,
  ) {
    const request = await this.findOrThrow(id);

    const isOwnerSales =
      this.isSalesLike(user.role) && request.createdByUserId === user.userId;
    const isAdmin = this.isAdminLike(user.role);

    if (!isOwnerSales && !isAdmin) {
      throw new ForbiddenException(
        'Solo la comercial que creó la solicitud (o un administrador) puede marcar qué archivo aprobó el cliente',
      );
    }

    // Mismo lookup que forwardAttachment(): el archivo aprobado puede
    // colgar directo de la tarjeta o de un comentario de revision.
    const attachment = await this.prisma.designRequestAttachment.findFirst({
      where: {
        id: attachmentId,
        OR: [{ designRequestId: request.id }, { comment: { designRequestId: request.id } }],
      },
    });

    if (!attachment) {
      throw new NotFoundException('Adjunto no encontrado');
    }

    const updated = await this.prisma.designRequestAttachment.update({
      where: { id: attachment.id },
      data: { isApprovedVersion: approved },
    });

    await this.emitDesignBoardEvent('design_request.updated', request);

    return updated;
  }

  // -------------------------------------------------------------
  // Fallback de "Reenviar al lead" cuando la ventana de 24h esta cerrada:
  // selecciona entre las dos plantillas genericas de boceto (una con header
  // IMAGE para el jpg, otra con header DOCUMENT para el pdf) segun el mime
  // type del adjunto, y la envia inyectando el archivo real de esta
  // solicitud como override del media del header (ver
  // resolveTemplateComponentsForSend en OutboundService), en vez del
  // ejemplo generico que Meta guarda al aprobar la plantilla.
  //
  // Nombres fijos ya registrados/aprobados en Meta/YCloud para esta cuenta.
  // Si en el futuro cambian o hay que soportar mas de una cuenta con
  // nombres distintos, mover esto a configuracion.
  // -------------------------------------------------------------
  // "boceto_jpg" quedo bloqueada por Meta: en algunos WABA, Meta le
  // asocio categoria MARKETING en algun momento (aunque ya no quede nada
  // vivo con ese nombre+idioma ahi) y no deja volver a crearla como
  // UTILITY -- ver conversacion con el equipo del 01/oct/2026. Se creo
  // "boceto_jpg2" desde cero como UTILITY para evitar ese bloqueo
  // historico; "boceto_pdf" no tuvo el mismo problema y se deja igual.
  private static readonly BOCETO_TEMPLATE_NAMES: Record<
    'image' | 'document',
    string
  > = {
    image: 'boceto_jpg2',
    document: 'boceto_pdf',
  };

  private async forwardAttachmentViaTemplate(
    request: { accountId: string; leadId: string },
    attachment: {
      id: string;
      mediaUrl: string | null;
      fileName: string | null;
    },
    mediaType: 'image' | 'audio' | 'video' | 'document',
    providerMediaId: string | null = null,
  ) {
    if (mediaType !== 'image' && mediaType !== 'document') {
      throw new BadRequestException(
        'La ventana de 24 horas de WhatsApp esta cerrada y este tipo de archivo no tiene una plantilla de reenvio configurada (solo imagen o documento/pdf).',
      );
    }

    const templateName =
      DesignBoardService.BOCETO_TEMPLATE_NAMES[mediaType];

    if (!attachment.mediaUrl) {
      throw new BadRequestException(
        'Este adjunto no tiene un archivo asociado para reenviar',
      );
    }

    // No pasamos languageCode: sendTemplateMessage ya resuelve el idioma
    // como en el resto del sistema (lead.preferredLanguage, con 'es_ES'
    // como ultimo fallback), asi que la plantilla sigue el idioma del
    // lead igual que cualquier otro envio.
    return this.outboundService.sendTemplateMessage({
      accountId: request.accountId,
      leadId: request.leadId,
      clientRequestId: await this.nextForwardRequestId(
        request,
        `${FORWARD_TEMPLATE_PREFIX}${attachment.id}`,
      ),
      templateName,
      headerMediaOverride: {
        url: attachment.mediaUrl,
        fileName: attachment.fileName ?? null,
        providerMediaId,
      },
    });
  }

  // -------------------------------------------------------------
  // Navegacion lead -> boceto (pedido explicito del usuario, 30/oct/2026):
  // desde el chat de un lead, la comercial quiere ir directo al ULTIMO
  // boceto que pidio para ese lead -- no un desplegable con todo el
  // historico (puede tener muchos bocetos viejos). Devuelve solo el id
  // (el mas reciente por createdAt) respetando la misma visibilidad que
  // el resto del modulo (visibilityWhere) -- SALES solo encuentra algo
  // aca si el boceto es suyo; null si el lead no tiene ninguno visible
  // para este usuario. El frontend abre el detalle completo con el id
  // (mismo patron que el deep-link ?requestId=... del tablero), asi que
  // no hace falta decorar/formatear nada aca.
  async getLatestRequestIdForLead(
    user: AuthUser,
    leadId: string,
  ): Promise<{ id: string | null }> {
    const request = await this.prisma.designRequest.findFirst({
      where: {
        deletedAt: null,
        leadId,
        // AND en vez de spread directo de visibilityWhere()+column: a
        // proposito -- visibilityWhere() ya devuelve su propia clave
        // `column` (el OR de columnas visibles por rol para
        // DESIGNER_MANAGER/ADMIN sin filtro); si aqui se agregara otra
        // clave `column` al mismo nivel, la segunda pisaria a la primera
        // en vez de combinarse (son el mismo key en el objeto literal).
        AND: [
          this.visibilityWhere(user),
          // Pedido explicito del usuario, 26/nov/2026: SALES no puede
          // abrir el detalle de un boceto en "En revision" (ver
          // getRequestDetail) -- no tendria sentido que este atajo la
          // mandara justo a una que despues el backend le va a rechazar.
          // Se omite directamente de "ultimo boceto" para ese rol, sin
          // tocar nada para DESIGNER/DESIGNER_MANAGER/ADMIN.
          ...(this.isSalesLike(user.role) ? [{ column: { isInReview: false } }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return { id: request?.id ?? null };
  }

  // -------------------------------------------------------------
  // Buscador de archivo historico (pedido explicito del usuario,
  // 28/oct/2026): a proposito NO reutiliza listRequests()/
  // ListDesignRequestsQueryDto -- ese filtro esta pensado para el tablero
  // del dia a dia (mes actual por defecto, sin paginacion porque siempre
  // queda acotado a un mes) y mezclar ahi la semantica de "sin limite de
  // fecha salvo que se pida" habria sido fragil para los dos casos. Este
  // buscador es su propia vista, oculta por defecto en el frontend
  // (pantalla aparte, no una pestaña del tablero) y con paginacion real
  // porque puede acumular años de solicitudes archivadas.
  async searchArchive(user: AuthUser, query: SearchArchivedDesignRequestsQueryDto) {
    // 15/dic/2026: abierto a todos los roles del modulo; SALES solo ve
    // los suyos (ver archiveScopeWhere). Antes era exclusivo de
    // DESIGNER_MANAGER/ADMIN.
    const scope = this.archiveScopeWhere(user);
    if (!scope) {
      throw new ForbiddenException('No tienes acceso al archivo de bocetos');
    }

    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? Math.min(query.limit, 100) : 25;

    const where: Prisma.DesignRequestWhereInput = {
      deletedAt: null,
      archivedAt: { not: null },
      ...(query.requestType ? { requestType: query.requestType } : {}),
      ...(query.createdByUserId ? { createdByUserId: query.createdByUserId } : {}),
      ...(query.assignedUserId ? { assignedUserId: query.assignedUserId } : {}),
      ...(query.country ? { country: query.country } : {}),
      ...(query.categoryId
        ? { categories: { some: { categoryId: query.categoryId } } }
        : {}),
      ...(query.search?.trim()
        ? {
            OR: [
              { title: { contains: query.search.trim(), mode: 'insensitive' } },
              { instructions: { contains: query.search.trim(), mode: 'insensitive' } },
            ],
          }
        : {}),
      // Va al final para que el filtro de comercial de la query no pueda
      // saltarse el alcance de SALES.
      ...scope,
    };

    // Rango de fechas opcional sobre archivedAt (cuando se marco "hecho")
    // -- si no se manda ninguno de los dos, se queda el `{ not: null }`
    // de arriba: sin limite de fecha, que es justo el punto de este
    // buscador frente al tablero normal.
    if (query.dateFrom || query.dateTo) {
      where.archivedAt = {
        ...(query.dateFrom ? { gte: new Date(`${query.dateFrom}T00:00:00.000Z`) } : {}),
        ...(query.dateTo ? { lte: new Date(`${query.dateTo}T23:59:59.999Z`) } : {}),
      };
    }

    const [total, requests] = await this.prisma.$transaction([
      this.prisma.designRequest.count({ where }),
      this.prisma.designRequest.findMany({
        where,
        orderBy: { archivedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          column: true,
          attachments: true,
          // Pedido explicito del usuario, 28/oct/2026: la "version
          // aprobada" puede estar marcada en un adjunto de la tarjeta O en
          // uno de comentarios (ver markApprovedVersionAttachment) -- sin
          // esto, el buscador historico dejaria fuera justo el caso mas
          // comun (el diseñador deja el boceto final en un comentario al
          // pasar a "Terminado"). Solo se trae `attachments`, no el resto
          // del comentario (autor/body), para no inflar de mas esta
          // respuesta paginada.
          comments: { select: { attachments: true } },
          categories: { include: { category: true } },
          lead: {
            select: {
              id: true,
              name: true,
              manualName: true,
              ycloudNickname: true,
              whatsappContactName: true,
              whatsappProfileName: true,
              phoneE164: true,
              accountId: true,
            },
          },
        },
      }),
    ]);

    const userDisplayMap = await this.loadUserDisplayMap(
      requests.flatMap((r) => [
        r.createdByUserId,
        r.assignedUserId,
        r.archivedByUserId,
      ]),
    );

    const items = requests.map((request) => ({
      ...request,
      lead: request.lead ? withLeadDisplayName(request.lead) : null,
      createdByUser: userDisplayMap.get(request.createdByUserId) ?? null,
      assignedUser: request.assignedUserId
        ? userDisplayMap.get(request.assignedUserId) ?? null
        : null,
      archivedByUser: request.archivedByUserId
        ? userDisplayMap.get(request.archivedByUserId) ?? null
        : null,
      categories: request.categories.map((assignment) => ({ ...assignment.category, approved: assignment.approved })),
      // Atajo para el frontend: todos los adjuntos marcados como "version
      // aprobada" (tarjeta + comentarios), ya aplanados -- evita que cada
      // pantalla que consuma este buscador tenga que repetir la logica de
      // recorrer tarjeta+comentarios (ver approvedVersionAttachments en
      // design-request-detail-dialog.tsx, que hace lo mismo del lado del
      // detalle completo).
      approvedVersionAttachments: [
        ...request.attachments.filter((att) => att.isApprovedVersion),
        ...request.comments.flatMap((c) =>
          c.attachments.filter((att) => att.isApprovedVersion),
        ),
      ],
    }));

    return { items, total, page, limit };
  }

  // -------------------------------------------------------------
  // Buscador GLOBAL de bocetos (pedido explicito del usuario, 24/nov/2026)
  // -------------------------------------------------------------

  // Tope fijo de resultados: este metodo alimenta un dropdown mientras se
  // escribe, no una pantalla de listado -- sin paginacion a proposito
  // (ver comentario de QuickSearchDesignRequestsQueryDto). 20 coincide con
  // "unos pocos resultados para elegir y abrir", igual de holgado que el
  // limite por defecto de searchArchive() pero sin exponer pagina alguna.
  private static readonly QUICK_SEARCH_RESULT_LIMIT = 20;

  async quickSearchRequests(user: AuthUser, query: QuickSearchDesignRequestsQueryDto) {
    const search = query.search?.trim();
    if (!search) return [];

    const where: Prisma.DesignRequestWhereInput = {
      deletedAt: null,
      // A proposito SIN `archivedAt: null` ni filtro de mes/fecha: el
      // pedido explicito del usuario fue buscar "por todas las
      // solicitudes que esten en el sistema", a diferencia del filtro de
      // titulo del tablero (listRequests), que solo mira el mes/estado
      // visible ahi. Mismo criterio que searchArchive() en eso, pero sin
      // su restriccion de "solo archivadas".
      OR: [
        { title: { contains: search, mode: 'insensitive' } },
        { instructions: { contains: search, mode: 'insensitive' } },
      ],
      // AND en vez de spread directo de visibilityWhere() -- igual que en
      // getLatestRequestIdForLead(): visibilityWhere() ya devuelve su
      // propia clave `column` (el OR de columnas visibles por rol), asi
      // que agregar aqui otra clave `column` a mano la pisaria en vez de
      // combinarse.
      AND: [
        // Mismas reglas de visibilidad por rol que el tablero
        // (listRequests) -- SALES solo busca entre sus propias
        // solicitudes, DESIGNER solo entre las suyas asignadas,
        // DESIGNER_MANAGER/ADMIN sin restriccion. Sin query aqui: este
        // buscador no admite los filtros adicionales (assignedUserId/
        // unassignedOnly/createdByUserId) del tablero, solo texto libre.
        this.visibilityWhere(user),
        // Pedido explicito del usuario, 26/nov/2026: SALES no puede abrir
        // el detalle de un boceto en "En revision" (ver
        // getRequestDetail), asi que tampoco tiene sentido ofrecerselo
        // como resultado de este buscador -- se excluye directamente para
        // ese rol, sin tocar nada para DESIGNER/DESIGNER_MANAGER/ADMIN.
        ...(this.isSalesLike(user.role) ? [{ column: { isInReview: false } }] : []),
      ],
    };

    const requests = await this.prisma.designRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: DesignBoardService.QUICK_SEARCH_RESULT_LIMIT,
      // Seleccion deliberadamente ligera (sin attachments/comments/SLA):
      // esto es un resultado de busqueda para elegir-y-abrir, el detalle
      // completo se carga aparte al abrir la tarjeta (mismo mecanismo
      // ?requestId= que ya usa el archivo historico).
      select: {
        id: true,
        title: true,
        requestType: true,
        country: true,
        createdAt: true,
        archivedAt: true,
        completedAt: true,
        column: { select: { id: true, name: true, isFinal: true, isApproved: true } },
        lead: {
          select: {
            id: true,
            name: true,
            manualName: true,
            ycloudNickname: true,
            whatsappContactName: true,
            whatsappProfileName: true,
            phoneE164: true,
          },
        },
      },
    });

    return requests.map((request) => ({
      ...request,
      lead: request.lead ? withLeadDisplayName(request.lead) : null,
    }));
  }

  // -------------------------------------------------------------
  // Archivar ("Marcar como hecho" desde Aprobados -- ADR-004 Submódulo 8)
  // -------------------------------------------------------------

  async archive(user: AuthUser, id: string) {
    if (user.role !== Role.DESIGNER_MANAGER && !this.isAdminLike(user.role)) {
      throw new ForbiddenException(
        'Solo el Jefe de Diseño puede archivar solicitudes',
      );
    }

    const request = await this.findOrThrow(id);

    if (!request.column.isApproved) {
      throw new BadRequestException(
        'Solo se puede archivar una solicitud que esté en "Aprobados"',
      );
    }

    if (request.archivedAt) {
      throw new BadRequestException('Esta solicitud ya está archivada');
    }

    const updated = await this.prisma.designRequest.update({
      where: { id: request.id },
      data: { archivedAt: new Date(), archivedByUserId: user.userId },
    });

    await this.emitDesignBoardEvent('design_request.updated', request);

    return updated;
  }

  // -------------------------------------------------------------
  // Pausar / reanudar el plazo (ADR-004 Submódulo 5, §2/§4/§8). Hasta
  // 26/nov/2026 era exclusivo de DESIGNER_MANAGER/ADMIN -- pedido
  // explicito del usuario esa fecha: el DISEÑADOR asignado tambien puede
  // pausar/reanudar su propia solicitud (p.ej. esperando feedback del
  // cliente), sin depender de que el Jefe de Diseño lo haga por el. Se
  // reusa assertCanView() (igual que comentarios/adjuntos) para que un
  // DESIGNER solo pueda pausar/reanudar lo que tiene asignado, nunca
  // solicitudes de otro diseñador -- SALES sigue sin acceso (nunca pudo
  // pausar/reanudar, esto no cambia). No tiene sentido pausar una
  // solicitud que ya salió del flujo activo (Terminado/Aprobados/
  // archivada) -- ahí el semáforo ya está en CLOSED y no hay plazo
  // corriendo.
  // -------------------------------------------------------------

  async pause(user: AuthUser, id: string) {
    if (
      user.role !== Role.DESIGNER_MANAGER &&
      user.role !== Role.DESIGNER &&
      !this.isAdminLike(user.role)
    ) {
      throw new ForbiddenException(
        'Solo el diseñador asignado o el Jefe de Diseño puede pausar el plazo',
      );
    }

    const request = await this.findOrThrow(id);
    this.assertCanView(user, request);

    if (request.completedAt || request.archivedAt) {
      throw new BadRequestException(
        'No se puede pausar una solicitud que ya salió del flujo activo',
      );
    }

    if (request.pausedAt) {
      throw new BadRequestException('Esta solicitud ya está pausada');
    }

    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.designRequest.update({
        where: { id: request.id },
        data: { pausedAt: now, pausedByUserId: user.userId },
      });

      await tx.designRequestStatusEvent.create({
        data: {
          designRequestId: request.id,
          fromColumnId: request.column.id,
          toColumnId: request.column.id,
          direction: 'PAUSED',
          changedByUserId: user.userId,
        },
      });

      return updated;
    }).then(async (updated) => {
      await this.emitDesignBoardEvent('design_request.updated', request);
      return updated;
    });
  }

  async resume(user: AuthUser, id: string) {
    if (
      user.role !== Role.DESIGNER_MANAGER &&
      user.role !== Role.DESIGNER &&
      !this.isAdminLike(user.role)
    ) {
      throw new ForbiddenException(
        'Solo el diseñador asignado o el Jefe de Diseño puede reanudar el plazo',
      );
    }

    const request = await this.findOrThrow(id);
    this.assertCanView(user, request);

    if (!request.pausedAt) {
      throw new BadRequestException('Esta solicitud no está pausada');
    }

    const now = new Date();
    const elapsedMs = now.getTime() - request.pausedAt.getTime();

    // ADR-004 §4, nota de diseño (simplificación deliberada, ver 🔶 §9.7):
    // en vez de recalcular días hábiles parciales, se desplaza dueAt hacia
    // adelante por el tiempo real (en ms) que estuvo pausada.
    const newDueAt = new Date(request.dueAt.getTime() + elapsedMs);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.designRequest.update({
        where: { id: request.id },
        data: {
          pausedAt: null,
          pausedByUserId: null,
          pausedTotalMs: request.pausedTotalMs + BigInt(elapsedMs),
          dueAt: newDueAt,
        },
      });

      await tx.designRequestStatusEvent.create({
        data: {
          designRequestId: request.id,
          fromColumnId: request.column.id,
          toColumnId: request.column.id,
          direction: 'RESUMED',
          changedByUserId: user.userId,
        },
      });

      return updated;
    }).then(async (updated) => {
      await this.emitDesignBoardEvent('design_request.updated', request);
      return updated;
    });
  }

  // -------------------------------------------------------------
  // Reportes y estadísticas (ADR-004 Submódulo 10, §10): solo
  // DESIGNER_MANAGER/ADMIN/SALES_MANAGER. A propósito NO filtra por
  // archivedAt -- el histórico completo cuenta para las métricas,
  // archivado o no (ver §10: "el archivado solo las saca del tablero
  // visual, no de las estadísticas").
  //
  // Pedido explicito del usuario (apuntes de negocio), 20/nov/2026: se
  // elimina la pestaña "Por categoria" como vista separada y se integra
  // todo en "Reportes y estadisticas" via filtros (createdByUserId,
  // categoryId) + un modo de rango personalizado ("range") para poder
  // mirar, por ejemplo, una semana puntual en vez de los 3 meses fijos.
  // -------------------------------------------------------------

  async getReportsSummary(
    user: AuthUser,
    query: {
      dateFrom?: string;
      dateTo?: string;
      createdByUserId?: string;
      categoryId?: string;
      country?: DesignRequestCountry;
      mode?: 'months' | 'range';
    },
  ) {
    // Pedido explicito del usuario, 26/oct/2026: la jefa de ventas
    // (SALES_MANAGER) tambien puede ver este reporte -- mismo criterio
    // que el guard del controller (@Roles en design-board.controller.ts).
    if (
      user.role !== Role.DESIGNER_MANAGER &&
      !this.isAdminLike(user.role) &&
      user.role !== Role.SALES_MANAGER
    ) {
      throw new ForbiddenException(
        'No tenés permiso para ver los reportes',
      );
    }

    // Pedido explicito del usuario, 27/oct/2026: la pestaña "Por
    // diseñador" NO debe ser vista por la jefa de ventas (SALES_MANAGER)
    // -- a diferencia de "Reportes y estadisticas", que si puede ver.
    // Se corta aca (no solo en el frontend) para que el desglose por
    // diseñador ni siquiera viaje en la respuesta de este endpoint.
    const includeByDesigner = user.role !== Role.SALES_MANAGER;
    // Pedido explicito del usuario, 28/oct/2026: mismo criterio de
    // visibilidad que "Por diseñador" -- la jefa de ventas tampoco ve el
    // desglose por categoria. Se ignora tambien el filtro `categoryId`
    // si lo manda (no tiene sentido filtrar por algo que no puede ver).
    const includeByCategory = user.role !== Role.SALES_MANAGER;
    const filters = {
      createdByUserId: query.createdByUserId || undefined,
      categoryId: includeByCategory ? query.categoryId || undefined : undefined,
      // Filtro por pais (14/dic/2026): permite ver, p.ej., las categorias
      // de un pais concreto. SALES_MANAGER tambien lo usa (ve "Por pais").
      country: query.country || undefined,
    };

    // Pedido explicito del usuario, 20/nov/2026: modo "range" -- en vez
    // de los 3 meses fijos, se pide un unico periodo [dateFrom, dateTo]
    // (p.ej. una semana concreta) y se devuelve un solo elemento en
    // `months` con `month: null` para que el frontend lo distinga.
    if (query.mode === 'range') {
      if (!query.dateFrom || !query.dateTo) {
        throw new BadRequestException(
          'Para un rango personalizado hace falta "dateFrom" y "dateTo"',
        );
      }
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(query.dateFrom) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(query.dateTo)
      ) {
        throw new BadRequestException(
          'Formato de fecha inválido, usá YYYY-MM-DD',
        );
      }
      const start = new Date(`${query.dateFrom}T00:00:00.000Z`);
      // "Hasta" es inclusive para quien lo usa desde la UI -- el rango
      // real que se consulta es [dateFrom, dateTo + 1 dia).
      const end = new Date(
        new Date(`${query.dateTo}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000,
      );
      if (start >= end) {
        throw new BadRequestException('"dateFrom" debe ser anterior a "dateTo"');
      }
      const period = await this.reportPeriodBreakdown(
        { start, end },
        null,
        includeByDesigner,
        includeByCategory,
        filters,
      );
      return { months: [period] };
    }

    // Pedido explicito del usuario, 26/oct/2026: ya no se muestra un
    // numero "global" para el rango elegido -- ahora se muestran los
    // ultimos 3 meses SEPARADOS por mes (terminados/aprobados/tasa, por
    // pais y por comercial, cada uno con su propio desglose mes a mes).
    // El filtro Desde/Hasta se conserva en la UI, pero pasa a decidir
    // HASTA que mes mirar: se toma el mes que contiene la fecha "Hasta"
    // como el mas reciente de los 3 (si no se manda, el mes actual);
    // "Desde" ya no acota el resultado en este modo.
    const endMonthKey = this.resolveEndMonthKey(query.dateTo);
    const monthKeys = this.lastThreeMonthKeys(endMonthKey);

    const months = await Promise.all(
      monthKeys.map((monthKey) =>
        this.monthlyReportBreakdown(monthKey, includeByDesigner, includeByCategory, filters),
      ),
    );

    return { months };
  }

  // "YYYY-MM-DD" -> "YYYY-MM" (el mes que contiene esa fecha); sin fecha,
  // el mes actual en UTC.
  private resolveEndMonthKey(dateTo?: string): string {
    if (dateTo && /^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
      return dateTo.slice(0, 7);
    }
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  // Los 3 meses (incluido endMonthKey) que terminan en endMonthKey,
  // ordenados del mas antiguo al mas reciente -- mismo criterio que ya
  // usaba getMyMonthlyApprovalRate, generalizado para anclar en cualquier
  // mes (no solo "el actual").
  private lastThreeMonthKeys(endMonthKey: string): string[] {
    const [year, month] = endMonthKey.split('-').map(Number);
    const keys: string[] = [];
    for (let offset = 2; offset >= 0; offset -= 1) {
      // UTC Date normaliza meses negativos/fuera de rango automaticamente.
      const shifted = new Date(Date.UTC(year, month - 1 - offset, 1));
      keys.push(
        `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`,
      );
    }
    return keys;
  }

  // Envoltorio de reportPeriodBreakdown() anclado a un mes calendario
  // completo -- es el modo "months" (default) de getReportsSummary().
  private async monthlyReportBreakdown(
    monthKey: string,
    includeByDesigner = true,
    includeByCategory = true,
    filters: { createdByUserId?: string; categoryId?: string; country?: DesignRequestCountry } = {},
  ) {
    const { start, end } = this.monthRange(monthKey);
    return this.reportPeriodBreakdown(
      { start, end },
      monthKey,
      includeByDesigner,
      includeByCategory,
      filters,
    );
  }

  // Desglose de un periodo puntual (mes calendario, o un rango libre en
  // modo "range") para el reporte de managers: totales generales, por
  // pais, por comercial y por categoria (terminados/aprobados/NO
  // aprobados/tasa, cada uno con su propio desglose -- antes "por
  // categoria" solo traia `completedCount`, pedido explicito del usuario
  // 20/nov/2026 de poder cruzar categoria x comercial x aprobado). Misma
  // cohorte que siempre: un boceto cuenta como terminado/aprobado del
  // periodo en que se TERMINO (completedAt), aunque approvedAt caiga
  // despues. `filters.createdByUserId`/`filters.categoryId` acotan TODO
  // el desglose a un comercial y/o categoria puntual cuando se piden.
  private async reportPeriodBreakdown(
    range: { start: Date; end: Date },
    monthKey: string | null,
    includeByDesigner = true,
    includeByCategory = true,
    filters: { createdByUserId?: string; categoryId?: string; country?: DesignRequestCountry } = {},
  ) {
    const baseWhere: Record<string, unknown> = {};
    if (filters.createdByUserId) {
      baseWhere.createdByUserId = filters.createdByUserId;
    }
    if (filters.categoryId) {
      baseWhere.categories = { some: { categoryId: filters.categoryId } };
    }
    if (filters.country) {
      baseWhere.country = filters.country;
    }

    const completedInRange = {
      ...baseWhere,
      completedAt: { gte: range.start, lt: range.end },
    };
    const approvedFromRangeCohort = {
      ...completedInRange,
      approvedAt: { not: null },
    };

    const [
      completedCount,
      approvedCount,
      approvedByCountry,
      completedByCountry,
      completedByCreator,
      approvedByCreator,
      completedByDesignerRequests,
      completedByCategoryRows,
      approvedByCategoryRows,
    ] = await Promise.all([
      this.prisma.designRequest.count({ where: completedInRange }),
      this.prisma.designRequest.count({ where: approvedFromRangeCohort }),
      this.prisma.designRequest.groupBy({
        by: ['country'],
        where: approvedFromRangeCohort,
        _count: { _all: true },
      }),
      // Pedido explicito del usuario, 21/nov/2026: "Por pais" debe mostrar
      // los mismos 4 datos que "Por comercial" (terminados, aprobados, sin
      // aprobar, tasa) -- antes solo traia el conteo de aprobados.
      this.prisma.designRequest.groupBy({
        by: ['country'],
        where: completedInRange,
        _count: { _all: true },
      }),
      this.prisma.designRequest.groupBy({
        by: ['createdByUserId'],
        where: completedInRange,
        _count: { _all: true },
      }),
      this.prisma.designRequest.groupBy({
        by: ['createdByUserId'],
        where: approvedFromRangeCohort,
        _count: { _all: true },
      }),
      // Pedido explicito del usuario, 26/oct/2026: historico de bocetos
      // TERMINADOS por diseñador (assignedUserId), con el nombre de cada
      // solicitud para poder listarlas al hacer click en un diseñador.
      // Misma cohorte "completedInRange" que ya cumple las dos reglas que
      // pidio: si vuelve a Modificacion se le limpia completedAt (deja de
      // contar, ver sendToModification()), y si pasa a Aprobados
      // completedAt NO se toca (sigue contando para este diseñador).
      includeByDesigner
        ? this.prisma.designRequest.findMany({
            where: {
              ...completedInRange,
              // Pedido explicito del usuario, 04/nov/2026: "Por diseñador"
              // solo debe contar bocetos y repeticiones de boceto -- no
              // modificaciones (MOD/REPET_MOD/REPET_ANADE), que son ajustes
              // sobre un boceto ya contado antes, no un trabajo nuevo. Las
              // solicitudes viejas sin requestType persistido se tratan
              // como BOCETO (mismo criterio que currentEffectiveType en
              // updateRequest()), por eso el OR con `null`.
              OR: [
                { requestType: null },
                { requestType: { in: ['BOCETO', 'REPET_BOCETO'] } },
              ],
            },
            select: { id: true, title: true, assignedUserId: true },
          })
        : Promise.resolve([]),
      // Pedido explicito del usuario, 28/oct/2026 (extendido 20/nov/2026
      // con el conteo de aprobados): cantidad de solicitudes TERMINADAS
      // por categoria. Una solicitud puede tener varias categorias (N:M),
      // asi que una misma solicitud puede sumar en mas de un bucket -- la
      // suma de `byCategory` NO tiene por que coincidir con
      // `completedCount` (igual criterio que cualquier desglose por
      // etiqueta/tag, no es un exclusivo como pais/comercial/diseñador).
      includeByCategory
        ? this.prisma.designRequestCategoryAssignment.groupBy({
            by: ['categoryId'],
            where: { designRequest: completedInRange },
            _count: { _all: true },
          })
        : Promise.resolve([]),
      includeByCategory
        ? this.prisma.designRequestCategoryAssignment.groupBy({
            by: ['categoryId'],
            // Pedido explicito del usuario, 21/nov/2026: una categoria
            // solo cuenta como "aprobada" si la solicitud entera se
            // aprobo Y esa categoria en particular no fue rechazada al
            // aprobar (approved: true, ver DesignBoardService.approve()
            // y rejectedCategoryIds) -- antes heredaba el aprobado de
            // approvedFromRangeCohort sin distinguir, asi que las 4
            // categorias de una solicitud sumaban "aprobada" por igual
            // aunque el cliente solo hubiera aceptado 2 de ellas.
            where: { approved: true, designRequest: approvedFromRangeCohort },
            _count: { _all: true },
          })
        : Promise.resolve([]),
    ]);

    const approvalRate =
      completedCount > 0 ? (approvedCount / completedCount) * 100 : 0;

    const approvedCountByCountry = new Map<string, number>(
      approvedByCountry.map((row: any) => [row.country, row._count._all]),
    );
    const byCountry = completedByCountry.map((row: any) => {
      const countryCompletedCount = row._count._all;
      const countryApprovedCount = approvedCountByCountry.get(row.country) ?? 0;
      return {
        country: row.country,
        completedCount: countryCompletedCount,
        approvedCount: countryApprovedCount,
        notApprovedCount: countryCompletedCount - countryApprovedCount,
        approvalRate:
          countryCompletedCount > 0
            ? (countryApprovedCount / countryCompletedCount) * 100
            : 0,
      };
    });

    const approvedCountByCreator = new Map<string, number>(
      approvedByCreator.map((row: any) => [row.createdByUserId, row._count._all]),
    );

    const byCreator = completedByCreator.map((row: any) => {
      const creatorCompletedCount = row._count._all;
      const creatorApprovedCount = approvedCountByCreator.get(row.createdByUserId) ?? 0;
      return {
        createdByUserId: row.createdByUserId,
        completedCount: creatorCompletedCount,
        approvedCount: creatorApprovedCount,
        notApprovedCount: creatorCompletedCount - creatorApprovedCount,
        approvalRate:
          creatorCompletedCount > 0
            ? (creatorApprovedCount / creatorCompletedCount) * 100
            : 0,
      };
    });

    // Agrupa en memoria (no groupBy) porque tambien necesitamos el titulo
    // de cada solicitud, no solo el conteo -- "Sin asignar" agrupa las
    // (raras) terminadas sin assignedUserId, para no perderlas del total.
    const byDesignerMap = new Map<
      string,
      { assignedUserId: string | null; completedCount: number; requests: { id: string; title: string }[] }
    >();
    for (const request of completedByDesignerRequests as Array<{
      id: string;
      title: string;
      assignedUserId: string | null;
    }>) {
      const key = request.assignedUserId ?? '__UNASSIGNED__';
      if (!byDesignerMap.has(key)) {
        byDesignerMap.set(key, {
          assignedUserId: request.assignedUserId,
          completedCount: 0,
          requests: [],
        });
      }
      const entry = byDesignerMap.get(key)!;
      entry.completedCount += 1;
      entry.requests.push({ id: request.id, title: request.title });
    }

    const approvedCountByCategory = new Map<string, number>(
      (approvedByCategoryRows as any[]).map((row) => [row.categoryId, row._count._all]),
    );
    const byCategory = (completedByCategoryRows as any[]).map((row) => {
      const categoryCompletedCount = row._count._all;
      const categoryApprovedCount = approvedCountByCategory.get(row.categoryId) ?? 0;
      return {
        categoryId: row.categoryId,
        completedCount: categoryCompletedCount,
        approvedCount: categoryApprovedCount,
        notApprovedCount: categoryCompletedCount - categoryApprovedCount,
        approvalRate:
          categoryCompletedCount > 0
            ? (categoryApprovedCount / categoryCompletedCount) * 100
            : 0,
      };
    });

    return {
      month: monthKey,
      rangeFrom: range.start.toISOString().slice(0, 10),
      rangeTo: new Date(range.end.getTime() - 1).toISOString().slice(0, 10),
      completedCount,
      approvedCount,
      notApprovedCount: completedCount - approvedCount,
      approvalRate,
      byCountry,
      byCreator,
      byDesigner: Array.from(byDesignerMap.values()),
      byCategory,
    };
  }

  // Informe semanal (ADR-004 Submódulo 10, §10 -- añadido 20/nov/2026):
  // replica el proceso manual que hoy hacen "yo y Jesus" para avisarle a
  // Cristian cuales bocetos se aprobaron esta semana. Por cada comercial y
  // por cada uno de los ultimos 3 meses (misma cohorte "completedAt" de
  // siempre): cuantos quedan sin aprobar HOY (pendingCount, ya refleja lo
  // aprobado esta semana porque approvedAt ya se actualizo), y cuantos de
  // ESE mes se aprobaron durante la semana consultada
  // (approvedThisWeekCount). No requiere persistencia nueva -- se computa
  // en vivo con los mismos campos que el resto de reportes.
  async getWeeklyApprovalReport(
    user: AuthUser,
    query: { dateTo?: string; weekStart?: string },
  ) {
    if (
      user.role !== Role.DESIGNER_MANAGER &&
      !this.isAdminLike(user.role) &&
      user.role !== Role.SALES_MANAGER
    ) {
      throw new ForbiddenException(
        'No tenés permiso para ver el informe semanal',
      );
    }

    let weekStart: Date;
    if (query.weekStart) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(query.weekStart)) {
        throw new BadRequestException('Formato de fecha inválido, usá YYYY-MM-DD');
      }
      weekStart = new Date(`${query.weekStart}T00:00:00.000Z`);
    } else {
      weekStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    }
    const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000);

    const endMonthKey = this.resolveEndMonthKey(query.dateTo);
    const monthKeys = this.lastThreeMonthKeys(endMonthKey);

    const byCreatorMap = new Map<
      string,
      {
        createdByUserId: string;
        months: {
          month: string;
          completedCount: number;
          pendingCount: number;
          approvedThisWeekCount: number;
          // Pedido explicito del usuario, 21/nov/2026: ademas de saber
          // DE QUE MES eran los bocetos aprobados esta semana (ya
          // resuelto arriba, por mes), tambien de que CATEGORIA --
          // ej. "aprobo 6 esta semana: 2 de octubre y 1 de noviembre"
          // ahora se puede desglosar ademas por categoria dentro de
          // cada mes.
          approvedThisWeekByCategory: { categoryId: string; count: number }[];
        }[];
      }
    >();

    for (const monthKey of monthKeys) {
      const { start, end } = this.monthRange(monthKey);
      const completedInMonth = { completedAt: { gte: start, lt: end } };
      const approvedThisWeekInMonth = {
        ...completedInMonth,
        approvedAt: { gte: weekStart, lt: weekEnd },
      };

      const [
        completedByCreator,
        approvedByCreator,
        approvedThisWeekByCreator,
        approvedThisWeekAssignments,
      ] = await Promise.all([
        this.prisma.designRequest.groupBy({
          by: ['createdByUserId'],
          where: completedInMonth,
          _count: { _all: true },
        }),
        this.prisma.designRequest.groupBy({
          by: ['createdByUserId'],
          where: { ...completedInMonth, approvedAt: { not: null } },
          _count: { _all: true },
        }),
        this.prisma.designRequest.groupBy({
          by: ['createdByUserId'],
          where: approvedThisWeekInMonth,
          _count: { _all: true },
        }),
        // Pedido explicito del usuario, 21/nov/2026: por categoria, de
        // los bocetos aprobados esta semana (dentro de este mes) -- solo
        // las categorias que el cliente SI acepto (approved: true, ver
        // DesignBoardService.approve()/rejectedCategoryIds, 21/nov/2026
        // mas temprano este mismo dia); no se puede agrupar directo por
        // createdByUserId con groupBy (campo de la relacion, no de esta
        // tabla), asi que se trae el detalle y se agrega en memoria --
        // mismo criterio que ya usaba byDesigner mas arriba en este
        // mismo archivo.
        this.prisma.designRequestCategoryAssignment.findMany({
          where: { approved: true, designRequest: approvedThisWeekInMonth },
          select: { categoryId: true, designRequest: { select: { createdByUserId: true } } },
        }),
      ]);

      const approvedCountByCreator = new Map<string, number>(
        approvedByCreator.map((row: any) => [row.createdByUserId, row._count._all]),
      );
      const approvedThisWeekCountByCreator = new Map<string, number>(
        approvedThisWeekByCreator.map((row: any) => [row.createdByUserId, row._count._all]),
      );

      const approvedThisWeekByCategoryByCreator = new Map<string, Map<string, number>>();
      for (const assignment of approvedThisWeekAssignments as Array<{
        categoryId: string;
        designRequest: { createdByUserId: string };
      }>) {
        const creatorId = assignment.designRequest.createdByUserId;
        if (!approvedThisWeekByCategoryByCreator.has(creatorId)) {
          approvedThisWeekByCategoryByCreator.set(creatorId, new Map());
        }
        const byCategory = approvedThisWeekByCategoryByCreator.get(creatorId)!;
        byCategory.set(assignment.categoryId, (byCategory.get(assignment.categoryId) ?? 0) + 1);
      }

      for (const row of completedByCreator as any[]) {
        const creatorId = row.createdByUserId;
        const completedCount = row._count._all;
        const approvedCount = approvedCountByCreator.get(creatorId) ?? 0;
        const approvedThisWeekCount = approvedThisWeekCountByCreator.get(creatorId) ?? 0;
        const approvedThisWeekByCategory = Array.from(
          approvedThisWeekByCategoryByCreator.get(creatorId)?.entries() ?? [],
        ).map(([categoryId, count]) => ({ categoryId, count }));
        if (!byCreatorMap.has(creatorId)) {
          byCreatorMap.set(creatorId, { createdByUserId: creatorId, months: [] });
        }
        byCreatorMap.get(creatorId)!.months.push({
          month: monthKey,
          completedCount,
          pendingCount: completedCount - approvedCount,
          approvedThisWeekCount,
          approvedThisWeekByCategory,
        });
      }
    }

    return {
      weekFrom: weekStart.toISOString().slice(0, 10),
      weekTo: new Date(weekEnd.getTime() - 1).toISOString().slice(0, 10),
      byCreator: Array.from(byCreatorMap.values()),
    };
  }

  // -------------------------------------------------------------
  // Tasa de aprobación personal por comercial, últimos 3 meses
  // (pedido por el cliente 07/oct/2026): cada SALES puede ver su propia
  // tasa de aprobación (no la de otros comerciales), desglosada mes por
  // mes, de SUS solicitudes de boceto presentadas (createdByUserId).
  // Misma cohorte que getReportsSummary: un boceto cuenta como
  // "aprobado" del mes en que se TERMINÓ (completedAt), aunque la
  // aprobación (approvedAt) haya llegado despues, en un mes posterior.
  // -------------------------------------------------------------

  async getMyMonthlyApprovalRate(user: AuthUser) {
    if (!this.isSalesLike(user.role)) {
      throw new ForbiddenException(
        'Esta vista es solo para comerciales (SALES)',
      );
    }

    // Los ultimos 3 meses, incluyendo el actual, ordenados del mas
    // antiguo al mas reciente (para leer la tendencia de izquierda a
    // derecha en el widget).
    const now = new Date();
    const months: { start: Date; end: Date; monthKey: string }[] = [];
    for (let offset = 2; offset >= 0; offset -= 1) {
      // UTC Date normaliza meses negativos/fuera de rango automaticamente
      // (ej. mes actual=0/enero, offset=2 -> month=-1 -> noviembre del
      // año anterior), asi que no hace falta un chequeo de borde propio.
      const shifted = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1),
      );
      const monthKey = `${shifted.getUTCFullYear()}-${String(
        shifted.getUTCMonth() + 1,
      ).padStart(2, '0')}`;
      const { start, end } = this.monthRange(monthKey);
      months.push({ start, end, monthKey });
    }

    const rows = await Promise.all(
      months.map(async ({ start, end, monthKey }) => {
        const completedInMonth = {
          createdByUserId: user.userId,
          completedAt: { gte: start, lt: end },
        };
        const [completedCount, approvedCount] = await Promise.all([
          this.prisma.designRequest.count({ where: completedInMonth }),
          this.prisma.designRequest.count({
            where: { ...completedInMonth, approvedAt: { not: null } },
          }),
        ]);

        const approvalRate =
          completedCount > 0 ? (approvedCount / completedCount) * 100 : 0;

        return { month: monthKey, completedCount, approvedCount, approvalRate };
      }),
    );

    return { months: rows };
  }

  // -------------------------------------------------------------
  // 16/nov/2026: la "aprobación automática por etiqueta" (ADR-004
  // Submódulo 2, antes implementada aca como approveByLabel()) fue
  // eliminada a pedido explicito del usuario -- ya no se puede aprobar un
  // boceto poniendole la etiqueta BOCETO_APROBADO a mano desde el chat.
  // LeadsController.setLabel() ahora bloquea esa etiqueta de forma
  // incondicional. La única forma de llegar a "Aprobados" es el botón
  // "Aprobar" de la solicitud (ver approve() más arriba), que desde el
  // mismo cambio exige tener una "versión aprobada" marcada. El campo
  // DesignRequest.approvedViaLabel sigue en el esquema solo para no
  // perder el historial de aprobaciones automáticas anteriores a esta
  // fecha; no se escribe mas.
  // -------------------------------------------------------------

  // 18/dic/2026: con un clientRequestId fijo por adjunto, reintentar un
  // reenvio rechazado devolvia el mensaje fallido en vez de enviar otro.
  // Cada intento FAILED estrena id; si el ultimo no ha fallado, se repite el
  // mismo id y un doble clic sigue sin duplicar el envio.
  private async nextForwardRequestId(
    request: { accountId: string; leadId: string },
    baseId: string,
  ): Promise<string> {
    const failedAttempts = await this.prisma.message.count({
      where: {
        accountId: request.accountId,
        leadId: request.leadId,
        clientRequestId: { startsWith: baseId },
        status: MessageStatus.FAILED,
      },
    });
    return failedAttempts === 0 ? baseId : `${baseId}:retry-${failedAttempts}`;
  }

  // Entrega real de los adjuntos reenviados y si la ventana de 24 h sigue
  // abierta. Es informacion de apoyo: si falla, el detalle se abre igual.
  private async loadForwardState(
    accountId: string,
    leadId: string,
    attachments: Array<{ id: string }>,
  ): Promise<{
    deliveries: Map<string, AttachmentForwardDelivery>;
    isCustomerWindowOpen: boolean | undefined;
  }> {
    if (attachments.length === 0) {
      return { deliveries: new Map(), isCustomerWindowOpen: undefined };
    }

    try {
      const [messages, policy] = await Promise.all([
        this.prisma.message.findMany({
          where: {
            accountId,
            leadId,
            OR: attachments.flatMap(({ id }) => [
              { clientRequestId: { startsWith: `${FORWARD_MEDIA_PREFIX}${id}` } },
              {
                clientRequestId: {
                  startsWith: `${FORWARD_TEMPLATE_PREFIX}${id}`,
                },
              },
            ]),
          },
          select: {
            clientRequestId: true,
            status: true,
            createdAt: true,
            rawPayload: true,
          },
        }),
        this.chatPolicyService.getPolicy(accountId, leadId),
      ]);
      return {
        deliveries: buildForwardDeliveryMap(messages),
        isCustomerWindowOpen: policy.isCustomerWindowOpen,
      };
    } catch (error) {
      this.logger.warn(
        `No se pudo cargar el estado de los reenvios: ${String(error)}`,
      );
      return { deliveries: new Map(), isCustomerWindowOpen: undefined };
    }
  }

  // Tipos que el endpoint de subida de WhatsApp acepta y que el reenvio
  // manda como imagen o documento (mismo criterio que
  // MediaUploadService.uploadToYcloud). El resto (webp, psd, video,
  // audio...) sigue yendo por link, como antes.
  private static readonly PROVIDER_UPLOAD_MIME_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'text/plain',
    'application/pdf',
    'application/msword',
    'application/vnd.ms-excel',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ]);

  // Sube el adjunto (guardado en nuestro disco) a WhatsApp via YCloud y
  // devuelve el id del archivo. Nunca lanza: ante cualquier fallo (sin
  // archivo local, tipo no admitido, cuenta sin telefono, error de YCloud)
  // devuelve null y el reenvio sigue por link.
  private async prepareProviderMediaId(
    accountId: string,
    attachment: {
      id: string;
      mediaStorageKey?: string | null;
      mimeType?: string | null;
      fileName?: string | null;
    },
  ): Promise<string | null> {
    const storageKey = attachment.mediaStorageKey?.trim();
    const mimeType = attachment.mimeType?.trim().toLowerCase();
    if (
      !storageKey ||
      !mimeType ||
      !DesignBoardService.PROVIDER_UPLOAD_MIME_TYPES.has(mimeType)
    ) {
      return null;
    }

    try {
      const account = await this.prisma.account.findUnique({
        where: { id: accountId },
        select: { phoneE164: true },
      });
      if (!account?.phoneE164) return null;

      const local = await this.messageMedia.getLocalMedia(storageKey);
      const response = await this.ycloudService.uploadMedia({
        accountId,
        phoneNumber: account.phoneE164,
        file: {
          buffer: local.buffer,
          originalname:
            attachment.fileName?.trim() || storageKey.split('/').pop()!,
          mimetype: mimeType,
          size: local.size,
        } as Express.Multer.File,
      });

      const id = (response as { id?: unknown } | null)?.id;
      return typeof id === 'string' && id.trim() ? id.trim() : null;
    } catch (error) {
      this.logger.warn(
        `forwardAttachment: no se pudo subir el adjunto ${attachment.id} a WhatsApp, se envia por link: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private mapMimeTypeToOutboundMediaType(
    mimeType: string | null,
  ): 'image' | 'audio' | 'video' | 'document' {
    if (!mimeType) return 'document';
    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType.startsWith('audio/')) return 'audio';
    if (mimeType.startsWith('video/')) return 'video';
    return 'document';
  }
}
