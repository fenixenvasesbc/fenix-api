import { RagOrchestratorService } from './rag-orchestrator.service';
import { CORRECTIONS_EVIDENCE_HEADER } from './correction-matching';

const basePlan = {
  resolved_question: '¿Cuál es el pedido mínimo de vasos?',
  clarification_required: false,
  clarification_question: null as string | null,
  requires_clarification: false,
  requires_exhaustive_retrieval: false,
  catalogo_medidas_required: true,
  catalogo_medidas_query: 'pedido mínimo vasos',
  producto_impresion_required: false,
  producto_impresion_query: null,
  operaciones_facturacion_required: false,
  operaciones_facturacion_query: null,
  general_required: false,
  general_query: null,
};

const longDocument = 'Documento: el pedido mínimo de vasos es de 5.000 unidades. '.repeat(10);

function build(options: {
  corrections?: any;
  plan?: Partial<typeof basePlan>;
}) {
  const llm = {
    completeStructured: jest.fn().mockImplementation(({ node }) => {
      if (node === 'RESOLVER Y PLANIFICAR EVIDENCIA') {
        return Promise.resolve({ data: { ...basePlan, ...options.plan }, usage: null, model: 'm' });
      }
      return Promise.resolve({ data: { valid: true, reason: '', final_sufficient: true }, usage: null, model: 'm' });
    }),
    completeText: jest.fn().mockResolvedValue({ text: 'respuesta', usage: null, model: 'm' }),
  };
  const dify = {
    retrieveFromDataset: jest.fn().mockResolvedValue({
      records: [
        {
          score: 0.8,
          segment: {
            id: 'seg-1',
            document_id: 'doc-1',
            document: { name: 'Catálogo' },
            content: longDocument,
          },
        },
      ],
    }),
  };
  const corrections = options.corrections ?? {
    findRelevant: jest.fn().mockResolvedValue({ matches: [], embeddingUsage: null }),
    markMatched: jest.fn().mockResolvedValue(undefined),
  };

  return {
    service: new RagOrchestratorService(dify as any, llm as any, corrections as any),
    llm,
    corrections,
  };
}

describe('RagOrchestratorService + correcciones', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.DIFY_DATASET_CATALOGO_MEDIDAS = 'dataset-catalogo';
    process.env.DIFY_DATASET_PRODUCTO_IMPRESION = 'dataset-producto';
    process.env.DIFY_DATASET_OPERACIONES_FACTURACION = 'dataset-operaciones';
    process.env.DIFY_DATASET_BASE_AGENTE = 'dataset-base';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('antepone las correcciones a la evidencia, las cita y registra su uso', async () => {
    const corrections = {
      findRelevant: jest.fn().mockResolvedValue({
        matches: [
          {
            id: 'corr-1',
            question: '¿Pedido mínimo de vasos?',
            answer: 'El pedido mínimo de vasos es de 3.000 unidades.',
            similarity: 0.93,
          },
        ],
        embeddingUsage: null,
      }),
      markMatched: jest.fn().mockResolvedValue(undefined),
    };
    const { service, llm } = build({ corrections });

    const result = await service.answer({ question: '¿y de vasos?', history: [] });

    expect(corrections.findRelevant).toHaveBeenCalledWith(basePlan.resolved_question);
    const generatePrompt: string = llm.completeText.mock.calls[0][0].userPrompt;
    expect(generatePrompt).toContain(CORRECTIONS_EVIDENCE_HEADER);
    expect(generatePrompt.indexOf(CORRECTIONS_EVIDENCE_HEADER)).toBeLessThan(
      generatePrompt.indexOf('Documento: el pedido mínimo'),
    );
    expect(result.citations[0]).toMatchObject({
      providerResourceId: 'correction:corr-1',
      metadata: { sourceKey: 'correction', correctionId: 'corr-1' },
    });
    expect(result.correctionsUsed).toEqual([{ id: 'corr-1', similarity: 0.93 }]);
    expect(corrections.markMatched).toHaveBeenCalledWith(['corr-1']);
  });

  it('sigue sin correcciones si la búsqueda falla', async () => {
    const corrections = {
      findRelevant: jest.fn().mockRejectedValue(new Error('OpenAI caído')),
      markMatched: jest.fn(),
    };
    const { service, llm } = build({ corrections });

    const result = await service.answer({ question: '¿Pedido mínimo?', history: [] });

    expect(result.answer).toBe('respuesta');
    expect(result.correctionsUsed).toEqual([]);
    expect(llm.completeText.mock.calls[0][0].userPrompt).not.toContain(
      CORRECTIONS_EVIDENCE_HEADER,
    );
  });

  it('sin correcciones la evidencia queda igual que antes', async () => {
    const { service, llm } = build({});

    await service.answer({ question: '¿Pedido mínimo?', history: [] });

    const prompt: string = llm.completeText.mock.calls[0][0].userPrompt;
    expect(prompt).not.toContain('EVIDENCIA DOCUMENTAL:');
    expect(prompt).toContain('Documento: el pedido mínimo');
  });

  it('no busca correcciones si el plan pide aclaración', async () => {
    const { service, corrections } = build({
      plan: { clarification_required: true, clarification_question: '¿Qué producto?' },
    });

    const result = await service.answer({ question: '¿Y eso?', history: [] });

    expect(result.clarificationRequested).toBe(true);
    expect(corrections.findRelevant).not.toHaveBeenCalled();
  });
});
