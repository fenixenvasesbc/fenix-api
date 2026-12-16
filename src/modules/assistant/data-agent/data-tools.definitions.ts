/**
 * Definiciones (JSON Schema, modo strict de OpenAI) de las herramientas del
 * asistente de datos (ADR-011) y el catalogo de tablas que se le da al
 * modelo para `consulta_sql`. Solo texto/esquemas: la ejecucion vive en
 * AssistantDataToolsService.
 */

export const DATA_TOOL_NAMES = {
  docs: 'consultar_documentacion',
  designApproval: 'aprobacion_bocetos_por_comercial',
  campaignResponses: 'respuesta_campanas_automaticas',
  acquisitionRoi: 'reporte_roi_captacion',
  sql: 'consulta_sql',
} as const;

export type DataToolName = (typeof DATA_TOOL_NAMES)[keyof typeof DATA_TOOL_NAMES];

const DATE = { type: 'string', description: 'Fecha YYYY-MM-DD (día en Europe/Madrid).' };
const NULLABLE_DATE = {
  type: ['string', 'null'],
  description: 'Fecha YYYY-MM-DD (día en Europe/Madrid) o null para el valor por defecto.',
};

function fn(name: string, description: string, properties: Record<string, any>) {
  return {
    type: 'function',
    function: {
      name,
      description,
      strict: true,
      parameters: {
        type: 'object',
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}

/**
 * Catalogo resumido del esquema de Postgres (prisma/schema.prisma). Si se
 * añade una tabla o columna que el asistente deba usar, actualizar aqui.
 */
export const SQL_SCHEMA_CATALOG = `Base de datos PostgreSQL de Fenix.
REGLAS:
- Tablas y columnas en camelCase y SIEMPRE entre comillas dobles: "DesignRequest"."createdAt".
- Las fechas se guardan en UTC sin zona. Día en Madrid: ((col AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid')::date. Filtra rangos con esa expresión.
- Los importes *Cents están en céntimos de euro.
- Agrega en SQL (COUNT, SUM, AVG, ROUND, FILTER) y calcula porcentajes en la propia consulta; no devuelvas listados largos para contarlos tú.
- Solo SELECT/WITH, una sentencia, sin comentarios. Máximo 200 filas.

TABLAS:
"Account"(id, name, phoneE164) — una cuenta de WhatsApp por comercial. "Account".name ES el nombre de la comercial.
"User"(id, email, name, role [ADMIN, SALES, SALES_MANAGER, ADMINISTRATION, FACTORY, FACTORY_MANAGER, CLICHE_OPERATOR, SUPPORT, DESIGNER, DESIGNER_MANAGER], isActive, accountId) — usuarios. Una SALES se nombra por su "Account".name; el resto por "User".name.
"Lead"(id, accountId, phoneE164, name, manualName, whatsappProfileName, status [NEW, RESPONDED], currentLabel, currentLabelChangedAt, firstOutboundAt, firstInboundAt, respondedAt, lastInboundAt, lastOutboundAt, firstOutboundTemplateName, sourceTemplateName, preferredLanguage, createdAt) — clientes potenciales; cada uno pertenece a una comercial (accountId). Nombre: COALESCE("manualName","name","whatsappProfileName").
"Message"(id, accountId, leadId, direction [INBOUND, OUTBOUND], type [TEMPLATE, TEXT, IMAGE, AUDIO, VIDEO, DOCUMENT, UNKNOWN], templateName, status [SENT, DELIVERED, READ, FAILED, UNKNOWN], textBody, totalPrice, currency, occurredAt = hora real del mensaje, deletedAt) — mensajes de WhatsApp.
"LeadLabelDefinition"(code, name, isSystem, active) — catálogo de etiquetas de lead.
"LeadLabelAssignment"(leadId, accountId, label = code de la etiqueta, assignedAt, removedAt) — cada vez que se pone una etiqueta (removedAt null = sigue puesta).
"LeadLabelHistory"(leadId, accountId, fromLabel, toLabel, changedAt) — cambios de etiqueta principal.
"LeadCampaign"(leadId, accountId, type [WEEK1_REENGAGEMENT, REPETITION_REMINDER, LABEL_RULE], status [UNKNOWN, PENDING, ENQUEUED, PROCESSING, SENT, SKIPPED, FAILED], targetTemplateName, sentAt, respondedAt) — envíos automáticos de WhatsApp. Respondió = respondedAt no null (solo cuenta con status = 'SENT').
"DesignRequest"(id, accountId = comercial que lo pidió, leadId, boardId, columnId, title, country [ES, FR, IT, DE], requestType [BOCETO, MOD, REPET_BOCETO, REPET_MOD, REPET_ANADE; null = creada antes del 23/10/2026, tratar como BOCETO], assignedUserId = diseñador asignado, createdAt, dueAt = fecha límite, completedAt, approvedAt (no null = aprobado), approvedViaLabel, archivedAt, deletedAt (EXCLUIR siempre las que tienen deletedAt)) — solicitudes de boceto.
"DesignBoardColumn"(id, code, name, sortOrder, isInitial, isModification, isInReview, isFinal, isApproved) — columnas del tablero de bocetos.
"DesignRequestStatusEvent"(designRequestId, fromColumnId, toColumnId, direction [FORWARD, BACKWARD], changedAt) — movimientos de una solicitud entre columnas.
"DesignRequestCategory"(id, name) y "DesignRequestCategoryAssignment"(designRequestId, categoryId) — categorías de solicitudes.
"InvestmentFamily"(id, name, country, active) — familia de inversión / landing de captación (p. ej. "LANDING PIZZA FRANCIA").
"AcquisitionTemplate"(id, templateName, familyId) — plantilla con la que n8n abre una campaña de captación, asociada a su familia.
"LeadAcquisitionTouch"(leadId, templateId, templateName, occurredAt) — cada contacto de captación de n8n a un lead.
"MetaCampaignMapping"(id, metaCampaignId, metaCampaignName, familyId) y "CampaignDailySpend"(mappingId, date, spendCents, impressions, clicks) — gasto real diario de Meta Ads.
"FamilySpendRate"(familyId, effectiveFrom, dailyAmountCents) — inversión diaria manual "vigente desde" (anterior a Meta).
"Employee"(id, name, contractType [FIJO, POR_HORAS], isActive) y "TimeEntry"(employeeId, clockInAt, clockOutAt, totalMinutes, amount) — fichajes.
Para inversión, coste por lead y ROI de captación usa la herramienta reporte_roi_captacion, no SQL: combina inversión manual y de Meta con reglas que la SQL no reproduce.`;

export const DATA_TOOLS: Array<Record<string, any>> = [
  fn(
    DATA_TOOL_NAMES.docs,
    'Busca en la documentación interna (catálogo de cajas y medidas, producto e impresión, operaciones y facturación, procesos). Úsala para preguntas sobre productos, precios de catálogo, procedimientos o normas, no para métricas del negocio.',
    {
      pregunta: {
        type: 'string',
        description: 'La pregunta documental, autocontenida (resuelve referencias como "esa caja").',
      },
    },
  ),
  fn(
    DATA_TOOL_NAMES.designApproval,
    'Solicitudes de boceto por comercial en un rango de fechas de creación: solicitadas, aprobadas, tasa de aprobación (aprobadas / solicitadas, excluyendo eliminadas), pendientes y días medios hasta la aprobación. Las solicitudes recientes pueden no estar aprobadas todavía.',
    {
      desde: DATE,
      hasta: DATE,
      tipo_solicitud: {
        type: ['string', 'null'],
        enum: ['BOCETO', 'MOD', 'REPET_BOCETO', 'REPET_MOD', 'REPET_ANADE', null],
        description: 'Filtra por tipo de solicitud; null = todos los tipos.',
      },
    },
  ),
  fn(
    DATA_TOOL_NAMES.campaignResponses,
    'Tasa de respuesta de las campañas AUTOMÁTICAS de WhatsApp (reenganche de la primera semana, recordatorio de repetición, reglas de etiqueta) por tipo y plantilla, para envíos en un rango de fechas. No incluye las campañas de captación de Meta.',
    {
      desde: DATE,
      hasta: DATE,
      tipo: {
        type: ['string', 'null'],
        enum: ['WEEK1_REENGAGEMENT', 'REPETITION_REMINDER', 'LABEL_RULE', null],
        description: 'Filtra por tipo de campaña automática; null = todos.',
      },
    },
  ),
  fn(
    DATA_TOOL_NAMES.acquisitionRoi,
    'Reporte de ROI de las campañas de CAPTACIÓN (familias de inversión / landings, Meta Ads): por familia o país, inversión, leads (mensajes), bocetos pedidos, bocetos aprobados, presupuestos enviados, coste por lead, coste por boceto, coste por boceto aprobado y objetivo de coste por lead. Es la fuente para "rendimiento" o "ROI" de una campaña de captación.',
    {
      granularidad: {
        type: 'string',
        enum: ['day', 'week', 'month'],
        description: 'day (máx. 92 días), week o month (máx. 24 meses).',
      },
      desde: NULLABLE_DATE,
      hasta: NULLABLE_DATE,
      agrupar_por: {
        type: 'string',
        enum: ['family', 'country'],
        description: 'family = por familia/landing; country = por país.',
      },
    },
  ),
  fn(
    DATA_TOOL_NAMES.sql,
    `Ejecuta una consulta SQL de SOLO LECTURA para cálculos que las otras herramientas no cubren.\n\n${SQL_SCHEMA_CATALOG}`,
    {
      sql: { type: 'string', description: 'Una única consulta SELECT o WITH.' },
      proposito: {
        type: 'string',
        description: 'Qué se quiere calcular y con qué definición (queda en la auditoría).',
      },
    },
  ),
];
