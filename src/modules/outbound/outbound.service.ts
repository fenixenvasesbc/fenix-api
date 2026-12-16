import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MediaUploadStatus,
  MessageDirection,
  MessageStatus,
  MessageType,
  Prisma,
} from '@prisma/client';
import type { YcloudWhatsappTemplate } from 'src/common/types/ycloud-types';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { ConversationService } from '../conversation/conversation.service';
import { YcloudService } from '../ycloud/ycloud.service';
import { ChatPolicyService } from './chat-policy.service';
import { ChatEventsService } from '../chat-events/chat-events.service';
import { LeadLanguageResolverService } from 'src/common/utils/lead-language-resolver.service';

type IdempotencyExpectation = {
  leadId: string;
  type: MessageType;
  textBody?: string | null;
  templateName?: string | null;
  templateLang?: string | null;
  mediaUrl?: string | null;
  caption?: string | null;
  fileName?: string | null;
};

type ListTemplatesInput = {
  accountId: string;
  search?: string | null;
  category?: string | null;
  language?: string | null;
  status?: string | null;
  limit: number;
  offset: number;
};

type TemplateHeaderMedia = {
  format: 'IMAGE' | 'VIDEO' | 'DOCUMENT';
  url: string;
  fileName?: string | null;
  // ID de un archivo ya subido a WhatsApp (YCloud uploadMedia). Si viene,
  // la cabecera se envia por id en vez de por link: Meta no tiene que
  // descargar el archivo de nuestro servidor (ver forwardAttachment() en
  // DesignBoardService). `url` se sigue usando para la bandeja de Fenix.
  providerMediaId?: string | null;
};

type HeaderMediaOverride = {
  url: string;
  fileName?: string | null;
  providerMediaId?: string | null;
};

