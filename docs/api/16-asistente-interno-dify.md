# Asistente interno

## Objetivo

El asistente permite a los usuarios de Fenix consultar el conocimiento interno de la empresa (catálogo y medidas, producto e impresión, operaciones y facturación, base del agente) desde la SPA, sin exponer credenciales de OpenAI ni de Dify en el frontend.

Alcance:

- preguntas y respuestas en español, basadas en la documentación cargada;
- para `ADMIN` y `SUPPORT`, además, preguntas sobre los datos del negocio (ver "Asistente de datos");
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

En paralelo a la recuperación (paso 2) se buscan **correcciones del equipo** parecidas a la pregunta resuelta (ver "Correcciones" más abajo). Si las hay, van por delante de la evidencia documental en la evaluación, la generación y la validación.

Limitación conocida: la evaluación de suficiencia es por longitud, no por tema, y puede dar por buena una evidencia no vacía pero de otro asunto.

## Asistente de datos (ADR-011)

Para `ADMIN` y `SUPPORT`, `POST /assistant/query` pasa por un agente con *function calling* (`data-agent/assistant-data-agent.service.ts`). El modelo decide qué herramientas usar, el backend las ejecuta y el modelo redacta la respuesta solo con sus resultados. El resto de roles sigue usando el RAG documental directamente.

| Herramienta | Qué hace |
|---|---|
| `consultar_documentacion` | El RAG nativo descrito arriba. |
| `aprobacion_bocetos_por_comercial` | Solicitudes de boceto por comercial en un rango de creación: solicitadas, aprobadas, tasa, pendientes y días hasta aprobar. Excluye eliminadas. |
| `respuesta_campanas_automaticas` | Tasa de respuesta de reenganche, recordatorio de repetición y reglas de etiqueta (mismo cálculo que el dashboard). |
| `reporte_roi_captacion` | Reporte de ROI de captación (mismo cálculo que `GET /acquisition/report`), con coste por lead, por boceto y por boceto aprobado ya calculados. |
| `consulta_sql` | SQL de solo lectura para cálculos que no cubren las anteriores. |

Flujo:

1. Se llama al modelo con la pregunta, el historial reciente y las herramientas.
2. Si en la primera vuelta solo pide `consultar_documentacion`, se devuelve la respuesta del RAG con la pregunta original, sin pasos extra (mismas citas, abstención y validación que antes).
3. Si no, se ejecutan las herramientas pedidas (en paralelo), se devuelven al modelo y se repite hasta que responde, con un máximo de `ASSISTANT_DATA_MAX_TOOL_ITERATIONS` vueltas (5). Al llegar al límite se fuerza una respuesta con lo obtenido.
4. Un error de herramienta (fechas mal, SQL rechazada o fallida) vuelve al modelo como `{ "error": ... }` para que corrija y reintente.

`consulta_sql`:

- Solo una sentencia `SELECT`/`WITH`, sin comentarios. Rechaza escrituras, funciones de sistema (`pg_*`, `lo_*`, `dblink`…) y las tablas de credenciales (`User.passwordHash`, `RefreshToken`, `PasswordResetToken`, `AccountProviderCredential`, `MetaAdsSettings`).
- Se ejecuta en una transacción `READ ONLY` con `statement_timeout` (`ASSISTANT_DATA_SQL_TIMEOUT_MS`, 5000) y un máximo de `ASSISTANT_DATA_SQL_MAX_ROWS` filas (200).
- El modelo conoce las tablas por un catálogo en `data-agent/data-tools.definitions.ts` (`SQL_SCHEMA_CATALOG`). **Si se añade una tabla o columna que el asistente deba usar, hay que actualizarlo.**

Cada respuesta guarda en `AssistantAuditEvent.metadata` el modo (`DATA_AGENT`, `DOCS_ONLY` o `RAG`) y `toolCalls`: herramienta, argumentos (incluida la SQL), si funcionó y latencia.

`ASSISTANT_DATA_AGENT_ENABLED=false` vuelve al RAG documental para todos.

## Roles

