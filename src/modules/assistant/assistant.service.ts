import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AssistantAuditAction,
  AssistantFeedbackRating,
  AssistantFeedbackReviewStatus,
  AssistantKnowledgeImportStatus,
  AssistantMessageRole,
  AssistantMessageStatus,
  AssistantSessionMode,
  Prisma,
  Role,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { DifyClient, DifyRequestError } from './dify.client';
import { PDFParse } from 'pdf-parse';
import { AssistantKnowledgeTransformService } from './assistant-knowledge-transform.service';
import { RagAnswerResult, RagOrchestratorService } from './rag/rag-orchestrator.service';
import { AssistantDataAgentService, DataToolCallLog } from './data-agent/assistant-data-agent.service';
import { canUseDataAgent } from './data-agent/assistant-data-tools.service';
import { AssistantCorrectionsService } from './assistant-corrections.service';
import { getConfiguredDatasets as getConfiguredDatasetsFromRegistry } from './rag/dataset-registry';

type AuthUser = {
  userId: string;
  role: Role;
  accountId?: string | null;
};

type QueryInput = {
  user: AuthUser;
  question: string;
  sessionId?: string | null;
  accountId?: string | null;
};

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly difyClient: DifyClient,
    private readonly transformService: AssistantKnowledgeTransformService,
    private readonly ragOrchestrator: RagOrchestratorService,
    private readonly corrections: AssistantCorrectionsService,
    private readonly dataAgent: AssistantDataAgentService,
  ) {}

  // NOTA: hasta esta versión, este método llamaba al Chatflow de Dify
  // (this.difyClient.sendChatMessage). Se reemplazó por un orquestador RAG
  // nativo (RagOrchestratorService) que llama al LLM directamente desde
  // fenix-api y usa el Knowledge Retrieval de Dify SOLO para recuperación
  // de los 4 datasets — el Chatflow y el endpoint de chat de Dify ya no se
  // usan en esta ruta. Motivo: un bug de entrega de respuesta no
  // diagnosticado en Dify (el workflow calculaba la respuesta correctamente
  // pero ni la Vista Previa del editor ni la Web App de producción la
  // mostraban al usuario). El resto de operaciones administrativas del
  // asistente (subida/gestión de conocimiento, anotaciones) sigue usando
  // DifyClient sin cambios, porque el Knowledge Base de Dify se mantiene.
  async query(input: QueryInput) {
    const startedAt = Date.now();
    const accountId = this.resolveOptionalAccountId(input.user, input.accountId);
    let session = input.sessionId
      ? await this.getOwnedSession(input.user, input.sessionId)
      : null;

    if (!session) {
      session = await this.prisma.assistantSession.create({
        data: {
          userId: input.user.userId,
          accountId,
          mode: AssistantSessionMode.INTERNAL_FAQ,
          provider: 'NATIVE_RAG',
          title: this.buildTitle(input.question),
        },
      });
    }

    // Historial previo de la sesión (para que el orquestador pueda resolver
    // referencias anafóricas como "esa caja", "y para pizza?", etc.) — se
    // toma ANTES de crear el mensaje del usuario actual.
    const priorMessages = await this.prisma.assistantMessage.findMany({
      where: {
        sessionId: session.id,
        status: AssistantMessageStatus.COMPLETED,
        role: { in: [AssistantMessageRole.USER, AssistantMessageRole.ASSISTANT] },
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select: { role: true, content: true },
    });

    const userMessage = await this.prisma.assistantMessage.create({
      data: {
        sessionId: session.id,
        userId: input.user.userId,
        role: AssistantMessageRole.USER,
        status: AssistantMessageStatus.COMPLETED,
        content: input.question,
      },
    });

    try {
      const history = priorMessages.map((message) => ({
        role: (message.role === AssistantMessageRole.USER ? 'user' : 'assistant') as
          | 'user'
          | 'assistant',
        content: message.content,
      }));
      // ADR-011: ADMIN/SUPPORT pasan por el asistente de datos (function
      // calling), que usa el RAG como una herramienta más; el resto de roles
      // siguen con el RAG documental directo.
      const useDataAgent = this.isDataAgentEnabled() && canUseDataAgent(input.user);
      const result: RagAnswerResult & {
        mode?: string;
        toolCalls?: DataToolCallLog[];
      } = useDataAgent
        ? await this.dataAgent.answer({ question: input.question, history, user: input.user })
        : await this.ragOrchestrator.answer({ question: input.question, history });
      const assistantMode = result.mode ?? 'RAG';
      const toolCalls = result.toolCalls ?? [];
      const latencyMs = Date.now() - startedAt;
      const answer = result.answer;
      const usage = result.usage as unknown as Record<string, any>;
      const citations = result.citations;

      const assistantMessage = await this.prisma.$transaction(async (tx) => {
        const created = await tx.assistantMessage.create({
          data: {
            sessionId: session!.id,
            role: AssistantMessageRole.ASSISTANT,
            status: AssistantMessageStatus.COMPLETED,
            content: answer,
            model: result.model,
            latencyMs,
            usage: usage as Prisma.InputJsonValue,
            rawPayload: this.shouldLogRawPayload()
              ? ({
                  nextAction: result.nextAction,
                  sourcesUsed: result.sourcesUsed,
                  singleSourceQuery: result.singleSourceQuery,
                  validationSkipped: result.validationSkipped,
                  abstained: result.abstained,
                  clarificationRequested: result.clarificationRequested,
                  assistantMode,
                  toolCalls,
                } as unknown as Prisma.InputJsonValue)
              : undefined,
          },
        });

        if (citations.length) {
          await tx.assistantCitation.createMany({
            data: citations.map((citation) => ({
              messageId: created.id,
              providerResourceId: citation.providerResourceId,
              datasetId: citation.datasetId,
              documentId: citation.documentId,
              documentName: citation.documentName,
              segmentId: citation.segmentId,
              score:
                typeof citation.score === 'number'
                  ? new Prisma.Decimal(citation.score)
                  : null,
              excerpt: citation.excerpt,
              metadata: citation.metadata as Prisma.InputJsonValue,
            })),
          });
        }

        await tx.assistantAuditEvent.create({
          data: {
            userId: input.user.userId,
            accountId,
            action: AssistantAuditAction.QUERY,
            success: true,
            latencyMs,
            provider: 'NATIVE_RAG',
            metadata: {
              sessionId: session!.id,
              userMessageId: userMessage.id,
              assistantMessageId: created.id,
              usage,
              citationCount: citations.length,
              nextAction: result.nextAction,
              sourcesUsed: result.sourcesUsed,
              abstained: result.abstained,
              clarificationRequested: result.clarificationRequested,
              assistantMode,
              // Auditoria del asistente de datos: herramientas, argumentos
              // (incluida la SQL generada) y si funcionaron.
              toolCalls,
            } as unknown as Prisma.InputJsonValue,
          },
        });

        return created;
      });

      return {
        data: {
          sessionId: session.id,
          messageId: assistantMessage.id,
          answer,
          citations,
          usage,
          latencyMs,
          providerConversationId: session.providerConversationId,
        },
      };
    } catch (error: any) {
      const latencyMs = Date.now() - startedAt;
      await this.prisma.assistantAuditEvent.create({
        data: {
          userId: input.user.userId,
          accountId,
          action: AssistantAuditAction.QUERY,
          success: false,
          latencyMs,
          provider: 'NATIVE_RAG',
          errorCode:
            error instanceof DifyRequestError
              ? String(error.statusCode ?? 'DIFY_ERROR')
              : 'ASSISTANT_ERROR',
          errorMessage: error?.message ?? 'Unknown assistant error',
          metadata: {
            sessionId: session.id,
            userMessageId: userMessage.id,
          } as Prisma.InputJsonValue,
        },
      });

      await this.prisma.assistantMessage.create({
        data: {
          sessionId: session.id,
          role: AssistantMessageRole.ASSISTANT,
          status: AssistantMessageStatus.FAILED,
          content: '',
          errorCode:
            error instanceof DifyRequestError
              ? String(error.statusCode ?? 'DIFY_ERROR')
              : 'ASSISTANT_ERROR',
          errorMessage: error?.message ?? 'Unknown assistant error',
        },
      });

      throw error;
    }
  }

  async listSessions(input: {
    user: AuthUser;
    accountId?: string | null;
    limit: number;
  }) {
    const accountId = this.resolveOptionalAccountId(input.user, input.accountId);

    const sessions = await this.prisma.assistantSession.findMany({
      where: {
        userId: input.user.userId,
        ...(accountId ? { accountId } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: input.limit,
      include: {
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    return { data: sessions };
  }

  async getSession(user: AuthUser, sessionId: string) {
    await this.getOwnedSession(user, sessionId);
    const session = await this.prisma.assistantSession.findUnique({
      where: { id: sessionId },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          include: {
            citations: true,
            feedback: {
              where: { userId: user.userId },
            },
          },
        },
      },
    });

    return { data: session };
  }

  async feedback(input: {
    user: AuthUser;
    messageId: string;
    rating: AssistantFeedbackRating;
    reason?: string | null;
    editedText?: string | null;
  }) {
    const message = await this.prisma.assistantMessage.findUnique({
      where: { id: input.messageId },
      include: { session: true },
    });

    if (!message) throw new NotFoundException('Assistant message not found');
    this.assertCanAccessSession(input.user, message.session);
    if (message.role !== AssistantMessageRole.ASSISTANT) {
      throw new BadRequestException('Feedback can only be attached to answers');
    }

    const feedback = await this.prisma.assistantFeedback.upsert({
      where: {
        messageId_userId: {
          messageId: input.messageId,
          userId: input.user.userId,
        },
      },
      create: {
        messageId: input.messageId,
        userId: input.user.userId,
        rating: input.rating,
        reason: input.reason,
        editedText: input.editedText,
      },
      update: {
        rating: input.rating,
        reason: input.reason,
        editedText: input.editedText,
      },
    });

    // Reenvia la calificacion a Dify (best-effort: si Dify no responde, el
    // feedback ya quedo guardado en Fenix, asi que no se le muestra un
    // error al usuario por esto). Se necesita el mismo "user" con el que
    // se genero el mensaje original -el dueno de la sesion, no quien
    // califica- porque Dify exige que coincidan.
    let difySyncError: string | null = null;
    if (message.providerMessageId) {
      try {
        await this.difyClient.sendMessageFeedback({
          messageId: message.providerMessageId,
          rating: input.rating === AssistantFeedbackRating.HELPFUL ? 'like' : 'dislike',
          user: `fenix:${message.session.userId}`,
          content: input.reason ?? null,
        });
      } catch (error: any) {
        difySyncError = error?.message ?? 'No se pudo sincronizar el feedback con Dify';
        this.logger.warn(
          `No se pudo sincronizar feedback con Dify (messageId=${input.messageId}): ${difySyncError}`,
        );
      }
    }

    await this.prisma.assistantAuditEvent.create({
      data: {
        userId: input.user.userId,
        accountId: message.session.accountId,
        action: AssistantAuditAction.FEEDBACK,
        success: true,
        provider: message.providerMessageId ? 'DIFY' : undefined,
        providerId: message.providerMessageId,
        errorMessage: difySyncError,
        metadata: {
          sessionId: message.sessionId,
          messageId: input.messageId,
          rating: input.rating,
          difySynced: Boolean(message.providerMessageId) && !difySyncError,
        } as Prisma.InputJsonValue,
      },
    });

    return { data: feedback };
  }

  // Cola de revision de "sugerencias": mensajes que un usuario marco como
  // NOT_HELPFUL, con la pregunta original (el mensaje anterior del usuario
  // en la misma sesion), la respuesta que dio el asistente y la respuesta
  // sugerida (el comentario opcional que el usuario escribio al calificar).
  // El admin decide desde aca si la convierte en anotacion de Dify o la
  // descarta por no aplicar.
  async listFeedbackForReview(input: {
    user: AuthUser;
    status?: AssistantFeedbackReviewStatus;
    page?: number;
    limit?: number;
  }) {
    this.assertAdminOrSalesManager(input.user);
    const page = input.page ?? 1;
    const limit = input.limit ?? 20;

    const where = {
      rating: AssistantFeedbackRating.NOT_HELPFUL,
      status: input.status,
    };

    const items = await this.prisma.assistantFeedback.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        message: { include: { session: true } },
        reviewedByUser: { select: { id: true, email: true } },
        correction: { select: { id: true, isActive: true, matchCount: true } },
      },
    });
    const total = await this.prisma.assistantFeedback.count({ where });

    const data = await Promise.all(
      items.map(async (item) => {
        const question = await this.prisma.assistantMessage.findFirst({
          where: {
            sessionId: item.message.sessionId,
            role: AssistantMessageRole.USER,
            createdAt: { lt: item.message.createdAt },
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true, content: true, createdAt: true },
        });

        return {
          id: item.id,
          rating: item.rating,
          reason: item.reason,
          editedText: item.editedText,
          status: item.status,
          createdAt: item.createdAt,
          reviewedAt: item.reviewedAt,
          reviewedBy: item.reviewedByUser,
          difyAnnotationId: item.difyAnnotationId,
          correction: item.correction,
          message: {
            id: item.message.id,
            content: item.message.content,
            createdAt: item.message.createdAt,
          },
          question,
          session: {
            id: item.message.session.id,
            title: item.message.session.title,
          },
        };
      }),
    );

    return { data, meta: { page, limit, total } };
  }

  async annotateFeedback(input: {
    user: AuthUser;
    feedbackId: string;
    question?: string | null;
    answer: string;
  }) {
    this.assertAdminOrSalesManager(input.user);

    const feedback = await this.prisma.assistantFeedback.findUnique({
      where: { id: input.feedbackId },
      include: { message: { include: { session: true } } },
    });
    if (!feedback) throw new NotFoundException('Feedback not found');
    if (feedback.status === AssistantFeedbackReviewStatus.ANNOTATED) {
      throw new BadRequestException('Este feedback ya tiene una corrección guardada');
    }

    let question = input.question?.trim();
    if (!question) {
      const previousUserMessage = await this.prisma.assistantMessage.findFirst({
        where: {
          sessionId: feedback.message.sessionId,
          role: AssistantMessageRole.USER,
          createdAt: { lt: feedback.message.createdAt },
        },
        orderBy: { createdAt: 'desc' },
      });
      question = previousUserMessage?.content?.trim();
    }
    if (!question) {
      throw new BadRequestException(
        'No se encontro la pregunta original del usuario; especifiquela manualmente',
      );
    }

    const answer = input.answer.trim();
    if (!answer) throw new BadRequestException('answer is required');

    // La correccion se guarda en Fenix (AssistantAnswerCorrection) y el
    // orquestador RAG la usa como evidencia prioritaria en preguntas
    // parecidas. Antes se creaba una anotacion en la app de chat de Dify,
    // que el RAG nativo (ADR-005) no consulta.
    const { updated, correction } = await this.prisma.$transaction(async (tx) => {
      const correction = await this.corrections.create({
        userId: input.user.userId,
        question: question!,
        answer,
        sourceFeedbackId: feedback.id,
        tx,
      });

      const updated = await tx.assistantFeedback.update({
        where: { id: input.feedbackId },
        data: {
          status: AssistantFeedbackReviewStatus.ANNOTATED,
          reviewedAt: new Date(),
          reviewedByUserId: input.user.userId,
          editedText: answer,
        },
      });

      await tx.assistantAuditEvent.create({
        data: {
          userId: input.user.userId,
          accountId: feedback.message.session.accountId,
          action: AssistantAuditAction.FEEDBACK_ANNOTATE,
          success: true,
          provider: 'FENIX',
          providerId: correction.id,
          metadata: {
            feedbackId: input.feedbackId,
            correctionId: correction.id,
            question,
            answer,
          } as Prisma.InputJsonValue,
        },
      });

      return { updated, correction };
    });

    void this.corrections.warmEmbedding(correction.id);

    return { data: { ...updated, correctionId: correction.id } };
  }

  // ---------------------------------------------------------------------
  // Correcciones (ver AssistantCorrectionsService)
  // ---------------------------------------------------------------------
  async listCorrections(input: {
    user: AuthUser;
    status?: 'active' | 'inactive' | 'all';
    search?: string | null;
    page?: number;
    limit?: number;
  }) {
    this.assertAdminOrSalesManager(input.user);
    return this.corrections.list({
      status: input.status ?? 'all',
      search: input.search,
      page: input.page ?? 1,
      limit: input.limit ?? 20,
    });
  }

  async createCorrection(input: { user: AuthUser; question: string; answer: string }) {
    this.assertAdminOrSalesManager(input.user);
    const correction = await this.corrections.create({
      userId: input.user.userId,
      question: input.question,
      answer: input.answer,
    });
    void this.corrections.warmEmbedding(correction.id);
    return { data: correction };
  }

  async updateCorrection(input: {
    user: AuthUser;
    correctionId: string;
    question?: string;
    answer?: string;
    isActive?: boolean;
  }) {
    this.assertAdminOrSalesManager(input.user);
    const correction = await this.corrections.update({
      userId: input.user.userId,
      correctionId: input.correctionId,
      question: input.question,
      answer: input.answer,
      isActive: input.isActive,
    });
    return { data: correction };
  }

  async deleteCorrection(input: { user: AuthUser; correctionId: string }) {
    this.assertAdminOrSalesManager(input.user);
    return this.corrections.remove({
      userId: input.user.userId,
      correctionId: input.correctionId,
    });
  }

  async dismissFeedback(input: { user: AuthUser; feedbackId: string }) {
    this.assertAdminOrSalesManager(input.user);

    const feedback = await this.prisma.assistantFeedback.findUnique({
      where: { id: input.feedbackId },
    });
    if (!feedback) throw new NotFoundException('Feedback not found');

    const updated = await this.prisma.assistantFeedback.update({
      where: { id: input.feedbackId },
      data: {
        status: AssistantFeedbackReviewStatus.DISMISSED,
        reviewedAt: new Date(),
        reviewedByUserId: input.user.userId,
      },
    });

    await this.prisma.assistantAuditEvent.create({
      data: {
        userId: input.user.userId,
        action: AssistantAuditAction.FEEDBACK_DISMISS,
        success: true,
        metadata: { feedbackId: input.feedbackId } as Prisma.InputJsonValue,
      },
    });

    return { data: updated };
  }

  async listKnowledgeDocuments(input: {
    user: AuthUser;
    page: number;
    limit: number;
    keyword?: string | null;
    datasetId?: string | null;
  }) {
    this.assertAdminOrSalesManager(input.user);
    const datasetId = input.datasetId ? this.getDatasetOrThrow(input.datasetId).id : undefined;
    const startedAt = Date.now();
    const response = await this.difyClient.listKnowledgeDocuments({
      page: input.page,
      limit: input.limit,
      keyword: input.keyword,
      datasetId,
    });
    await this.prisma.assistantAuditEvent.create({
      data: {
        userId: input.user.userId,
        action: AssistantAuditAction.KNOWLEDGE_LIST,
        success: true,
        latencyMs: Date.now() - startedAt,
        metadata: {
          page: input.page,
          limit: input.limit,
          keyword: input.keyword ?? null,
          datasetId: datasetId ?? null,
        } as Prisma.InputJsonValue,
      },
    });
    return response;
  }

  async uploadKnowledgeDocument(input: {
    user: AuthUser;
    file: Express.Multer.File;
  }) {
    this.assertAdminOrSalesManager(input.user);
    if (!input.file) throw new BadRequestException('File is required');
    if (input.file.mimetype !== 'application/pdf') {
      throw new BadRequestException('Only PDF files are supported for now');
    }
    const maxMb = Number(process.env.ASSISTANT_KNOWLEDGE_MAX_FILE_MB ?? '25');
    if (input.file.size > maxMb * 1024 * 1024) {
      throw new BadRequestException(`File exceeds ${maxMb}MB`);
    }

    const startedAt = Date.now();
    try {
      const response = await this.difyClient.uploadKnowledgeDocument({
        file: input.file,
      });
      await this.prisma.assistantAuditEvent.create({
        data: {
          userId: input.user.userId,
          action: AssistantAuditAction.KNOWLEDGE_UPLOAD,
          success: true,
          latencyMs: Date.now() - startedAt,
          provider: 'DIFY',
          providerId: this.stringOrNull(response.document?.id ?? response.id),
          metadata: {
            originalName: input.file.originalname,
            mimeType: input.file.mimetype,
            sizeBytes: input.file.size,
            response,
          } as Prisma.InputJsonValue,
        },
      });
      return { data: response };
    } catch (error: any) {
      await this.prisma.assistantAuditEvent.create({
        data: {
          userId: input.user.userId,
          action: AssistantAuditAction.KNOWLEDGE_UPLOAD,
          success: false,
          latencyMs: Date.now() - startedAt,
          provider: 'DIFY',
          errorCode:
            error instanceof DifyRequestError
              ? String(error.statusCode ?? 'DIFY_ERROR')
              : 'ASSISTANT_ERROR',
          errorMessage: error?.message ?? 'Unknown assistant error',
          metadata: {
            originalName: input.file.originalname,
            mimeType: input.file.mimetype,
            sizeBytes: input.file.size,
          } as Prisma.InputJsonValue,
        },
      });
      throw error;
    }
  }

  // Uso del asistente por cuenta: cuantas sesiones y mensajes genero cada
  // cuenta, y cuando fue la ultima vez que alguien de esa cuenta lo uso.
  // Incluye cuentas con cero uso (LEFT JOIN desde Account) para que se pueda
  // ver de un vistazo cuales cuentas todavia no adoptaron el asistente.
  async getUsageByAccount() {
    const rows = await this.prisma.$queryRaw<
      Array<{
        accountId: string;
        accountName: string;
        sessionCount: bigint;
        messageCount: bigint;
        lastUsedAt: Date | null;
      }>
    >`
      SELECT
        a.id AS "accountId",
        a.name AS "accountName",
        count(DISTINCT s.id) AS "sessionCount",
        count(m.id) AS "messageCount",
        max(s."createdAt") AS "lastUsedAt"
      FROM "Account" a
      LEFT JOIN "AssistantSession" s ON s."accountId" = a.id
      LEFT JOIN "AssistantMessage" m ON m."sessionId" = s.id
      GROUP BY a.id, a.name
      ORDER BY count(DISTINCT s.id) DESC, a.name ASC
    `;

    return {
      data: rows.map((row) => ({
        accountId: row.accountId,
        accountName: row.accountName,
        sessionCount: Number(row.sessionCount),
        messageCount: Number(row.messageCount),
        lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
      })),
    };
  }

  async listConfiguredKnowledgeDatasets(input: {
    user: AuthUser;
    documentsLimit?: number;
  }) {
    this.assertAdminOrSalesManager(input.user);
    const datasets = this.getConfiguredDatasets();
    const documentsLimit = input.documentsLimit ?? 20;

    // Por cada base de conocimiento configurada, traemos tambien sus
    // documentos actuales en Dify: asi, al elegir donde subir uno nuevo,
    // el admin ve de una vez que dataset es cada uno y que hay ya dentro
    // (sin tener que entrar a la interfaz de Dify).
    const datasetsWithDocuments = await Promise.all(
      datasets.map(async (dataset) => {
        try {
          const response = await this.difyClient.listKnowledgeDocuments({
            page: 1,
            limit: documentsLimit,
            datasetId: dataset.id,
          });

          const rawDocuments = Array.isArray((response as any)?.data)
            ? (response as any).data
            : [];

          const documents = rawDocuments.map((doc: any) => ({
            id: this.stringOrNull(doc?.id),
            name: this.stringOrNull(doc?.name),
            // "enabled" de Dify no baja a false cuando un documento se
            // archiva (queda con el ultimo valor que tenia); hay que
            // combinarlo con "archived" para saber si de verdad esta
            // activo, si no la SPA lo muestra como activo cuando en
            // realidad esta archivado y no responde en el asistente.
            enabled: Boolean(doc?.enabled) && !Boolean(doc?.archived),
            archived: Boolean(doc?.archived),
            wordCount:
              typeof doc?.word_count === 'number' ? doc.word_count : null,
            createdAt:
              typeof doc?.created_at === 'number'
                ? new Date(doc.created_at * 1000).toISOString()
                : null,
          }));

          const total = (response as any)?.total;

          return {
            ...dataset,
            documentCount: typeof total === 'number' ? total : documents.length,
            documents,
            documentsError: null as string | null,
          };
        } catch (error: any) {
          this.logger.error(
            `No se pudieron listar documentos del dataset ${dataset.id}: ${error?.message ?? error}`,
          );
          return {
            ...dataset,
            documentCount: null as number | null,
            documents: [] as unknown[],
            documentsError:
              error instanceof DifyRequestError
                ? error.providerMessage ?? error.message
                : 'No se pudo consultar Dify para este dataset',
          };
        }
      }),
    );

    return { data: datasetsWithDocuments };
  }

  async processKnowledgePdf(input: {
    user: AuthUser;
    file: Express.Multer.File;
    datasetId: string;
    documentName?: string | null;
    replaceDocumentId?: string | null;
    replaceDocumentName?: string | null;
  }) {
    this.assertAdminOrSalesManager(input.user);
    this.assertKnowledgePdf(input.file);

    const dataset = this.getDatasetOrThrow(input.datasetId);
    const documentName =
      this.cleanDocumentName(input.documentName) ??
      this.cleanDocumentName(input.file.originalname.replace(/\.pdf$/i, '')) ??
      input.file.originalname;
    const replaceDocumentId = this.cleanDocumentName(input.replaceDocumentId);
    let replaceDocumentName = this.cleanDocumentName(input.replaceDocumentName);
    const startedAt = Date.now();

    try {
      if (replaceDocumentId) {
        // Falla rapido (antes de gastar la llamada a OpenAI) si el documento
        // que se quiere reemplazar ya no existe en el dataset destino.
        const confirmedName = await this.assertReplaceDocumentInDataset({
          datasetId: dataset.id,
          documentId: replaceDocumentId,
        });
        replaceDocumentName = confirmedName ?? replaceDocumentName;
      }

      const rawText = await this.extractPdfText(input.file.buffer);
      const transformed = await this.transformService.transformPdfText({
        rawText,
        documentName,
        datasetName: dataset.name,
      });

      if (transformed.needsManualReview) {
        const reviewReasons: string[] = [];
        if (transformed.oversizeBlocks.length > 0) {
          reviewReasons.push(
            `${transformed.oversizeBlocks.length} subsección(es) ### superan los ${
              process.env.ASSISTANT_KNOWLEDGE_MAX_SUBSECTION_CHARS ?? '1000'
            } caracteres.`,
          );
        }
        if (transformed.contentIssues.length > 0) {
          reviewReasons.push(
            `${transformed.contentIssues.length} problema(s) de estructura (FAQs faltantes, secciones globales sin ### propio, etc.).`,
          );
        }

        const knowledgeImport = await this.prisma.assistantKnowledgeImport.create({
          data: {
            userId: input.user.userId,
            accountId: input.user.accountId ?? null,
            datasetId: dataset.id,
            datasetName: dataset.name,
            documentName,
            sourceFileName: input.file.originalname,
            sourceMimeType: input.file.mimetype,
            sourceSizeBytes: input.file.size,
            markdown: transformed.markdown,
            validationPoints: transformed.validationPoints,
            status: AssistantKnowledgeImportStatus.NEEDS_MANUAL_REVIEW,
            replacesDifyDocumentId: replaceDocumentId,
            replacesDifyDocumentName: replaceDocumentName,
            errorMessage: reviewReasons.join(' '),
          difyResponse: {
            oversizeBlocks: transformed.oversizeBlocks,
            contentIssues: transformed.contentIssues,
            replacesDifyDocumentId: replaceDocumentId,
            replacesDifyDocumentName: replaceDocumentName,
          } as Prisma.InputJsonValue,
          },
        });

        await this.auditKnowledgeProcess({
          user: input.user,
          startedAt,
          success: false,
          metadata: {
            importId: knowledgeImport.id,
            datasetId: dataset.id,
            documentName,
            oversizeBlocks: transformed.oversizeBlocks,
            contentIssues: transformed.contentIssues,
          },
          errorCode: 'NEEDS_MANUAL_REVIEW',
          errorMessage: knowledgeImport.errorMessage,
        });

        return {
          data: {
            importId: knowledgeImport.id,
            status: knowledgeImport.status,
            markdown: transformed.markdown,
            validationPoints: transformed.validationPoints,
            oversizeBlocks: transformed.oversizeBlocks,
            contentIssues: transformed.contentIssues,
            dataset,
            documentName,
            replacesDifyDocumentId: replaceDocumentId,
            replacesDifyDocumentName: replaceDocumentName,
          },
        };
      }

      const difyResponse = await this.difyClient.createKnowledgeDocumentByText({
        datasetId: dataset.id,
        name: documentName,
        text: transformed.markdown,
      });
      const difyDocumentId = this.extractDifyDocumentId(difyResponse);
      const difyBatch = this.stringOrNull(difyResponse.batch);

      if (difyDocumentId && difyBatch) {
        // Dify indexa el documento en segundo plano; hay que esperar a que
        // termine antes de poder deshabilitarlo (si no, Dify responde 400
        // "is not completed"). Con datasets Parent-child esto puede tardar
        // mas que en modo General por el paso adicional de sub-chunks.
        await this.difyClient.waitForKnowledgeDocumentIndexing({
          datasetId: dataset.id,
          batch: difyBatch,
          documentId: difyDocumentId,
        });
        await this.difyClient.updateKnowledgeDocumentStatus({
          datasetId: dataset.id,
          documentId: difyDocumentId,
          action: 'disable',
        });
      }

      const knowledgeImport = await this.prisma.assistantKnowledgeImport.create({
        data: {
          userId: input.user.userId,
          accountId: input.user.accountId ?? null,
          datasetId: dataset.id,
          datasetName: dataset.name,
          documentName,
          sourceFileName: input.file.originalname,
          sourceMimeType: input.file.mimetype,
          sourceSizeBytes: input.file.size,
          markdown: transformed.markdown,
          validationPoints: transformed.validationPoints,
          status: AssistantKnowledgeImportStatus.PENDING_APPROVAL,
          difyDocumentId,
          difyBatch,
          replacesDifyDocumentId: replaceDocumentId,
          replacesDifyDocumentName: replaceDocumentName,
          difyResponse: difyResponse as Prisma.InputJsonValue,
        },
      });

      await this.auditKnowledgeProcess({
        user: input.user,
        startedAt,
        success: true,
        providerId: difyDocumentId,
        metadata: {
          importId: knowledgeImport.id,
          datasetId: dataset.id,
          documentName,
          difyBatch,
          replacesDifyDocumentId: replaceDocumentId,
          replacesDifyDocumentName: replaceDocumentName,
          validationPointCount: transformed.validationPoints.length,
        },
      });

      return {
        data: {
          importId: knowledgeImport.id,
          status: knowledgeImport.status,
          markdown: transformed.markdown,
          validationPoints: transformed.validationPoints,
          oversizeBlocks: [],
          contentIssues: [],
          dataset,
          documentName,
          difyDocumentId,
          difyBatch,
          replacesDifyDocumentId: replaceDocumentId,
          replacesDifyDocumentName: replaceDocumentName,
        },
      };
    } catch (error: any) {
      await this.auditKnowledgeProcess({
        user: input.user,
        startedAt,
        success: false,
        errorCode:
          error instanceof DifyRequestError
            ? String(error.statusCode ?? 'DIFY_ERROR')
            : 'KNOWLEDGE_PROCESS_ERROR',
        errorMessage: error?.message ?? 'Unknown knowledge process error',
        metadata: {
          datasetId: dataset.id,
          documentName,
          originalName: input.file.originalname,
          mimeType: input.file.mimetype,
          sizeBytes: input.file.size,
        },
      });
      throw error;
    }
  }

  async approveKnowledgeImport(input: { user: AuthUser; importId: string }) {
    this.assertAdminOrSalesManager(input.user);
    const knowledgeImport = await this.prisma.assistantKnowledgeImport.findUnique({
      where: { id: input.importId },
    });
    if (!knowledgeImport) throw new NotFoundException('Knowledge import not found');
    if (knowledgeImport.status !== AssistantKnowledgeImportStatus.PENDING_APPROVAL) {
      throw new BadRequestException('Only pending imports can be approved');
    }
    if (!knowledgeImport.difyDocumentId) {
      throw new BadRequestException('Knowledge import has no Dify document id');
    }

    const startedAt = Date.now();
    const replacementAction = this.getReplacementAction();

    // El "enable" del documento nuevo y el "archive/disable" del documento
    // viejo son dos llamadas separadas a Dify: no son atomicas. Por eso
    // persistimos newDocumentEnabledAt apenas la primera tiene exito, ANTES
    // de intentar la segunda. Asi, si el archivado del viejo falla (o el
    // proceso se cae en el medio), un reintento de este mismo metodo sabe
    // que no debe volver a llamar "enable" (Dify ya lo tiene publicado) y
    // el admin puede ver en el import que el documento nuevo ya esta en
    // vivo aunque el reemplazo no se haya completado.
    let response: Record<string, any> | null = null;
    if (!knowledgeImport.newDocumentEnabledAt) {
      response = await this.difyClient.updateKnowledgeDocumentStatus({
        datasetId: knowledgeImport.datasetId,
        documentId: knowledgeImport.difyDocumentId,
        action: 'enable',
      });
      await this.prisma.assistantKnowledgeImport.update({
        where: { id: knowledgeImport.id },
        data: { newDocumentEnabledAt: new Date() },
      });
    }

    let replacementResponse: Record<string, any> | null = null;
    if (knowledgeImport.replacesDifyDocumentId) {
      try {
        replacementResponse = await this.difyClient.updateKnowledgeDocumentStatus({
          datasetId: knowledgeImport.datasetId,
          documentId: knowledgeImport.replacesDifyDocumentId,
          action: replacementAction,
        });
      } catch (error: any) {
        const replacementErrorMessage =
          error?.message ?? 'No se pudo archivar el documento anterior en Dify';

        // El documento nuevo ya quedo publicado (ver arriba). Dejamos el
        // import en PENDING_APPROVAL -no APPROVED-, pero guardamos el error
        // para que quede visible: el admin necesita saber que hay dos
        // documentos activos a la vez y puede reintentar la aprobacion
        // (el "enable" no se repetira) o resolverlo manualmente en Dify.
        await this.prisma.assistantKnowledgeImport.update({
          where: { id: knowledgeImport.id },
          data: { replacementError: String(replacementErrorMessage).slice(0, 500) },
        });

        await this.prisma.assistantAuditEvent.create({
          data: {
            userId: input.user.userId,
            accountId: input.user.accountId ?? null,
            action: AssistantAuditAction.KNOWLEDGE_APPROVE,
            success: false,
            latencyMs: Date.now() - startedAt,
            provider: 'DIFY',
            providerId: knowledgeImport.difyDocumentId,
            errorCode:
              error instanceof DifyRequestError
                ? String(error.statusCode ?? 'DIFY_ERROR')
                : 'REPLACEMENT_ARCHIVE_FAILED',
            errorMessage: replacementErrorMessage,
            metadata: {
              importId: knowledgeImport.id,
              datasetId: knowledgeImport.datasetId,
              newDocumentAlreadyEnabled: true,
              replacesDifyDocumentId: knowledgeImport.replacesDifyDocumentId,
              replacesDifyDocumentName: knowledgeImport.replacesDifyDocumentName,
              replacementAction,
            } as Prisma.InputJsonValue,
          },
        });

        throw new BadRequestException(
          `El documento nuevo ya quedo publicado en Dify, pero no se pudo archivar el documento anterior (${knowledgeImport.replacesDifyDocumentName ?? knowledgeImport.replacesDifyDocumentId}): ${replacementErrorMessage}. Puedes reintentar la aprobacion o archivar el documento anterior manualmente en Dify.`,
        );
      }
    }

    const updated = await this.prisma.assistantKnowledgeImport.update({
      where: { id: knowledgeImport.id },
      data: {
        status: AssistantKnowledgeImportStatus.APPROVED,
        approvedAt: new Date(),
        replacementAction: knowledgeImport.replacesDifyDocumentId
          ? replacementAction
          : null,
        replacementError: null,
      },
    });

    await this.prisma.assistantAuditEvent.create({
      data: {
        userId: input.user.userId,
        accountId: input.user.accountId ?? null,
        action: AssistantAuditAction.KNOWLEDGE_APPROVE,
        success: true,
        latencyMs: Date.now() - startedAt,
        provider: 'DIFY',
        providerId: knowledgeImport.difyDocumentId,
        metadata: {
          importId: knowledgeImport.id,
          datasetId: knowledgeImport.datasetId,
          response,
          replacesDifyDocumentId: knowledgeImport.replacesDifyDocumentId,
          replacesDifyDocumentName: knowledgeImport.replacesDifyDocumentName,
          replacementAction: knowledgeImport.replacesDifyDocumentId
            ? replacementAction
            : null,
          replacementResponse,
        } as Prisma.InputJsonValue,
      },
    });

    return { data: updated };
  }

  async discardKnowledgeImport(input: { user: AuthUser; importId: string }) {
    this.assertAdminOrSalesManager(input.user);
    const knowledgeImport = await this.prisma.assistantKnowledgeImport.findUnique({
      where: { id: input.importId },
    });
    if (!knowledgeImport) throw new NotFoundException('Knowledge import not found');
    if (
      knowledgeImport.status !== AssistantKnowledgeImportStatus.PENDING_APPROVAL &&
      knowledgeImport.status !== AssistantKnowledgeImportStatus.NEEDS_MANUAL_REVIEW
    ) {
      throw new BadRequestException('Only pending imports can be discarded');
    }

    let discardedDocumentResponse: Record<string, any> | null = null;

    if (knowledgeImport.difyDocumentId) {
      discardedDocumentResponse = await this.difyClient.updateKnowledgeDocumentStatus({
        datasetId: knowledgeImport.datasetId,
        documentId: knowledgeImport.difyDocumentId,
        action: 'archive',
      });
    }

    const updated = await this.prisma.assistantKnowledgeImport.update({
      where: { id: knowledgeImport.id },
      data: {
        status: AssistantKnowledgeImportStatus.DISCARDED,
        discardedAt: new Date(),
      },
    });

    await this.prisma.assistantAuditEvent.create({
      data: {
        userId: input.user.userId,
        accountId: input.user.accountId ?? null,
        action: AssistantAuditAction.KNOWLEDGE_DISCARD,
        success: true,
        provider: 'DIFY',
        providerId: knowledgeImport.difyDocumentId,
        metadata: {
          importId: knowledgeImport.id,
          datasetId: knowledgeImport.datasetId,
          difyDocumentId: knowledgeImport.difyDocumentId,
          discardedDocumentAction: knowledgeImport.difyDocumentId ? 'archive' : null,
          discardedDocumentResponse,
          replacesDifyDocumentId: knowledgeImport.replacesDifyDocumentId,
          replacesDifyDocumentName: knowledgeImport.replacesDifyDocumentName,
        } as Prisma.InputJsonValue,
      },
    });

    return { data: updated };
  }

  async listKnowledgeImports(input: {
    user: AuthUser;
    status?: AssistantKnowledgeImportStatus;
    datasetId?: string | null;
    page: number;
    limit: number;
  }) {
    this.assertAdminOrSalesManager(input.user);

    const where: Prisma.AssistantKnowledgeImportWhereInput = {};
    if (input.status) {
      where.status = input.status;
    } else {
      where.status = {
        in: [
          AssistantKnowledgeImportStatus.PENDING_APPROVAL,
          AssistantKnowledgeImportStatus.NEEDS_MANUAL_REVIEW,
        ],
      };
    }
    if (input.datasetId) {
      where.datasetId = this.getDatasetOrThrow(input.datasetId).id;
    }

    const [total, imports] = await this.prisma.$transaction([
      this.prisma.assistantKnowledgeImport.count({ where }),
      this.prisma.assistantKnowledgeImport.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (input.page - 1) * input.limit,
        take: input.limit,
        select: {
          id: true,
          datasetId: true,
          datasetName: true,
          documentName: true,
          sourceFileName: true,
          sourceSizeBytes: true,
          status: true,
          errorMessage: true,
          replacesDifyDocumentId: true,
          replacesDifyDocumentName: true,
          newDocumentEnabledAt: true,
          replacementError: true,
          createdAt: true,
          updatedAt: true,
          approvedAt: true,
          discardedAt: true,
          user: { select: { email: true } },
        },
      }),
    ]);

    return {
      data: imports,
      meta: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / input.limit)),
      },
    };
  }

  async getKnowledgeImport(input: { user: AuthUser; importId: string }) {
    this.assertAdminOrSalesManager(input.user);
    const knowledgeImport = await this.prisma.assistantKnowledgeImport.findUnique({
      where: { id: input.importId },
      include: { user: { select: { email: true } } },
    });
    if (!knowledgeImport) throw new NotFoundException('Knowledge import not found');

    const dataset = this.getConfiguredDatasets().find(
      (item) => item.id === knowledgeImport.datasetId,
    ) ?? {
      id: knowledgeImport.datasetId,
      key: knowledgeImport.datasetId,
      name: knowledgeImport.datasetName,
      description: null,
    };

    const difyResponse = (knowledgeImport.difyResponse ?? null) as Record<string, any> | null;
    const oversizeBlocks =
      knowledgeImport.status === AssistantKnowledgeImportStatus.NEEDS_MANUAL_REVIEW
        ? (difyResponse?.oversizeBlocks ?? [])
        : [];

    return {
      data: {
        importId: knowledgeImport.id,
        status: knowledgeImport.status,
        markdown: knowledgeImport.markdown,
        validationPoints: knowledgeImport.validationPoints,
        oversizeBlocks,
        dataset,
        documentName: knowledgeImport.documentName,
        sourceFileName: knowledgeImport.sourceFileName,
        sourceMimeType: knowledgeImport.sourceMimeType,
        sourceSizeBytes: knowledgeImport.sourceSizeBytes,
        difyDocumentId: knowledgeImport.difyDocumentId,
        difyBatch: knowledgeImport.difyBatch,
        replacesDifyDocumentId: knowledgeImport.replacesDifyDocumentId,
        replacesDifyDocumentName: knowledgeImport.replacesDifyDocumentName,
        replacementAction: knowledgeImport.replacementAction,
        newDocumentEnabledAt: knowledgeImport.newDocumentEnabledAt,
        replacementError: knowledgeImport.replacementError,
        errorMessage: knowledgeImport.errorMessage,
        uploadedBy: knowledgeImport.user?.email ?? null,
        createdAt: knowledgeImport.createdAt,
        updatedAt: knowledgeImport.updatedAt,
        approvedAt: knowledgeImport.approvedAt,
        discardedAt: knowledgeImport.discardedAt,
      },
    };
  }

  private async getOwnedSession(user: AuthUser, sessionId: string) {
    const session = await this.prisma.assistantSession.findUnique({
      where: { id: sessionId },
    });
    if (!session) throw new NotFoundException('Assistant session not found');
    this.assertCanAccessSession(user, session);
    return session;
  }

  private assertCanAccessSession(
    user: AuthUser,
    session: { userId: string; accountId: string | null },
  ) {
    if (session.userId !== user.userId) {
      throw new ForbiddenException('You cannot access this assistant session');
    }
    if (
      (user.role === Role.SALES || user.role === Role.SALES_MANAGER) &&
      session.accountId &&
      user.accountId !== session.accountId
    ) {
      throw new ForbiddenException('You cannot access another account context');
    }
  }

  // Todo lo administrativo del asistente/Dify (conocimiento, importaciones,
  // revision de feedback -> anotaciones) lo puede gestionar ADMIN o
  // SALES_MANAGER por igual.
  private assertAdminOrSalesManager(user: AuthUser) {
    // SUPPORT ve todo lo que ve ADMIN (herencia de roles en el backend).
    if (
      user.role !== Role.ADMIN &&
      user.role !== Role.SUPPORT &&
      user.role !== Role.SALES_MANAGER
    ) {
      throw new ForbiddenException('Only admins can manage the assistant');
    }
  }

  private assertKnowledgePdf(file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('File is required');
    if (file.mimetype !== 'application/pdf') {
      throw new BadRequestException('Only PDF files are supported');
    }
    const maxMb = Number(process.env.ASSISTANT_KNOWLEDGE_MAX_FILE_MB ?? '25');
    if (file.size > maxMb * 1024 * 1024) {
      throw new BadRequestException(`File exceeds ${maxMb}MB`);
    }
  }

  private async extractPdfText(buffer: Buffer) {
    const parser = new PDFParse({ data: new Uint8Array(buffer) });
    try {
      const result = await parser.getText();
      return result.text.trim();
    } finally {
      await parser.destroy();
    }
  }

  // 07/dic/2026: el parseo del JSON de datasets se movio a dataset-registry.ts
  // (compartido con RagOrchestratorService) para poder leer cada dataset
  // desde su propia variable de entorno (DIFY_DATASET_*) en vez de un unico
  // DIFY_KNOWLEDGE_DATASETS_JSON que supera el limite de 256 caracteres por
  // variable de algunos paneles de hosting. Se mantiene DIFY_KNOWLEDGE_DATASET_ID
  // como ultimo fallback (instalacion de un solo dataset).
  private getConfiguredDatasets() {
    let fromRegistry: ReturnType<typeof getConfiguredDatasetsFromRegistry>;
    try {
      fromRegistry = getConfiguredDatasetsFromRegistry();
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'DIFY_KNOWLEDGE_DATASETS_JSON is invalid JSON',
      );
    }
    if (fromRegistry.length > 0) return fromRegistry;

    const datasetId = process.env.DIFY_KNOWLEDGE_DATASET_ID;
    if (!datasetId) {
      throw new BadRequestException(
        'DIFY_DATASET_* (o DIFY_KNOWLEDGE_DATASETS_JSON) or DIFY_KNOWLEDGE_DATASET_ID is missing',
      );
    }

    return [
      {
        id: datasetId,
        key: 'default',
        name: process.env.DIFY_KNOWLEDGE_DATASET_NAME ?? 'Conocimiento global',
        description: null,
      },
    ];
  }

  private getDatasetOrThrow(datasetId: string) {
    const dataset = this.getConfiguredDatasets().find(
      (item) => item.id === datasetId || item.key === datasetId,
    );
    if (!dataset) throw new BadRequestException('Dataset is not configured');
    return dataset;
  }

  private cleanDocumentName(value?: string | null) {
    const clean = value?.replace(/\s+/g, ' ').trim();
    return clean || null;
  }

  // Busca un documento dentro de un dataset consultando Dify directamente
  // (no confia en lo que manda el frontend, que podria estar desactualizado
  // o llegar manipulado via una llamada directa a la API). Recorre unas
  // pocas paginas de Dify, suficiente para el volumen de documentos que
  // maneja Fenix hoy.
  private async getDatasetDocumentOrThrow(input: {
    datasetId: string;
    documentId: string;
  }): Promise<{
    id: string;
    name: string | null;
    enabled: boolean;
    archived: boolean;
  }> {
    const maxPages = 5;
    const limit = 100;
    for (let page = 1; page <= maxPages; page += 1) {
      const response = await this.difyClient.listKnowledgeDocuments({
        page,
        limit,
        datasetId: input.datasetId,
      });
      const rawDocuments = Array.isArray((response as any)?.data)
        ? (response as any).data
        : [];
      const match = rawDocuments.find(
        (doc: any) => this.stringOrNull(doc?.id) === input.documentId,
      );
      if (match) {
        return {
          id: input.documentId,
          name: this.stringOrNull(match?.name),
          enabled: Boolean(match?.enabled),
          archived: Boolean(match?.archived),
        };
      }
      if (!(response as any)?.has_more) break;
    }
    throw new BadRequestException(
      'El documento no existe en el dataset seleccionado (puede haber sido eliminado en Dify). Actualiza la lista de documentos e intenta de nuevo.',
    );
  }

  // Verifica contra Dify que el documento a reemplazar realmente exista
  // dentro del dataset destino, y devuelve el nombre real que tiene en Dify
  // (para no confiar tampoco en el nombre que mando el cliente).
  private async assertReplaceDocumentInDataset(input: {
    datasetId: string;
    documentId: string;
  }): Promise<string | null> {
    const document = await this.getDatasetDocumentOrThrow(input);
    return document.name;
  }

  // Activa o desactiva un documento existente en un dataset (sin pasar por
  // el flujo de aprobacion/reemplazo). Se usa desde el listado de
  // documentos de la SPA para que el admin pueda apagar temporalmente un
  // documento sin tener que ir a Dify directamente.
  async setKnowledgeDocumentStatus(input: {
    user: AuthUser;
    datasetId: string;
    documentId: string;
    enabled: boolean;
  }) {
    this.assertAdminOrSalesManager(input.user);
    const dataset = this.getDatasetOrThrow(input.datasetId);
    const document = await this.getDatasetDocumentOrThrow({
      datasetId: dataset.id,
      documentId: input.documentId,
    });

    if (document.archived) {
      // Un documento archivado (por ejemplo, el que quedo reemplazado en
      // una aprobacion anterior) no se puede activar/desactivar con
      // enable/disable: Dify simplemente ignora la llamada y el documento
      // sigue archivado. Sin este chequeo la SPA mostraba el boton como si
      // hubiera funcionado, sin que en realidad cambiara nada.
      throw new BadRequestException(
        `El documento "${document.name ?? input.documentId}" esta archivado en Dify y no se puede activar ni desactivar directamente. Debe des-archivarse en Dify primero.`,
      );
    }

    const startedAt = Date.now();
    const action = input.enabled ? 'enable' : 'disable';

    try {
      const response = await this.difyClient.updateKnowledgeDocumentStatus({
        datasetId: dataset.id,
        documentId: input.documentId,
        action,
      });

      await this.prisma.assistantAuditEvent.create({
        data: {
          userId: input.user.userId,
          accountId: input.user.accountId ?? null,
          action: AssistantAuditAction.KNOWLEDGE_DOCUMENT_STATUS,
          success: true,
          latencyMs: Date.now() - startedAt,
          provider: 'DIFY',
          providerId: input.documentId,
          metadata: {
            datasetId: dataset.id,
            documentName: document.name,
            action,
            response,
          } as Prisma.InputJsonValue,
        },
      });

      return {
        data: {
          id: input.documentId,
          name: document.name,
          datasetId: dataset.id,
          enabled: input.enabled,
        },
      };
    } catch (error: any) {
      await this.prisma.assistantAuditEvent.create({
        data: {
          userId: input.user.userId,
          accountId: input.user.accountId ?? null,
          action: AssistantAuditAction.KNOWLEDGE_DOCUMENT_STATUS,
          success: false,
          latencyMs: Date.now() - startedAt,
          provider: 'DIFY',
          providerId: input.documentId,
          errorCode:
            error instanceof DifyRequestError
              ? String(error.statusCode ?? 'DIFY_ERROR')
              : 'KNOWLEDGE_DOCUMENT_STATUS_ERROR',
          errorMessage: error?.message ?? 'No se pudo actualizar el estado del documento',
          metadata: {
            datasetId: dataset.id,
            documentId: input.documentId,
            action,
          } as Prisma.InputJsonValue,
        },
      });
      throw error;
    }
  }

  private extractDifyDocumentId(response: Record<string, any>) {
    return (
      this.stringOrNull(response.document?.id) ??
      this.stringOrNull(response.data?.document?.id) ??
      this.stringOrNull(response.id) ??
      this.stringOrNull(response.document_id)
    );
  }

  private getReplacementAction(): 'archive' | 'disable' {
    const value = (process.env.DIFY_KNOWLEDGE_REPLACE_OLD_ACTION ?? 'archive')
      .trim()
      .toLowerCase();
    return value === 'disable' ? 'disable' : 'archive';
  }

  private async auditKnowledgeProcess(input: {
    user: AuthUser;
    startedAt: number;
    success: boolean;
    providerId?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    metadata: Record<string, unknown>;
  }) {
    await this.prisma.assistantAuditEvent.create({
      data: {
        userId: input.user.userId,
        accountId: input.user.accountId ?? null,
        action: AssistantAuditAction.KNOWLEDGE_PROCESS,
        success: input.success,
        latencyMs: Date.now() - input.startedAt,
        provider: 'DIFY',
        providerId: input.providerId ?? null,
        errorCode: input.errorCode ?? null,
        errorMessage: input.errorMessage ?? null,
        metadata: input.metadata as Prisma.InputJsonValue,
      },
    });
  }

  private resolveOptionalAccountId(
    user: AuthUser,
    accountIdFromRequest?: string | null,
  ) {
    if (user.role === Role.SALES || user.role === Role.SALES_MANAGER) {
      if (accountIdFromRequest && accountIdFromRequest !== user.accountId) {
        throw new ForbiddenException('You cannot use another account context');
      }
      return user.accountId ?? null;
    }

    return accountIdFromRequest ?? user.accountId ?? null;
  }

  private buildTitle(question: string) {
    const clean = question.replace(/\s+/g, ' ').trim();
    return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
  }

  private stringOrNull(value: unknown) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number') return String(value);
    return null;
  }

  private isDataAgentEnabled() {
    return (process.env.ASSISTANT_DATA_AGENT_ENABLED ?? 'true').toLowerCase() !== 'false';
  }

  private shouldLogRawPayload() {
    return (process.env.ASSISTANT_LOG_PROMPTS ?? 'false').toLowerCase() ===
      'true';
  }
}
