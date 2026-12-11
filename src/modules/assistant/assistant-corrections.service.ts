import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { AssistantAuditAction, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { RagLlmClient } from './rag/rag-llm.client';
import {
  MatchedCorrection,
  selectMatchingCorrections,
} from './rag/correction-matching';

/**
 * Correcciones de respuestas del asistente (AssistantAnswerCorrection).
 *
 * Se crean al revisar un feedback negativo ("anotar") o a mano, y el
 * orquestador RAG las usa como evidencia prioritaria cuando la pregunta
 * resuelta se parece a la pregunta corregida (similitud coseno de
 * embeddings). Sustituye a las anotaciones de Dify, que el RAG nativo no
 * consulta.
 *
 * Los embeddings se calculan de forma perezosa: una corrección sin
 * embedding (recién migrada, o cuya pregunta se editó) o con un modelo
 * distinto al configurado se recalcula la próxima vez que se busca.
 */
@Injectable()
export class AssistantCorrectionsService {
  private readonly logger = new Logger(AssistantCorrectionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: RagLlmClient,
  ) {}

  private get minSimilarity() {
    return Number(process.env.RAG_CORRECTION_MIN_SIMILARITY ?? '0.82');
  }

  private get maxResults() {
    return Number(process.env.RAG_CORRECTION_MAX_RESULTS ?? '3');
  }

  isEnabled() {
    return process.env.RAG_CORRECTIONS_ENABLED !== 'false';
  }

  /**
   * Correcciones activas parecidas a `question`. Lanza si falla el cálculo
   * de embeddings; el orquestador lo captura y sigue sin correcciones.
   */
  async findRelevant(question: string): Promise<{
    matches: MatchedCorrection[];
    embeddingUsage: Record<string, any> | null;
  }> {
    if (!this.isEnabled() || !question.trim()) {
      return { matches: [], embeddingUsage: null };
    }

    const corrections = await this.prisma.assistantAnswerCorrection.findMany({
      where: { isActive: true },
      select: {
        id: true,
        question: true,
        answer: true,
        embedding: true,
        embeddingModel: true,
      },
    });
    if (!corrections.length) return { matches: [], embeddingUsage: null };

    const model = this.llm.getEmbeddingModel();
    const stale = corrections.filter(
      (correction) => !correction.embedding.length || correction.embeddingModel !== model,
    );

    // Una sola llamada: la pregunta actual + las correcciones pendientes.
    const { embeddings, usage } = await this.llm.embed([
      question,
      ...stale.map((correction) => correction.question),
    ]);
    const [queryEmbedding, ...staleEmbeddings] = embeddings;

    if (stale.length) {
      await Promise.all(
        stale.map((correction, index) => {
          correction.embedding = staleEmbeddings[index];
          correction.embeddingModel = model;
          return this.prisma.assistantAnswerCorrection.update({
            where: { id: correction.id },
            data: { embedding: staleEmbeddings[index], embeddingModel: model },
          });
        }),
      );
    }

    const matches = selectMatchingCorrections(queryEmbedding, corrections, {
      minSimilarity: this.minSimilarity,
      maxResults: this.maxResults,
    });

    return { matches, embeddingUsage: usage };
  }

  async markMatched(ids: string[]) {
    if (!ids.length) return;
    await this.prisma.assistantAnswerCorrection.updateMany({
      where: { id: { in: ids } },
      data: { matchCount: { increment: 1 }, lastMatchedAt: new Date() },
    });
  }

  async create(input: {
    userId: string;
    question: string;
    answer: string;
    sourceFeedbackId?: string | null;
    tx?: Prisma.TransactionClient;
  }) {
    const question = input.question.trim();
    const answer = input.answer.trim();
    if (!question) throw new BadRequestException('question is required');
    if (!answer) throw new BadRequestException('answer is required');

    const db = input.tx ?? this.prisma;
    const correction = await db.assistantAnswerCorrection.create({
      data: {
        question,
        answer,
        embedding: [],
        sourceFeedbackId: input.sourceFeedbackId ?? null,
        createdByUserId: input.userId,
        updatedByUserId: input.userId,
      },
    });

    await db.assistantAuditEvent.create({
      data: {
        userId: input.userId,
        action: AssistantAuditAction.CORRECTION_CREATE,
        success: true,
        provider: 'FENIX',
        providerId: correction.id,
        metadata: {
          correctionId: correction.id,
          sourceFeedbackId: input.sourceFeedbackId ?? null,
          question,
          answer,
        } as Prisma.InputJsonValue,
      },
    });

    return correction;
  }

  /**
   * Calcula el embedding de una corrección recién creada o editada, para que
   * la primera consulta no tenga que hacerlo. Si falla, se reintenta solo en
   * la siguiente búsqueda.
   */
  async warmEmbedding(correctionId: string) {
    try {
      const correction = await this.prisma.assistantAnswerCorrection.findUnique({
        where: { id: correctionId },
        select: { question: true },
      });
      if (!correction) return;
      const { embeddings, model } = await this.llm.embed([correction.question]);
      await this.prisma.assistantAnswerCorrection.update({
        where: { id: correctionId },
        data: { embedding: embeddings[0], embeddingModel: model },
      });
    } catch (error: any) {
      this.logger.warn(
        `No se pudo calcular el embedding de la correccion ${correctionId}: ${error?.message ?? error}`,
      );
    }
  }

  async list(input: {
    status?: 'active' | 'inactive' | 'all';
    search?: string | null;
    page: number;
    limit: number;
  }) {
    const where: Prisma.AssistantAnswerCorrectionWhereInput = {};
    if (input.status === 'active') where.isActive = true;
    if (input.status === 'inactive') where.isActive = false;
    const search = input.search?.trim();
    if (search) {
      where.OR = [
        { question: { contains: search, mode: 'insensitive' } },
        { answer: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.assistantAnswerCorrection.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip: (input.page - 1) * input.limit,
        take: input.limit,
        select: {
          id: true,
          question: true,
          answer: true,
          isActive: true,
          sourceFeedbackId: true,
          matchCount: true,
          lastMatchedAt: true,
          createdAt: true,
          updatedAt: true,
          createdByUser: { select: { id: true, email: true } },
        },
      }),
      this.prisma.assistantAnswerCorrection.count({ where }),
    ]);

    return { data: items, meta: { page: input.page, limit: input.limit, total } };
  }

  async update(input: {
    userId: string;
    correctionId: string;
    question?: string;
    answer?: string;
    isActive?: boolean;
  }) {
    const existing = await this.prisma.assistantAnswerCorrection.findUnique({
      where: { id: input.correctionId },
    });
    if (!existing) throw new NotFoundException('Corrección no encontrada');

    const data: Prisma.AssistantAnswerCorrectionUpdateInput = {
      updatedByUserId: input.userId,
    };
    const question = input.question?.trim();
    const answer = input.answer?.trim();
    if (input.question !== undefined) {
      if (!question) throw new BadRequestException('question no puede quedar vacía');
      if (question !== existing.question) {
        data.question = question;
        // La pregunta cambió: el embedding anterior ya no sirve.
        data.embedding = [];
        data.embeddingModel = null;
      }
    }
    if (input.answer !== undefined) {
      if (!answer) throw new BadRequestException('answer no puede quedar vacía');
      data.answer = answer;
    }
    if (input.isActive !== undefined) data.isActive = input.isActive;

    const updated = await this.prisma.assistantAnswerCorrection.update({
      where: { id: input.correctionId },
      data,
    });

    await this.prisma.assistantAuditEvent.create({
      data: {
        userId: input.userId,
        action: AssistantAuditAction.CORRECTION_UPDATE,
        success: true,
        provider: 'FENIX',
        providerId: updated.id,
        metadata: {
          correctionId: updated.id,
          changes: {
            question: input.question !== undefined ? question : undefined,
            answer: input.answer !== undefined ? answer : undefined,
            isActive: input.isActive,
          },
        } as Prisma.InputJsonValue,
      },
    });

    if (data.embedding) void this.warmEmbedding(updated.id);

    return updated;
  }

  async remove(input: { userId: string; correctionId: string }) {
    const existing = await this.prisma.assistantAnswerCorrection.findUnique({
      where: { id: input.correctionId },
    });
    if (!existing) throw new NotFoundException('Corrección no encontrada');

    await this.prisma.assistantAnswerCorrection.delete({ where: { id: input.correctionId } });

    await this.prisma.assistantAuditEvent.create({
      data: {
        userId: input.userId,
        action: AssistantAuditAction.CORRECTION_DELETE,
        success: true,
        provider: 'FENIX',
        providerId: existing.id,
        metadata: {
          correctionId: existing.id,
          sourceFeedbackId: existing.sourceFeedbackId,
          question: existing.question,
          answer: existing.answer,
        } as Prisma.InputJsonValue,
      },
    });

    return { data: { id: existing.id, deleted: true } };
  }
}
