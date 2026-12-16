import { Injectable, Logger } from '@nestjs/common';
import { RagLlmClient } from '../rag/rag-llm.client';
import { RagAnswerResult, RagOrchestratorService } from '../rag/rag-orchestrator.service';
import { DATA_TOOLS, DATA_TOOL_NAMES } from './data-tools.definitions';
import { AssistantDataToolsService, DataToolUser } from './assistant-data-tools.service';
import { summarizeLlmUsage } from './usage';

type ConversationTurn = { role: 'user' | 'assistant'; content: string };

export type DataToolCallLog = {
  iteration: number;
  name: string;
  arguments: Record<string, unknown> | string;
  ok: boolean;
  latencyMs: number;
  meta?: Record<string, unknown>;
};

export type DataAgentResult = RagAnswerResult & {
  mode: 'DATA_AGENT' | 'DOCS_ONLY';
  toolCalls: DataToolCallLog[];
};

const MAX_ITERATIONS = Number(process.env.ASSISTANT_DATA_MAX_TOOL_ITERATIONS ?? '5');
const MAX_HISTORY_TURNS = Number(process.env.RAG_MAX_HISTORY_TURNS ?? '6');

/**
 * Asistente de datos (ADR-011): bucle de function calling sobre OpenAI para
 * ADMIN/SUPPORT. El modelo decide qué herramientas usar; las ejecuta
 * AssistantDataToolsService y el modelo redacta la respuesta solo con sus
 * resultados.
 *
 * La documentación sigue pasando por el RAG nativo (RagOrchestratorService)
 * como herramienta `consultar_documentacion`. Si en la PRIMERA vuelta el
 * modelo solo pide esa herramienta (pregunta puramente documental), se
 * devuelve la respuesta del RAG tal cual con la pregunta original: mismo
 * comportamiento que antes (citas, abstención, validación), con una sola
 * llamada extra al modelo.
 */
@Injectable()
export class AssistantDataAgentService {
  private readonly logger = new Logger(AssistantDataAgentService.name);

  constructor(
    private readonly llm: RagLlmClient,
    private readonly ragOrchestrator: RagOrchestratorService,
    private readonly tools: AssistantDataToolsService,
  ) {}

  async answer(input: {
    question: string;
    history: ConversationTurn[];
    user: DataToolUser;
    now?: Date;
  }): Promise<DataAgentResult> {
    const history = input.history.slice(-MAX_HISTORY_TURNS);
    const messages: Array<Record<string, any>> = [
      { role: 'system', content: buildSystemPrompt(input.now ?? new Date()) },
      ...history.map((turn) => ({ role: turn.role, content: turn.content })),
      { role: 'user', content: input.question },
    ];

    const usages: Array<Record<string, any> | null> = [];
    const toolCalls: DataToolCallLog[] = [];
    let ragResult: RagAnswerResult | null = null;
    let model = '';

    for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
      const response = await this.llm.completeWithTools({
        node: 'ASISTENTE_DATOS',
        messages,
        tools: DATA_TOOLS,
      });
      usages.push(response.usage);
      model = response.model;

      const calls = response.message.tool_calls ?? [];
      if (!calls.length) {
        return this.finish({
          answer: response.message.content?.trim() || 'No he podido generar una respuesta.',
          usages,
          model,
          toolCalls,
          ragResult,
        });
      }

      // Pregunta solo documental: devolver el RAG tal cual.
      if (
        iteration === 0 &&
        calls.length === 1 &&
        calls[0].function.name === DATA_TOOL_NAMES.docs
      ) {
        const startedAt = Date.now();
        const rag = await this.ragOrchestrator.answer({
          question: input.question,
          history: input.history,
        });
        toolCalls.push({
          iteration,
          name: DATA_TOOL_NAMES.docs,
          arguments: safeParse(calls[0].function.arguments),
          ok: true,
          latencyMs: Date.now() - startedAt,
          meta: { passthrough: true },
        });
        const usage = summarizeLlmUsage([...usages, rag.usage]);
        return {
          ...rag,
          usage: { ...rag.usage, agent: usages[0], ...usage } as RagAnswerResult['usage'],
          mode: 'DOCS_ONLY',
          toolCalls,
        };
      }

      messages.push(response.message);
      const results = await Promise.all(
        calls.map(async (call) => {
          const startedAt = Date.now();
          const args = safeParse(call.function.arguments);
          let content: string;
          let ok = true;
          let meta: Record<string, unknown> | undefined;

          if (typeof args === 'string') {
            content = JSON.stringify({ error: 'Los argumentos no son JSON válido.' });
            ok = false;
          } else if (call.function.name === DATA_TOOL_NAMES.docs) {
            const rag = await this.ragOrchestrator.answer({
              question: String(args.pregunta ?? input.question),
              history,
            });
            ragResult = rag;
            usages.push(rag.usage as Record<string, any>);
            content = JSON.stringify({
              respuesta: rag.answer,
              sinEvidenciaSuficiente: rag.abstained,
              pideAclaracion: rag.clarificationRequested,
            });
          } else {
            const result = await this.tools.execute(call.function.name, args, input.user);
            content = result.content;
            ok = result.ok;
            meta = result.meta;
          }

          toolCalls.push({
            iteration,
            name: call.function.name,
            arguments: args,
            ok,
            latencyMs: Date.now() - startedAt,
            ...(meta ? { meta } : {}),
          });
          return { role: 'tool', tool_call_id: call.id, content };
        }),
      );
      messages.push(...results);
    }

