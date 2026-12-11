# Asistente interno

## Objetivo

El asistente permite a los usuarios de Fenix consultar el conocimiento interno de la empresa (catálogo y medidas, producto e impresión, operaciones y facturación, base del agente) desde la SPA, sin exponer credenciales de OpenAI ni de Dify en el frontend.

Alcance:

- preguntas y respuestas en español, basadas solo en la documentación cargada;
- sin acciones automáticas, sin envío de mensajes a clientes y sin modificar el CRM;
- pantalla `/dashboard/asistente` y chat flotante en `/dashboard/messages` (se abre sin abandonar la conversación activa).

La carga y aprobación de documentos se describe en [16b](./16b-assistant-knowledge-import.md).

## Arquitectura (RAG nativo, ADR-005)

```text
Fenix SPA
  -> Fenix API (módulo assistant)
       -> OpenAI (planificación, evaluación, generación, validación)
       -> Dify Knowledge Retrieval API (solo recuperación de fragmentos)
```

El razonamiento y la generación viven en `fenix-api` (`rag/rag-orchestrator.service.ts`); Dify se usa solo como base de conocimiento. No se usa el chat de Dify. Las sesiones se guardan con `provider = 'NATIVE_RAG'`.

Flujo de una respuesta:

1. **Resolver y planificar** (LLM, salida JSON): resuelve referencias al historial reciente y decide qué fuentes consultar, con una búsqueda por fuente. Si la pregunta es ambigua sin remedio, pide aclaración.
2. **Recuperar** en paralelo de las fuentes elegidas.
3. **Evaluar suficiencia** (regla por longitud de evidencia). Según el resultado:
   - **responder**: responde directamente;
   - **buscar más**: búsqueda correctiva en las cuatro fuentes y evaluación final por LLM;
   - **documento completo**: recupera el catálogo completo por metadata y evaluación final por LLM;
   - **aclarar**: se abstiene y pide precisión.
4. **Generar** una respuesta basada únicamente en la evidencia.
5. **Validar** con un LLM que la respuesta esté respaldada. Se omite si se usó una sola fuente y no era una búsqueda exhaustiva.

Limitación conocida: la evaluación de suficiencia es por longitud, no por tema, y puede dar por buena una evidencia no vacía pero de otro asunto.

## Roles

| Acción | Roles |
|---|---|
| Consultar, sesiones y feedback | `ADMIN`, `SALES` (y `SUPPORT`, `SALES_MANAGER` por herencia) |
| Revisión de feedback, conocimiento | `ADMIN`, `SALES_MANAGER` |
| Uso por cuenta | `ADMIN` |

## Endpoints

### Consultar (`POST /assistant/query`)

```json
{
  "sessionId": "opcional-uuid",
  "accountId": "opcional-uuid",
  "question": "¿Qué medidas hay de la caja de pizza?"
}
```

Respuesta:

```json
{
  "data": {
    "sessionId": "uuid",
    "messageId": "uuid",
    "answer": "Respuesta del asistente",
    "citations": [],
    "usage": { "total_tokens": 205, "total_price": "0.0012", "currency": "USD" },
    "latencyMs": 1826,
    "providerConversationId": null
  }
}
```

Reglas:

- Con `sessionId`, la pregunta continúa esa sesión (se usa el historial reciente, `RAG_MAX_HISTORY_TURNS`).
- Pregunta y respuesta quedan en `AssistantMessage`, con el modelo usado; las citas, en `AssistantCitation`.
- `usage.total_price` es un **coste estimado**: tokens reales de todas las llamadas LLM de la respuesta × precio configurado (`RAG_LLM_PRICE_INPUT_PER_1M`/`_OUTPUT_PER_1M`, por defecto 2 y 8 USD).
- Adjuntar archivos en el chat no está soportado; la SPA muestra el botón deshabilitado.

### Sesiones

- `GET /assistant/sessions?limit=50`: sesiones del usuario autenticado.
- `GET /assistant/sessions/:sessionId`: solo el dueño. `SALES`/`SALES_MANAGER` no pueden acceder a sesiones de otra cuenta.

