import { NotFoundException } from '@nestjs/common';
import { AssistantCorrectionsService } from './assistant-corrections.service';

function buildPrismaMock(corrections: any[]) {
  return {
    assistantAnswerCorrection: {
      findMany: jest.fn().mockResolvedValue(corrections),
      findUnique: jest.fn(),
      update: jest.fn().mockImplementation(({ where, data }) => ({ id: where.id, ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockImplementation(({ data }) => ({ id: 'new-id', ...data })),
      delete: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
    },
    assistantAuditEvent: { create: jest.fn() },
  };
}

function buildLlmMock(vectors: number[][]) {
  return {
    getEmbeddingModel: jest.fn().mockReturnValue('text-embedding-3-small'),
    embed: jest.fn().mockResolvedValue({
      embeddings: vectors,
      usage: { total_tokens: 10 },
      model: 'text-embedding-3-small',
    }),
  };
}

describe('AssistantCorrectionsService', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('no consulta nada si no hay correcciones activas', async () => {
    const prisma = buildPrismaMock([]);
    const llm = buildLlmMock([]);
    const service = new AssistantCorrectionsService(prisma as any, llm as any);

    const result = await service.findRelevant('¿Cuál es el plazo?');

    expect(result.matches).toEqual([]);
    expect(llm.embed).not.toHaveBeenCalled();
  });

  it('calcula en una sola llamada la consulta y las correcciones sin embedding, y las guarda', async () => {
    const prisma = buildPrismaMock([
      {
        id: 'ok',
        question: 'q1',
        answer: 'r1',
        embedding: [0, 1],
        embeddingModel: 'text-embedding-3-small',
      },
      { id: 'pendiente', question: 'q2', answer: 'r2', embedding: [], embeddingModel: null },
      {
        id: 'otro-modelo',
        question: 'q3',
        answer: 'r3',
        embedding: [1, 0],
        embeddingModel: 'modelo-viejo',
      },
    ]);
    // consulta, pendiente, otro-modelo
    const llm = buildLlmMock([
      [1, 0],
      [1, 0.05],
      [0.2, 1],
    ]);
    const service = new AssistantCorrectionsService(prisma as any, llm as any);

    const result = await service.findRelevant('pregunta');

    expect(llm.embed).toHaveBeenCalledTimes(1);
    expect(llm.embed).toHaveBeenCalledWith(['pregunta', 'q2', 'q3']);
    expect(prisma.assistantAnswerCorrection.update).toHaveBeenCalledTimes(2);
    expect(result.matches.map((match) => match.id)).toEqual(['pendiente']);
  });

  it('respeta RAG_CORRECTIONS_ENABLED=false', async () => {
    process.env.RAG_CORRECTIONS_ENABLED = 'false';
    const prisma = buildPrismaMock([
      { id: 'a', question: 'q', answer: 'r', embedding: [1], embeddingModel: 'x' },
    ]);
    const llm = buildLlmMock([[1]]);
    const service = new AssistantCorrectionsService(prisma as any, llm as any);

    const result = await service.findRelevant('pregunta');

    expect(result.matches).toEqual([]);
    expect(prisma.assistantAnswerCorrection.findMany).not.toHaveBeenCalled();
  });

  it('al cambiar la pregunta borra el embedding para recalcularlo', async () => {
    const prisma = buildPrismaMock([]);
    prisma.assistantAnswerCorrection.findUnique.mockResolvedValue({
      id: 'c1',
      question: 'antigua',
      answer: 'r',
    });
    const llm = buildLlmMock([[1, 0]]);
    const service = new AssistantCorrectionsService(prisma as any, llm as any);

    await service.update({ userId: 'u1', correctionId: 'c1', question: 'nueva' });

    const firstUpdate = prisma.assistantAnswerCorrection.update.mock.calls[0][0];
    expect(firstUpdate.data).toMatchObject({
      question: 'nueva',
      embedding: [],
      embeddingModel: null,
    });
  });

  it('al cambiar solo la respuesta conserva el embedding', async () => {
    const prisma = buildPrismaMock([]);
    prisma.assistantAnswerCorrection.findUnique.mockResolvedValue({
      id: 'c1',
      question: 'misma',
      answer: 'vieja',
    });
    const service = new AssistantCorrectionsService(prisma as any, buildLlmMock([]) as any);

    await service.update({ userId: 'u1', correctionId: 'c1', answer: 'nueva respuesta' });

    const data = prisma.assistantAnswerCorrection.update.mock.calls[0][0].data;
    expect(data.answer).toBe('nueva respuesta');
    expect(data).not.toHaveProperty('embedding');
  });

  it('lanza NotFound al editar una corrección inexistente', async () => {
    const prisma = buildPrismaMock([]);
    prisma.assistantAnswerCorrection.findUnique.mockResolvedValue(null);
    const service = new AssistantCorrectionsService(prisma as any, buildLlmMock([]) as any);

    await expect(
      service.update({ userId: 'u1', correctionId: 'x', answer: 'r' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