| Acción | Roles |
|---|---|
| Consultar, sesiones y feedback | `ADMIN`, `SALES` (y `SUPPORT`, `SALES_MANAGER` por herencia) |
| Preguntas sobre datos del negocio (asistente de datos) | `ADMIN`, `SUPPORT` |
| Revisión de feedback, correcciones, conocimiento | `ADMIN`, `SALES_MANAGER` |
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
- Pregunta y respuesta quedan en `AssistantMessage`, con el modelo usado; las citas, en `AssistantCitation`. Si se usó una corrección, aparece como cita "Corrección revisada por el equipo" (`metadata.sourceKey = 'correction'`).
- `usage.total_price` es un **coste estimado**: tokens reales de todas las llamadas LLM de la respuesta × precio configurado (`RAG_LLM_PRICE_INPUT_PER_1M`/`_OUTPUT_PER_1M`, por defecto 2 y 8 USD).
- Adjuntar archivos en el chat no está soportado; la SPA muestra el botón deshabilitado.

### Sesiones

- `GET /assistant/sessions?limit=50`: sesiones del usuario autenticado.
- `GET /assistant/sessions/:sessionId`: solo el dueño. `SALES`/`SALES_MANAGER` no pueden acceder a sesiones de otra cuenta.

### Feedback (`POST /assistant/messages/:messageId/feedback`)

Body: `{ "rating": "HELPFUL" | "NOT_HELPFUL", "reason": "...", "editedText": "opcional" }`. Solo sobre respuestas del asistente. Único por `messageId + userId`; si el usuario cambia su valoración, se actualiza.

### Revisión de feedback negativo

- `GET /assistant/feedback/review?status=&page=&limit=`: cola de valoraciones `NOT_HELPFUL`. Cada elemento trae la pregunta original y, si ya se corrigió, `correction` (`id`, `isActive`, `matchCount`).
- `POST /assistant/feedback/:feedbackId/annotate` con `{ question?, answer }`: guarda la respuesta correcta como **corrección** (`AssistantAnswerCorrection`) vinculada al feedback y lo marca `ANNOTATED`. Sin `question`, se usa la pregunta original del usuario; conviene ajustarla para que describa bien el caso.
- `POST /assistant/feedback/:feedbackId/dismiss`: marca el feedback como `DISMISSED`.

En la SPA, la tarjeta "Sugerencias de mejora" de `/dashboard/asistente` permite editar pregunta y respuesta antes de "Guardar corrección".

### Correcciones

Respuestas revisadas por el equipo que el asistente usa como evidencia prioritaria. Sustituyen a las anotaciones de Dify, que el RAG nativo no consultaba.

Cómo se aplican:

1. Tras resolver la pregunta (paso 1), se calcula su embedding (`RAG_EMBEDDING_MODEL`, por defecto `text-embedding-3-small`) y se compara por similitud coseno con la pregunta de cada corrección activa.
2. Se toman las que superan `RAG_CORRECTION_MIN_SIMILARITY` (0,82 por defecto), hasta `RAG_CORRECTION_MAX_RESULTS` (3), de mayor a menor similitud.
3. Se anteponen a la evidencia documental bajo el encabezado "RESPUESTAS CORREGIDAS POR EL EQUIPO". El LLM las usa si responden a lo mismo que se pregunta y, si contradicen a la documentación, prevalecen. Si tratan de otro caso (otro producto, medida o país), las ignora.
4. Cuentan también como evidencia en la evaluación de suficiencia y en la validación.
5. Si la respuesta se entrega (no se abstiene), se incrementa `matchCount` y se actualiza `lastMatchedAt` de cada corrección usada.

Reglas:

- Es best-effort: si falla el cálculo de embeddings, se responde como siempre, sin correcciones (queda un warning en logs).
- Los embeddings se calculan al crear o editar la pregunta y, si faltan o cambió el modelo, en la siguiente consulta (una sola llamada para la pregunta y todas las pendientes).
- `RAG_CORRECTIONS_ENABLED=false` desactiva el mecanismo sin tocar código.
- Coste: una llamada de embeddings por consulta (fracciones de céntimo); no se suma al coste estimado mostrado en la UI.