### Feedback (`POST /assistant/messages/:messageId/feedback`)

Body: `{ "rating": "HELPFUL" | "NOT_HELPFUL", "reason": "...", "editedText": "opcional" }`. Solo sobre respuestas del asistente. Único por `messageId + userId`; si el usuario cambia su valoración, se actualiza.

### Revisión de feedback negativo

- `GET /assistant/feedback/review?status=&page=&limit=`: cola de valoraciones `NOT_HELPFUL`.
- `POST /assistant/feedback/:feedbackId/annotate` con `{ question?, answer }`: crea una anotación pregunta/respuesta en Dify y marca el feedback como `ANNOTATED`. Si no se envía `question`, se usa la pregunta original del usuario.
- `POST /assistant/feedback/:feedbackId/dismiss`: marca el feedback como `DISMISSED`.

Nota: las anotaciones de Dify las aplicaba el chat de Dify. Con el RAG nativo (ADR-005), el orquestador **no consulta anotaciones**, así que hoy una respuesta anotada no corrige automáticamente las siguientes respuestas. Para corregir el conocimiento hay que actualizar el documento (doc 16b).

### Uso por cuenta (`GET /assistant/usage-by-account`)

Por cada cuenta: número de sesiones, de mensajes y fecha del último uso.

## Modelo de datos

- `AssistantSession`: sesión del usuario (`provider`, cuenta).
- `AssistantMessage`: pregunta o respuesta, con `model`, `usage` y, si `ASSISTANT_LOG_PROMPTS=true`, el payload crudo.
- `AssistantCitation`: fragmentos usados como evidencia.
- `AssistantFeedback`: valoración, estado de revisión (`ANNOTATED`/`DISMISSED`) e id de la anotación en Dify.
- `AssistantAuditEvent`: auditoría de consultas, feedback y gestión del conocimiento.
- `AssistantKnowledgeImport`: importaciones de documentos (doc 16b).

## Variables de entorno

| Variable | Uso |
|---|---|
| `ASSISTANT_ENABLED`, `ASSISTANT_LANGUAGE`, `ASSISTANT_TIMEOUT_MS`, `ASSISTANT_LOG_PROMPTS` | Generales. `ASSISTANT_LOG_PROMPTS=false` por defecto. |
| `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `RAG_LLM_MODEL` | LLM (por defecto `gpt-4.1`). |
| `RAG_TOP_K`, `RAG_TOP_K_FULL_DOC`, `RAG_MIN_EVIDENCE_CHARS`, `RAG_MAX_HISTORY_TURNS`, `RAG_LLM_TIMEOUT_MS` | Ajustes del orquestador. |
| `RAG_CATALOGO_FULL_DOC_METADATA_KEY` / `_VALUE` | Metadata que identifica el catálogo completo. |
| `RAG_LLM_PRICE_INPUT_PER_1M`, `RAG_LLM_PRICE_OUTPUT_PER_1M`, `RAG_LLM_PRICE_CURRENCY` | Coste estimado mostrado en la UI. |
| `DIFY_BASE_URL`, `DIFY_APP_API_KEY`, `DIFY_KNOWLEDGE_API_KEY`, `DIFY_RETRIEVAL_SEARCH_METHOD` | Acceso a Dify (recuperación, conocimiento y anotaciones). |
| `DIFY_DATASET_CATALOGO_MEDIDAS`, `DIFY_DATASET_PRODUCTO_IMPRESION`, `DIFY_DATASET_OPERACIONES_FACTURACION`, `DIFY_DATASET_BASE_AGENTE` | Id del dataset de cada fuente (ver doc 16b). |

## Seguridad

- OpenAI y Dify solo se llaman desde el backend.
- Las sesiones son privadas por usuario.
- El asistente no ejecuta acciones ni envía mensajes.
- Por defecto no se guarda el payload crudo de las llamadas.