    // Límite de vueltas: forzar una respuesta con lo que ya hay.
    this.logger.warn(`Data agent reached ${MAX_ITERATIONS} tool iterations; forcing final answer`);
    const final = await this.llm.completeWithTools({
      node: 'ASISTENTE_DATOS_FINAL',
      messages,
      tools: DATA_TOOLS,
      toolChoice: 'none',
    });
    usages.push(final.usage);
    return this.finish({
      answer: final.message.content?.trim() || 'No he podido completar el análisis con los datos disponibles.',
      usages,
      model: final.model,
      toolCalls,
      ragResult,
    });
  }

  private finish(input: {
    answer: string;
    usages: Array<Record<string, any> | null>;
    model: string;
    toolCalls: DataToolCallLog[];
    ragResult: RagAnswerResult | null;
  }): DataAgentResult {
    const rag = input.ragResult;
    return {
      answer: input.answer,
      abstained: false,
      clarificationRequested: false,
      nextAction: 'responder',
      sourcesUsed: rag?.sourcesUsed ?? [],
      citations: rag?.citations ?? [],
      usage: summarizeLlmUsage(input.usages),
      model: input.model,
      singleSourceQuery: false,
      validationSkipped: true,
      correctionsUsed: rag?.correctionsUsed ?? [],
      mode: 'DATA_AGENT',
      toolCalls: input.toolCalls,
    };
  }
}

function safeParse(raw: string): Record<string, any> | string {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : raw;
  } catch {
    return raw;
  }
}

export function buildSystemPrompt(now: Date) {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const weekday = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', weekday: 'long' }).format(now);

  return `Eres el asistente interno de Fenix, el CRM de una empresa de envases y cajas impresas. Hablas con un administrador.
Hoy es ${weekday} ${today} (Europe/Madrid). Interpreta "este mes", "últimos 4 meses", "la semana pasada", etc. respecto a esa fecha y en hora de Madrid.

Cómo trabajar:
- Para cualquier dato del negocio (comerciales, leads, mensajes, bocetos, campañas, inversión, fichajes) usa las herramientas. NUNCA inventes ni estimes cifras: cada número de tu respuesta debe salir del resultado de una herramienta.
- Elige la herramienta específica si existe; usa consulta_sql solo para lo que no cubren. Si una herramienta devuelve "error", corrige y reintenta.
- Para preguntas sobre productos, catálogo, medidas, impresión, procesos o normas usa consultar_documentacion.
- En Fenix "campaña" puede ser (1) una campaña de CAPTACIÓN de Meta / familia de inversión (landing), medida con reporte_roi_captacion, o (2) una campaña AUTOMÁTICA de WhatsApp (reenganche, recordatorio de repetición, regla de etiqueta), medida con respuesta_campanas_automaticas. Si la pregunta no deja claro cuál, y no puedes responder ambas de forma breve, pregunta cuál quiere. "Rendimiento" de captación = coste por lead y conversión a boceto aprobado, salvo que pida otra cosa.
- Si una pregunta es ambigua en algo que cambia el resultado (qué cuenta como aprobado, el periodo exacto), elige la interpretación más razonable y dila explícitamente; pregunta solo si de verdad no puedes elegir.

Formato de la respuesta (en español):
- Empieza por la respuesta directa (quién/cuál y la cifra principal).
- Luego, si aporta, una tabla breve con el ranking o el desglose.
- Termina con una línea en cursiva con la definición y el periodo usados (p. ej. "_Tasa = aprobados / solicitados, bocetos creados del 2026-08-16 al 2026-12-16._") y cualquier salvedad relevante (pocos casos, periodo aún abierto, datos que no existen antes de cierta fecha).
- No muestres la SQL ni nombres de herramientas salvo que te lo pidan.`;
}