Endpoints (`ADMIN`, `SALES_MANAGER`):

| Método | Endpoint | Uso |
|---|---|---|
| `GET` | `/assistant/corrections?status=active\|inactive\|all&search=&page=&limit=` | Listar (por defecto todas; la SPA muestra activas). |
| `POST` | `/assistant/corrections` | Crear a mano `{ question, answer }`. |
| `PATCH` | `/assistant/corrections/:correctionId` | Editar `question`, `answer` y/o `isActive`. Cambiar la pregunta recalcula el embedding. |
| `DELETE` | `/assistant/corrections/:correctionId` | Eliminar. El feedback de origen sigue como `ANNOTATED`. |

Todas las operaciones quedan en `AssistantAuditEvent` (`CORRECTION_CREATE`, `CORRECTION_UPDATE`, `CORRECTION_DELETE`; el anotado, como `FEEDBACK_ANNOTATE` con `provider = 'FENIX'`).

En la SPA, la tarjeta "Correcciones del asistente" permite buscar, crear, editar, activar/desactivar y eliminar, y muestra cuántas veces se ha usado cada una.

Migración `20261211180000_assistant_answer_corrections`: crea la tabla y convierte en correcciones las anotaciones hechas antes en Dify (pregunta y respuesta del evento de auditoría del anotado). Sus embeddings se calculan en la primera consulta.

### Uso por cuenta (`GET /assistant/usage-by-account`)

Por cada cuenta: número de sesiones, de mensajes y fecha del último uso.

## Modelo de datos

- `AssistantSession`: sesión del usuario (`provider`, cuenta).
- `AssistantMessage`: pregunta o respuesta, con `model`, `usage` y, si `ASSISTANT_LOG_PROMPTS=true`, el payload crudo.
- `AssistantCitation`: fragmentos usados como evidencia.
- `AssistantFeedback`: valoración y estado de revisión (`ANNOTATED`/`DISMISSED`). `difyAnnotationId` es histórico.
- `AssistantAnswerCorrection`: corrección del equipo (`question`, `answer`, `isActive`, `embedding`, `embeddingModel`, `sourceFeedbackId`, `matchCount`, `lastMatchedAt`).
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
| `RAG_CORRECTIONS_ENABLED`, `RAG_EMBEDDING_MODEL`, `RAG_CORRECTION_MIN_SIMILARITY`, `RAG_CORRECTION_MAX_RESULTS` | Correcciones del equipo (por defecto activadas, `text-embedding-3-small`, 0,82 y 3). |
| `ASSISTANT_DATA_AGENT_ENABLED`, `ASSISTANT_DATA_MAX_TOOL_ITERATIONS`, `ASSISTANT_DATA_SQL_TIMEOUT_MS`, `ASSISTANT_DATA_SQL_MAX_ROWS`, `ASSISTANT_DATA_TOOL_RESULT_MAX_CHARS` | Asistente de datos (por defecto activado, 5 vueltas, 5000 ms, 200 filas, 20000 caracteres por resultado). |
| `DIFY_BASE_URL`, `DIFY_APP_API_KEY`, `DIFY_KNOWLEDGE_API_KEY`, `DIFY_RETRIEVAL_SEARCH_METHOD` | Acceso a Dify (recuperación y gestión del conocimiento). |
| `DIFY_DATASET_CATALOGO_MEDIDAS`, `DIFY_DATASET_PRODUCTO_IMPRESION`, `DIFY_DATASET_OPERACIONES_FACTURACION`, `DIFY_DATASET_BASE_AGENTE` | Id del dataset de cada fuente (ver doc 16b). |

## Seguridad

- OpenAI y Dify solo se llaman desde el backend.
- Las sesiones son privadas por usuario.
- El asistente no ejecuta acciones ni envía mensajes. Las herramientas de datos son de solo lectura y vuelven a comprobar el rol al ejecutarse.
- Por defecto no se guarda el payload crudo de las llamadas.