@Injectable()
export class OutboundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ycloudService: YcloudService,
    private readonly conversationService: ConversationService,
    private readonly chatPolicyService: ChatPolicyService,
    private readonly chatEvents: ChatEventsService,
    private readonly leadLanguageResolverService: LeadLanguageResolverService,
  ) {}

  async listTemplates(input: ListTemplatesInput) {
    const templates = await this.ycloudService.listWhatsappTemplates({
      accountId: input.accountId,
      pageLimit: 100,
      maxTemplates: 2000,
    });

    const search = input.search?.trim().toLowerCase() || null;
    const category = input.category?.trim().toLowerCase() || null;
    const language = input.language?.trim().toLowerCase() || null;
    const status = input.status?.trim().toUpperCase() || 'APPROVED';

    const normalized = templates
      .map((template) => this.normalizeTemplate(template))
      .filter((template) => {
        if (!template.name) return false;
        if (status !== 'ALL' && template.status?.toUpperCase() !== status) {
          return false;
        }
        if (category && template.category?.toLowerCase() !== category) {
          return false;
        }
        if (language && template.language?.toLowerCase() !== language) {
          return false;
        }
        if (
          search &&
          !`${template.name} ${template.body ?? ''}`
            .toLowerCase()
            .includes(search)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const byName = a.name.localeCompare(b.name);
        if (byName !== 0) return byName;
        return (a.language ?? '').localeCompare(b.language ?? '');
      });

    const page = normalized.slice(input.offset, input.offset + input.limit);

    return {
      data: page,
      pageInfo: {
        total: normalized.length,
        limit: input.limit,
        offset: input.offset,
        hasMore: input.offset + input.limit < normalized.length,
        nextOffset:
          input.offset + input.limit < normalized.length
            ? input.offset + input.limit
            : null,
      },
      filters: {
        categories: this.uniqueOptions(
          normalized.map((template) => template.category),
        ),
        languages: this.uniqueOptions(
          normalized.map((template) => template.language),
        ),
      },
    };
  }

  // =========================
  // TEMPLATE MESSAGE
  // =========================
  async sendTemplateMessage(input: {
    accountId: string;
    leadId: string;
    clientRequestId: string;
    templateName: string;
    languageCode?: string | null;
    // Override opcional del media del header (imagen/documento) para ESTE
    // envio puntual, en vez de usar el ejemplo registrado en la plantilla
    // en YCloud/Meta. Lo usa, por ejemplo, "Reenviar al lead" desde el
    // tablero de bocetos para inyectar el jpg/pdf real de la solicitud.
    headerMediaOverride?: HeaderMediaOverride | null;
  }) {
    const {
      accountId,
      leadId,
      clientRequestId,
      templateName,
      languageCode,
      headerMediaOverride,
    } = input;

    const lead = await this.getLead(accountId, leadId);
    // Bug encontrado el 10/dic/2026: a diferencia de los otros 3 puntos del
    // sistema que resuelven idioma (ReengagementDispatchService,
    // RepetitionReminderDispatchService, LabelMessageRuleDispatchService --
    // los tres hacen `lead.preferredLanguage ?? resolveFromPhone(...)`),
    // este metodo caia directo a 'es_ES' si preferredLanguage era null, sin
    // intentar resolver por el prefijo del telefono. Un lead con
    // preferredLanguage sin setear (ver fix en EventsService del mismo
    // dia) recibia asi la plantilla en español aunque su numero fuera, por
    // ejemplo, +39 (Italia). Mismo criterio que los otros 3 dispatchers.
    const finalLanguage =
      languageCode ??
      lead.preferredLanguage ??
      this.leadLanguageResolverService.resolveFromPhone(lead.phoneE164) ??
      'es_ES';
    // Pedido explicito del usuario, 23/nov/2026: "Reenviar al lead" de un
    // boceto terminado, cuando la ventana de 24h de WhatsApp ya esta
    // cerrada, pasa por aca con headerMediaOverride (el jpg/pdf REAL de la
    // solicitud, ver forwardAttachmentViaTemplate() en DesignBoardService).
    // La plantilla en si (ej. "boceto_jpg2") es UNA SOLA, reutilizada para
    // reenviar bocetos distintos -- si la idempotencia solo mira
    // templateName+templateLang, un reintento del MISMO clientRequestId con
    // OTRO archivo pasaria el chequeo de "replay" igual, devolviendo datos
    // de un envio anterior. Se incluye mediaUrl/fileName del override para
    // que el chequeo detecte correctamente un cambio real.
    const expectation: IdempotencyExpectation = {
      leadId,
      type: MessageType.TEMPLATE,
      templateName,
      templateLang: finalLanguage,
      mediaUrl: headerMediaOverride?.url ?? null,
      fileName: headerMediaOverride?.fileName ?? null,
    };
    const existing = await this.getIdempotentReplay(
      accountId,
      clientRequestId,
      expectation,
    );
    if (existing) return existing;

    await this.chatPolicyService.assertCanSendTemplate({ accountId, leadId });
    const account = await this.getAccount(accountId);
    const templateComponents = await this.resolveTemplateComponentsForSend({
      accountId,
      templateName,
      languageCode: finalLanguage,
      headerMediaOverride,
    });

    const externalId = randomUUID();
    const outboundAt = new Date();

    const draft = await this.createOutboundDraft({
      data: {
        accountId,
        leadId,
        clientRequestId,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.TEMPLATE,
        status: MessageStatus.UNKNOWN,
        externalId,
        templateName,
        templateLang: finalLanguage,
        providerCreateTime: outboundAt,
        // Bug reportado por el usuario, 23/nov/2026: el boceto se reenviaba
        // bien a WhatsApp (headerMediaOverride SI viajaba en
        // templateComponents, ver resolveTemplateComponentsForSend()) pero
        // en la bandeja de Fenix siempre se veia la MISMA imagen para
        // cualquier boceto reenviado por plantilla -- la causa es que
        // MessageService.getLeadMessages() arma el preview de un mensaje
        // TEMPLATE a partir del payload GENERICO de la plantilla
        // (GlobalWhatsappTemplate.payload, el "ejemplo" que Meta guarda al
        // aprobarla), igual para TODOS los mensajes de esa plantilla.
        // Guardando aca el archivo real (mediaUrl/fileName) en el propio
        // Message, MessageService puede detectarlo y pisar el header_url
        // generico con el real al armar la respuesta (ver
        // applyHeaderMediaOverride() en message.service.ts). Sin
        // headerMediaOverride (plantillas "normales", sin reenvio de
        // bocetos) esto queda null y el comportamiento no cambia.
        ...(headerMediaOverride
          ? {
              mediaUrl: headerMediaOverride.url,
              fileName: headerMediaOverride.fileName ?? null,
            }
          : {}),
        rawPayload: {
          source: 'outbound-message-service',
          type: 'template.send.requested',
          templateName,
          languageCode: finalLanguage,
          externalId,
          clientRequestId,
          requestedAt: outboundAt.toISOString(),
        } as Prisma.InputJsonValue,
      },
      expectation,
    });
    if (draft.kind === 'replay') return draft.response;
    const message = draft.message;

    try {
      const response = await this.ycloudService.sendTemplateMessage({
        accountId,
        to: lead.phoneE164!,
        from: account.phoneE164!,
        templateName,
        languageCode: finalLanguage,
        externalId,
        components: templateComponents,
      });

      const providerCreateTime = this.parseProviderDate(
        response.createTime,
        outboundAt,
      );

      const updated = await this.prisma.message.update({
        where: { id: message.id },
        data: {
          status: MessageStatus.ACCEPTED,
          ycloudMessageId: response.id ?? undefined,
          wamid: response.wamid ?? undefined,
          providerCreateTime,
          rawPayload: response as Prisma.InputJsonValue,
        },
        select: {
          id: true,
          createdAt: true,
          providerCreateTime: true,
        },
      });

      const conversation = await this.conversationService.touchOutbound({
        accountId,
        leadId,
        messageId: updated.id,
        outboundAt: updated.providerCreateTime ?? updated.createdAt,
      });

      await this.publishOutboundAcceptedEvent({
        accountId,
        leadId,
        messageId: updated.id,
        conversationId: conversation.id,
        type: MessageType.TEMPLATE,
      });

      return {
        success: true,
        messageId: updated.id,
        externalId,
        status: MessageStatus.ACCEPTED,
        idempotentReplay: false,
      };
    } catch (error: any) {
      await this.handleError(message.id, error);
      throw error;
    }
  }

  // =========================
  // TEXT MESSAGE
  // =========================
  async sendTextMessage(input: {
    accountId: string;
    leadId: string;
    clientRequestId: string;
    text: string;
  }) {
    const { accountId, leadId, clientRequestId, text } = input;

    if (!text?.trim()) {
      throw new BadRequestException('Text is required');
    }

    const finalText = text.trim();
    const expectation: IdempotencyExpectation = {
      leadId,
      type: MessageType.TEXT,
      textBody: finalText,
    };
    const existing = await this.getIdempotentReplay(
      accountId,
      clientRequestId,
      expectation,
    );
    if (existing) return existing;

    await this.chatPolicyService.assertCanSendText({ accountId, leadId });

    const lead = await this.getLead(accountId, leadId);
    const account = await this.getAccount(accountId);

    const externalId = randomUUID();
    const outboundAt = new Date();

    const draft = await this.createOutboundDraft({
      data: {
        accountId,
        leadId,
        clientRequestId,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.UNKNOWN,
        externalId,
        textBody: finalText,
        providerCreateTime: outboundAt,
        rawPayload: {
          source: 'outbound-message-service',
          type: 'text.send.requested',
          text,
          externalId,
          clientRequestId,
          requestedAt: outboundAt.toISOString(),
        } as Prisma.InputJsonValue,
      },
      expectation,
    });
    if (draft.kind === 'replay') return draft.response;
    const message = draft.message;

    try {
      const response = await this.ycloudService.sendTextMessage({
        accountId,
        to: lead.phoneE164!,
        from: account.phoneE164!,
        text: finalText,
        externalId,
      });

      const providerCreateTime = this.parseProviderDate(
        response.createTime,
        outboundAt,
      );

      const updated = await this.prisma.message.update({
        where: { id: message.id },
        data: {
          status: MessageStatus.ACCEPTED,
          ycloudMessageId: response.id ?? undefined,
          wamid: response.wamid ?? undefined,
          providerCreateTime,
          rawPayload: response as Prisma.InputJsonValue,
        },
        select: {
          id: true,
          createdAt: true,
          providerCreateTime: true,
        },
      });

      const conversation = await this.conversationService.touchOutbound({
        accountId,
        leadId,
        messageId: updated.id,
        outboundAt: updated.providerCreateTime ?? updated.createdAt,
      });

      await this.publishOutboundAcceptedEvent({
        accountId,
        leadId,
        messageId: updated.id,
        conversationId: conversation.id,
        type: MessageType.TEXT,
      });

      return {
        success: true,
        messageId: updated.id,
        externalId,
        status: MessageStatus.ACCEPTED,
        idempotentReplay: false,
      };
    } catch (error: any) {
      await this.handleError(message.id, error);
      throw error;
    }
  }

  async sendMediaMessage(input: {
    accountId: string;
    leadId: string;
    clientRequestId: string;
    type: 'image' | 'audio' | 'video' | 'document';
    mediaUrl: string;
    providerMediaId?: string | null;
    mediaUploadId?: string | null;
    mediaStorageKey?: string | null;
    mediaSizeBytes?: number | null;
    mediaExpiresAt?: string | null;
    caption?: string | null;
    fileName?: string | null;
  }) {
    const {
      accountId,
      leadId,
      clientRequestId,
      type,
      mediaUrl,
      providerMediaId,
      mediaUploadId,
      mediaStorageKey,
      mediaSizeBytes,
      mediaExpiresAt,
      caption,
      fileName,
    } = input;

    if (!mediaUrl?.trim()) {
      throw new BadRequestException('mediaUrl is required');
    }

    if (!['image', 'audio', 'video', 'document'].includes(type)) {
      throw new BadRequestException('Unsupported media type');
    }

    if (type === 'document' && !fileName?.trim()) {
      throw new BadRequestException(
        'fileName is required for document messages',
      );
    }

    const messageType = this.mapOutboundMediaType(type);
    const mediaUploadRecord = mediaUploadId?.trim()
      ? await this.getReusableMediaUpload(accountId, mediaUploadId.trim())
      : null;

    const finalCaption = type === 'audio' ? null : caption?.trim() || null;
    const finalMediaUrl = mediaUploadRecord?.mediaUrl ?? mediaUrl.trim();
    const finalProviderMediaId =
      mediaUploadRecord?.providerMediaId ?? providerMediaId?.trim() ?? null;
    const mediaSendReference = finalProviderMediaId ?? finalMediaUrl;
    const finalMediaStorageKey =
      mediaUploadRecord?.mediaStorageKey ?? mediaStorageKey?.trim() ?? null;
    const parsedMediaExpiresAt =
      mediaUploadRecord?.mediaExpiresAt ??
      this.parseOptionalDate(mediaExpiresAt);
    const finalFileName =
      type === 'document'
        ? fileName?.trim() || mediaUploadRecord?.originalName || null
        : fileName?.trim() || null;
    const finalMimeType =
      mediaUploadRecord?.mimeType ?? this.defaultMimeTypeForOutboundMedia(type);
    const finalMediaSizeBytes = mediaUploadRecord?.sizeBytes ?? mediaSizeBytes;
    const expectation: IdempotencyExpectation = {
      leadId,
      type: messageType,
      mediaUrl: finalMediaUrl,
      caption: finalCaption,
      fileName: type === 'document' ? finalFileName : null,
    };
    const existing = await this.getIdempotentReplay(
      accountId,
      clientRequestId,
      expectation,
    );
    if (existing) return existing;

    await this.chatPolicyService.assertCanSendText({ accountId, leadId });

    const lead = await this.getLead(accountId, leadId);
    const account = await this.getAccount(accountId);
    const externalId = randomUUID();
    const outboundAt = new Date();

    const draft = await this.createOutboundDraft({
      data: {
        accountId,
        leadId,
        clientRequestId,
        direction: MessageDirection.OUTBOUND,
        type: messageType,
        status: MessageStatus.UNKNOWN,
        externalId,
        mediaUrl: finalMediaUrl,
        mediaOriginalUrl: finalProviderMediaId,
        mediaStorageDriver: finalMediaStorageKey ? 'local' : null,
        mediaStorageKey: finalMediaStorageKey,
        mediaSizeBytes: finalMediaSizeBytes ?? null,
        mediaStoredAt: finalMediaStorageKey ? outboundAt : null,
        mediaExpiresAt: parsedMediaExpiresAt,
        caption: finalCaption,
        fileName: type === 'document' ? finalFileName : null,
        mimeType: finalMimeType,
        providerCreateTime: outboundAt,
        rawPayload: {
          source: 'outbound-message-service',
          type: `${type}.send.requested`,
          mediaUrl: finalMediaUrl,
          providerMediaId: finalProviderMediaId,
          mediaUploadId: mediaUploadRecord?.id ?? null,
          mediaStorageKey: finalMediaStorageKey,
          caption: finalCaption,
          fileName: finalFileName,
          externalId,
          clientRequestId,
          requestedAt: outboundAt.toISOString(),
        } as Prisma.InputJsonValue,
      },
      expectation,
    });
    if (draft.kind === 'replay') return draft.response;
    const message = draft.message;

    try {
      const response =
        type === 'image'
          ? await this.ycloudService.sendImageMessage({
              accountId,
              to: lead.phoneE164,
              from: account.phoneE164,
              imageUrl: mediaSendReference,
              caption: finalCaption,
              externalId,
            })
          : type === 'audio'
            ? await this.ycloudService.sendAudioMessage({
                accountId,
                to: lead.phoneE164,
                from: account.phoneE164,
                audioUrl: mediaSendReference,
                externalId,
              })
            : type === 'video'
              ? await this.ycloudService.sendVideoMessage({
                  accountId,
                  to: lead.phoneE164,
                  from: account.phoneE164,
                  videoUrl: mediaSendReference,
                  caption: finalCaption,
                  externalId,
                })
              : await this.ycloudService.sendDocumentMessage({
              accountId,
              to: lead.phoneE164,
              from: account.phoneE164,
              documentUrl: mediaSendReference,
              fileName: finalFileName!,
              caption: finalCaption,
              externalId,
            });

      const providerCreateTime = this.parseProviderDate(
        response.createTime,
        outboundAt,
      );

      const updated = await this.prisma.message.update({
        where: { id: message.id },
        data: {
          status: MessageStatus.ACCEPTED,
          ycloudMessageId: response.id ?? undefined,
          wamid: response.wamid ?? undefined,
          providerCreateTime,
          rawPayload: response as Prisma.InputJsonValue,
        },
        select: {
          id: true,
          createdAt: true,
          providerCreateTime: true,
        },
      });

      const conversation = await this.conversationService.touchOutbound({
        accountId,
        leadId,
        messageId: updated.id,
        outboundAt: updated.providerCreateTime ?? updated.createdAt,
      });

      await this.publishOutboundAcceptedEvent({
        accountId,
        leadId,
        messageId: updated.id,
        conversationId: conversation.id,
        type: messageType,
      });

      if (mediaUploadRecord) {
        await this.prisma.mediaUpload.update({
          where: { id: mediaUploadRecord.id },
          data: {
            status: MediaUploadStatus.ATTACHED,
            messageId: updated.id,
            attachedAt: new Date(),
            lastError: null,
          },
        });
      }

      return {
        success: true,
        messageId: updated.id,
        externalId,
        status: MessageStatus.ACCEPTED,
        type: messageType,
        idempotentReplay: false,
      };
    } catch (error: any) {
      await this.handleError(message.id, error);
      if (mediaUploadRecord) {
        await this.prisma.mediaUpload.update({
          where: { id: mediaUploadRecord.id },
          data: {
            status: MediaUploadStatus.FAILED,
            messageId: message.id,
            lastError: this.formatError(error),
          },
        });
      }
      throw error;
    }
  }

  // =========================
  // HELPERS
  // =========================

  private async createOutboundDraft(input: {
    data: Prisma.MessageUncheckedCreateInput;
    expectation: IdempotencyExpectation;
  }) {
    try {
      const message = await this.prisma.message.create({
        data: input.data,
        select: { id: true, createdAt: true },
      });

      return { kind: 'created' as const, message };
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;

      const response = await this.getIdempotentReplay(
        input.data.accountId,
        input.data.clientRequestId!,
        input.expectation,
      );
      if (!response) throw error;

      return { kind: 'replay' as const, response };
    }
  }

  private async getIdempotentReplay(
    accountId: string,
    clientRequestId: string,
    expectation: IdempotencyExpectation,
  ) {
    const message = await this.prisma.message.findUnique({
      where: {
        accountId_clientRequestId: { accountId, clientRequestId },
      },
      select: {
        id: true,
        leadId: true,
        type: true,
        status: true,
        externalId: true,
        textBody: true,
        templateName: true,
        templateLang: true,
        mediaUrl: true,
        caption: true,
        fileName: true,
      },
    });

    if (!message) return null;

    const matches =
      message.leadId === expectation.leadId &&
      message.type === expectation.type &&
      message.textBody === (expectation.textBody ?? null) &&
      message.templateName === (expectation.templateName ?? null) &&
      message.templateLang === (expectation.templateLang ?? null) &&
      message.mediaUrl === (expectation.mediaUrl ?? null) &&
      message.caption === (expectation.caption ?? null) &&
      message.fileName === (expectation.fileName ?? null);

    if (!matches) {
      throw new ConflictException(
        'clientRequestId was already used for a different message',
      );
    }

    return {
      success: message.status !== MessageStatus.FAILED,
      messageId: message.id,
      externalId: message.externalId,
      status: message.status,
      type: message.type,
      idempotentReplay: true,
    };
  }

  private isUniqueViolation(error: unknown) {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }

  private async getLead(accountId: string, leadId: string) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, accountId },
      select: {
        id: true,
        phoneE164: true,
        preferredLanguage: true,
      },
    });

    if (!lead) {
      throw new NotFoundException('Lead not found');
    }

    if (!lead.phoneE164) {
      throw new BadRequestException('Lead has no phone');
    }

    return lead;
  }

  private async getAccount(accountId: string) {
    const account = await this.prisma.account.findUnique({
      where: { id: accountId },
      select: {
        id: true,
        phoneE164: true,
      },
    });

    if (!account) {
      throw new NotFoundException('Account not found');
    }

    if (!account.phoneE164) {
      throw new BadRequestException('Account has no sender phone');
    }

    return account;
  }

  private async getReusableMediaUpload(accountId: string, mediaUploadId: string) {
    const mediaUpload = await this.prisma.mediaUpload.findFirst({
      where: { id: mediaUploadId, accountId },
      select: {
        id: true,
        status: true,
        providerMediaId: true,
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        mediaUrl: true,
        mediaStorageKey: true,
        mediaExpiresAt: true,
      },
    });

    if (!mediaUpload) {
      throw new NotFoundException('Media upload not found');
    }

    if (mediaUpload.status === MediaUploadStatus.EXPIRED) {
      throw new BadRequestException('Media upload has expired');
    }

    if (!mediaUpload.providerMediaId && !mediaUpload.mediaUrl) {
      throw new BadRequestException('Media upload has no usable media reference');
    }

    return mediaUpload;
  }

  private parseProviderDate(value: unknown, fallback: Date): Date {
    if (typeof value === 'string' || typeof value === 'number') {
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? fallback : parsed;
    }

    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? fallback : value;
    }

    return fallback;
  }

  private parseOptionalDate(value?: string | null): Date | null {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private mapOutboundMediaType(type: 'image' | 'audio' | 'video' | 'document') {
    switch (type) {
      case 'image':
        return MessageType.IMAGE;
      case 'audio':
        return MessageType.AUDIO;
      case 'video':
        return MessageType.VIDEO;
      case 'document':
        return MessageType.DOCUMENT;
    }
  }

  private defaultMimeTypeForOutboundMedia(
    type: 'image' | 'audio' | 'video' | 'document',
  ) {
    switch (type) {
      case 'image':
        return 'image/jpeg';
      case 'audio':
        return 'audio/mpeg';
      case 'video':
        return 'video/mp4';
      case 'document':
        return 'application/pdf';
    }
  }

  private normalizeTemplate(template: YcloudWhatsappTemplate) {
    const name = this.nonEmpty(template.name);
    const language = this.nonEmpty(template.language);
    const category = this.nonEmpty(template.category);
    const status = this.nonEmpty(template.status);
    const body = this.extractTemplateBody(template.components);
    const headerMedia = this.extractHeaderMedia(template.components);

    return {
      id:
        this.nonEmpty(template.officialTemplateId) ??
        this.nonEmpty(template.id) ??
        [name, language].filter(Boolean).join(':'),
      officialTemplateId: this.nonEmpty(template.officialTemplateId),
      name: name ?? '',
      language,
      category,
      status,
      qualityRating: this.nonEmpty(template.qualityRating),
      body,
      headerMedia,
      requiresHeaderMedia: Boolean(headerMedia),
      createTime: this.nonEmpty(template.createTime),
      updateTime: this.nonEmpty(template.updateTime),
    };
  }

  private async resolveTemplateComponentsForSend(input: {
    accountId: string;
    templateName: string;
    languageCode: string;
    headerMediaOverride?: HeaderMediaOverride | null;
  }): Promise<unknown[] | undefined> {
    const templates = await this.ycloudService.listWhatsappTemplates({
      accountId: input.accountId,
      pageLimit: 100,
      maxTemplates: 2000,
    });

    const template = templates.find((candidate) => {
      const name = this.nonEmpty(candidate.name);
      const language = this.nonEmpty(candidate.language);
      return (
        name === input.templateName &&
        (!language || language === input.languageCode)
      );
    });

    if (!template) return undefined;

    const headerFormat = this.extractHeaderFormat(template.components);
    if (!headerFormat) return undefined;

    // Por defecto usamos el media de ejemplo que la plantilla tiene
    // registrado en YCloud/Meta. Cuando el caller pasa headerMediaOverride
    // (p.ej. "Reenviar al lead" con el jpg/pdf real de la solicitud),
    // reemplazamos la URL/nombre de archivo pero mantenemos el formato
    // (IMAGE/VIDEO/DOCUMENT) declarado por la plantilla, que es fijo y no
    // se puede mezclar.
    const headerMedia: TemplateHeaderMedia | null = input.headerMediaOverride
      ? {
          format: headerFormat,
          url: input.headerMediaOverride.url,
          fileName: input.headerMediaOverride.fileName ?? null,
          providerMediaId: input.headerMediaOverride.providerMediaId ?? null,
        }
      : this.extractHeaderMedia(template.components);

    if (!headerMedia) {
      throw new BadRequestException(
        `Template ${input.templateName} requires ${headerFormat} header media, but YCloud did not include a media URL in the template metadata.`,
      );
    }

    return [
      {
        type: 'header',
        parameters: [this.buildHeaderMediaParameter(headerMedia)],
      },
    ];
  }

  private buildHeaderMediaParameter(media: TemplateHeaderMedia) {
    const providerMediaId = media.providerMediaId?.trim();
    const reference = providerMediaId
      ? { id: providerMediaId }
      : { link: media.url };

    if (media.format === 'IMAGE') {
      return {
        type: 'image',
        image: reference,
      };
    }

    if (media.format === 'VIDEO') {
      return {
        type: 'video',
        video: reference,
      };
    }

    return {
      type: 'document',
      document: {
        ...reference,
        ...(media.fileName ? { filename: media.fileName } : {}),
      },
    };
  }

  private extractTemplateBody(components: unknown): string | null {
    if (!Array.isArray(components)) return null;

    const body = components.find((component) => {
      if (!component || typeof component !== 'object') return false;
      const type = (component as { type?: unknown }).type;
      return typeof type === 'string' && type.toUpperCase() === 'BODY';
    });

    if (!body || typeof body !== 'object') return null;
    return this.nonEmpty((body as { text?: unknown }).text);
  }

  private extractHeaderMedia(components: unknown): TemplateHeaderMedia | null {
    if (!Array.isArray(components)) return null;

    const header = components.find((component) => {
      if (!component || typeof component !== 'object') return false;
      const type = (component as { type?: unknown }).type;
      return typeof type === 'string' && type.toUpperCase() === 'HEADER';
    });
    if (!header || typeof header !== 'object') return null;

    const format = this.extractHeaderFormat(components);
    if (!format) return null;

    const url = this.findFirstUrl(header);
    if (!url) return null;

    return {
      format,
      url,
      fileName:
        this.nonEmpty((header as { filename?: unknown }).filename) ??
        this.nonEmpty((header as { fileName?: unknown }).fileName),
    };
  }

  private extractHeaderFormat(
    components: unknown,
  ): TemplateHeaderMedia['format'] | null {
    if (!Array.isArray(components)) return null;

    const header = components.find((component) => {
      if (!component || typeof component !== 'object') return false;
      const type = (component as { type?: unknown }).type;
      return typeof type === 'string' && type.toUpperCase() === 'HEADER';
    });
    if (!header || typeof header !== 'object') return null;

    const format = this.nonEmpty((header as { format?: unknown }).format)
      ?.toUpperCase()
      .trim();

    if (format === 'IMAGE' || format === 'VIDEO' || format === 'DOCUMENT') {
      return format;
    }

    return null;
  }

  private findFirstUrl(value: unknown): string | null {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return /^https?:\/\//i.test(trimmed) ? trimmed : null;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        const found = this.findFirstUrl(item);
        if (found) return found;
      }
      return null;
    }

    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) {
        const found = this.findFirstUrl(item);
        if (found) return found;
      }
    }

    return null;
  }

  private uniqueOptions(values: Array<string | null>) {
    return Array.from(new Set(values.filter(Boolean) as string[])).sort((a, b) =>
      a.localeCompare(b),
    );
  }

  private nonEmpty(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }

  private async handleError(messageId: string, error: any) {
    await this.prisma.message.update({
      where: { id: messageId },
      data: {
        status: MessageStatus.FAILED,
        errors: {
          message: error?.message ?? 'Outbound failed',
          retryable: error?.retryable ?? false,
          statusCode: error?.statusCode ?? null,
        } as Prisma.InputJsonValue,
      },
    });
  }

  private formatError(error: unknown) {
    if (error instanceof Error) return error.message;
    return String(error);
  }

  private async publishOutboundAcceptedEvent(input: {
    accountId: string;
    leadId: string;
    messageId: string;
    conversationId: string;
    type: MessageType;
  }) {
    await this.chatEvents.publish({
      type: 'message.created',
      accountId: input.accountId,
      leadId: input.leadId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      payload: {
        direction: MessageDirection.OUTBOUND,
        messageType: input.type,
        status: MessageStatus.ACCEPTED,
      },
    });

    await this.chatEvents.publish({
      type: 'conversation.updated',
      accountId: input.accountId,
      leadId: input.leadId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      payload: {
        reason: 'outbound_message',
      },
    });
  }
}
