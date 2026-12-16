import { Role } from '@prisma/client';
import { AssistantDataAgentService, buildSystemPrompt } from './assistant-data-agent.service';
import { DATA_TOOL_NAMES } from './data-tools.definitions';

const user = { userId: 'u1', role: Role.ADMIN, accountId: null };

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
}

function ragResult(answer: string) {
  return {
    answer,
    abstained: false,
    clarificationRequested: false,
    nextAction: 'responder' as const,
    sourcesUsed: ['catalogo_medidas'],
    citations: [{ providerResourceId: 'seg-1' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    model: 'gpt-4.1',
    singleSourceQuery: true,
    validationSkipped: true,
    correctionsUsed: [],
  };
}

describe('AssistantDataAgentService', () => {
  let llm: { completeWithTools: jest.Mock };
  let rag: { answer: jest.Mock };
  let tools: { execute: jest.Mock };
  let agent: AssistantDataAgentService;

  beforeEach(() => {
    llm = { completeWithTools: jest.fn() };
    rag = { answer: jest.fn() };
    tools = { execute: jest.fn() };
    agent = new AssistantDataAgentService(llm as any, rag as any, tools as any);
  });

  it('ejecuta las herramientas pedidas y responde con su resultado', async () => {
    llm.completeWithTools
      .mockResolvedValueOnce({
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            toolCall('c1', DATA_TOOL_NAMES.designApproval, {
              desde: '2026-08-16',
              hasta: '2026-12-16',
              tipo_solicitud: null,
            }),
          ],
        },
        usage: { prompt_tokens: 500, completion_tokens: 20 },
        model: 'gpt-4.1',
      })
      .mockResolvedValueOnce({
        message: { role: 'assistant', content: 'Laura tiene la tasa más alta: 73,8 %.' },
        usage: { prompt_tokens: 700, completion_tokens: 40 },
        model: 'gpt-4.1',
      });
    tools.execute.mockResolvedValue({ content: '{"comerciales":[]}', ok: true });

    const result = await agent.answer({ question: '¿Quién aprueba más?', history: [], user });

    expect(tools.execute).toHaveBeenCalledWith(
      DATA_TOOL_NAMES.designApproval,
      { desde: '2026-08-16', hasta: '2026-12-16', tipo_solicitud: null },
      user,
    );
    const secondCallMessages = llm.completeWithTools.mock.calls[1][0].messages;
    expect(secondCallMessages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: '{"comerciales":[]}',
    });
    expect(result.answer).toBe('Laura tiene la tasa más alta: 73,8 %.');
    expect(result.mode).toBe('DATA_AGENT');
    expect(result.toolCalls).toHaveLength(1);
    expect(result.usage.total_tokens).toBe(1260);
    expect(rag.answer).not.toHaveBeenCalled();
  });

  it('pregunta solo documental: devuelve el RAG tal cual con la pregunta original', async () => {
    llm.completeWithTools.mockResolvedValueOnce({
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [toolCall('c1', DATA_TOOL_NAMES.docs, { pregunta: 'medidas caja pizza 33' })],
      },
      usage: { prompt_tokens: 400, completion_tokens: 10 },
      model: 'gpt-4.1',
    });
    rag.answer.mockResolvedValue(ragResult('La caja de 33 mide...'));
    const history = [{ role: 'user' as const, content: 'hola' }];

    const result = await agent.answer({ question: '¿Y la de 33?', history, user });

    expect(rag.answer).toHaveBeenCalledWith({ question: '¿Y la de 33?', history });
    expect(llm.completeWithTools).toHaveBeenCalledTimes(1);
    expect(result.answer).toBe('La caja de 33 mide...');
    expect(result.citations).toHaveLength(1);
    expect(result.mode).toBe('DOCS_ONLY');
    expect(result.usage.total_tokens).toBe(520);
  });

  it('devuelve el error de la herramienta al modelo para que reintente', async () => {
    llm.completeWithTools
      .mockResolvedValueOnce({
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [toolCall('c1', DATA_TOOL_NAMES.sql, { sql: 'DELETE FROM x', proposito: 'p' })],
        },
        usage: null,
        model: 'gpt-4.1',
      })
      .mockResolvedValueOnce({
        message: { role: 'assistant', content: 'Respuesta' },
        usage: null,
        model: 'gpt-4.1',
      });
    tools.execute.mockResolvedValue({ content: '{"error":"solo lectura"}', ok: false });

    const result = await agent.answer({ question: 'x', history: [], user });

    expect(result.toolCalls[0].ok).toBe(false);
    expect(llm.completeWithTools.mock.calls[1][0].messages.at(-1).content).toContain('solo lectura');
  });

  it('fuerza una respuesta final al llegar al límite de vueltas', async () => {
    llm.completeWithTools.mockImplementation(async (input: { toolChoice?: string }) =>
      input.toolChoice === 'none'
        ? { message: { role: 'assistant', content: 'Final' }, usage: null, model: 'gpt-4.1' }
        : {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [toolCall('c', DATA_TOOL_NAMES.sql, { sql: 'SELECT 1', proposito: 'p' })],
            },
            usage: null,
            model: 'gpt-4.1',
          },
    );
    tools.execute.mockResolvedValue({ content: '{}', ok: true });

    const result = await agent.answer({ question: 'x', history: [], user });

    expect(result.answer).toBe('Final');
    expect(llm.completeWithTools).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolChoice: 'none' }),
    );
  });

  it('el prompt lleva la fecha de hoy en Madrid', () => {
    expect(buildSystemPrompt(new Date('2026-12-16T23:30:00Z'))).toContain('2026-12-17');
  });
});
