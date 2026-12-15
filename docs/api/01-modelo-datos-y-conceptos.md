# Modelo de datos y conceptos centrales

## Entidades principales

### User

Representa un usuario autenticable.

Roles:

| Role | Descripción |
|---|---|
| `ADMIN` | Administración global. Puede gestionar cuentas y usuarios. |
| `SUPPORT` | Todo lo de `ADMIN`, más configuración exclusiva (reglas por etiqueta, Meta Ads). |
| `SALES` | Comercial. Normalmente asociado a una sola cuenta. |
| `SALES_MANAGER` | Jefe de ventas: todo lo de `SALES` más gestión de comerciales, etiquetas y plantillas. |
| `DESIGNER` / `DESIGNER_MANAGER` | Diseñador / jefe de diseño; solo módulo de bocetos. |
| `FACTORY` | Usuario de fábrica; solo fichaje. |
| `FACTORY_MANAGER` | Jefe de fábrica: clichés y gestión de fichaje. |
| `CLICHE_OPERATOR` | Solo módulo de clichés. |
| `ADMINISTRATION` | Solo módulo de facturación. |
| `MARKETING` | Solo Dashboard > Campañas / ROI, en lectura. |

Detalle de permisos y herencia de roles en [02](./02-auth-usuarios-cuentas.md).

Reglas:

- Un usuario `SALES` puede tener como máximo una cuenta asociada por `accountId`.
- Los endpoints protegidos filtran acceso según rol.

### Account

Representa una cuenta comercial/canal WhatsApp.

Campos clave:

| Campo | Uso |
|---|---|
| `wabaId` | ID de WhatsApp Business Account en YCloud/Meta. |
| `phoneE164` | Número WhatsApp de la empresa. |
| `name` | Nombre interno de la cuenta. |

Regla de unicidad:

- Una cuenta se identifica por `wabaId + phoneE164`.

### Lead

Representa un cliente/contacto dentro de una cuenta.

Identidad:

- `accountId + phoneE164` es único.

Campos funcionales:

| Campo | Descripción |
|---|---|
| `status` | Estado base del lead: `NEW` o `RESPONDED`. |
| `currentLabel` | Label operativo/comercial actual. |
| `preferredLanguage` | Idioma preferido/resuelto para plantillas. |
| `firstOutboundAt` | Fecha del primer outbound aceptado. |
| `firstInboundAt` | Fecha del primer inbound. |
| `respondedAt` | Fecha de primera respuesta. |
| `lastInboundAt` | Último inbound. |
| `lastOutboundAt` | Último outbound. |
| `lastMessageAt` | Última actividad de mensaje. |

### Message

Representa mensajes inbound/outbound.

Campos relevantes:

| Campo | Descripción |
|---|---|
| `direction` | `INBOUND` u `OUTBOUND`. |
| `type` | `TEMPLATE`, `TEXT`, `IMAGE`, `AUDIO`, `VIDEO`, `DOCUMENT`, `UNKNOWN`. |
| `status` | `UNKNOWN`, `ACCEPTED`, `SENT`, `DELIVERED`, `READ`, `FAILED`. |
| `ycloudMessageId` | ID interno YCloud. |
| `wamid` | ID WhatsApp. |
| `externalId` | ID enviado a YCloud para correlación/idempotencia. |
| `clientRequestId` | Idempotencia para envíos manuales desde SPA. |
| `templateName` | Nombre de plantilla outbound. |
| `templateLang` | Idioma usado al enviar plantilla. |
| `rawPayload` | Payload original del proveedor o request. |

### Conversation

Estado agregado de una conversación WhatsApp por `accountId + leadId`.

Campos:

| Campo | Uso |
|---|---|
| `status` | `OPEN`, `CLOSED`, `ARCHIVED`. |
| `lastMessageId` | Último mensaje relevante. |
| `lastInboundMessageId` | Último mensaje inbound. |
| `lastOutboundMessageId` | Último outbound. |
| `requiresAttention` | Si la conversación requiere atención comercial. |
| `unreadCount` | Contador de no leídos. |
| `customerWindowExpiresAt` | Fin de ventana WhatsApp 24h. |
| `isCustomerWindowOpen` | Indicador calculado/persistido. |

### WebhookEvent

Inbox/auditoría de webhooks.

Estados:

| Estado | Significado |
|---|---|
| `PENDING` | Evento guardado pendiente de procesamiento. |
| `PROCESSING` | Worker procesando. |
| `PROCESSED` | Procesado correctamente. |
| `FAILED` | Falló, puede reintentarse. |
| `DEAD` | Agotó retries o se envió a dead-letter. |

### CampaignDefinition

Definición global de una campaña por tipo e idioma.

Tipos:

| Tipo | Uso |
|---|---|
| `FIRST_CONTACT` | Plantillas de primer contacto. |
| `WEEK1_REENGAGEMENT` | Reenganche automático de leads nuevos sin respuesta. |
| `REPETITION_REMINDER` | Recordatorio automático de repetición. |

### AccountCampaignTemplate

Materialización de una plantilla aprobada para una cuenta específica.

Guarda:

- `officialTemplateId` de YCloud/Meta;
- `wabaId`;
- `name`;
- `language`;
- `status`;
- `payloadSnapshot`;
- `lastSyncedAt`.

Regla:

- Solo se envían campañas si la plantilla por cuenta está `APPROVED` e `isActive = true`.

### LeadCampaign

Instancia de campaña aplicada a un lead.

Usos actuales:

- reenganche;
- recordatorio de repetición.

Evita duplicados con:

- `externalId`;
- `leadId + type + businessWindowKey`.

### LeadLabelAssignment

Fuente real de labels activas e historicas desde el modelo multi-label.

| Campo | Uso |
|---|---|
| `leadId` | Lead etiquetado. |
| `accountId` | Cuenta del lead. |
| `label` | Label asignada. |
| `assignedAt` | Fecha de entrada a la label. |
| `removedAt` | `null` si la label sigue activa. |
| `assignedByUserId` | Usuario que agrego la label, si aplica. |
| `removedByUserId` | Usuario que quito la label, si aplica. |

Reglas:

- Solo puede existir una asignacion activa por `leadId + label`.
- Jobs y alertas leen asignaciones activas (`removedAt IS NULL`).
- `Lead.currentLabel` queda como compatibilidad/label principal visual.

### LeadRepetitionReminder

Recordatorio de repetición creado cuando un lead entra en label `REPETICIONES`.

Campos:

| Campo | Uso |
|---|---|
| `markedAt` | Cuándo se marcó el lead como repetición. |
| `dueAt` | Cuándo vence el recordatorio. |
| `reminderDays` | Frecuencia calculada/asignada. |
| `sentAt` | Cuándo se envió el recordatorio. |
| `canceledAt` | Cuándo se canceló por cambio de label. |

## Prioridad de nombre visible del lead

La API calcula `displayName` con esta prioridad:

1. `whatsappContactName`
2. `ycloudNickname`
3. `whatsappProfileName`
4. `name`
5. `phoneE164`

También devuelve `displayNameSource`:

| Source | Significado |
|---|---|
| `WHATSAPP_CONTACT` | Nombre guardado en agenda WhatsApp Business. |
| `YCLOUD_NICKNAME` | Nickname desde YCloud. |
| `WHATSAPP_PROFILE` | Nombre público del perfil WhatsApp. |
| `LEGACY_NAME` | Campo legacy `name`. |
| `PHONE` | Fallback al teléfono. |

Regla importante:

- Los mensajes inbound actualizan `whatsappProfileName`, pero no sobrescriben `whatsappContactName` ni `ycloudNickname`.

## Resolución de idioma

La API resuelve idioma por:

1. `lead.preferredLanguage`, si existe.
2. Prefijo telefónico:

| Prefijo | Idioma |
|---|---|
| `+34` | `es_ES` |
| `+33` | `fr` |
| `+39` | `it` |
| `+49` | `de` |
| `+41` | `en` |
| Cualquier otro | `en` (por defecto) |

- Solo queda sin idioma (`LEAD_WITHOUT_LANGUAGE`) un lead sin teléfono.
- Para que la campaña se envíe a un lead con idioma `en`, la cuenta necesita la plantilla correspondiente aprobada en `en`; si no la tiene, se salta por falta de plantilla.

### Dónde se aplica

- Todos los envíos de plantilla sin idioma explícito usan la misma cadena (idioma indicado → `preferredLanguage` → prefijo telefónico → `es_ES`): Reenganche, Repetición, reglas por etiqueta y `OutboundService.sendTemplateMessage()`, que incluye "Reenviar al lead" de bocetos.

### Cómo se completa `preferredLanguage`

- Al registrar el primer envío de captación (`POST /events/outbound/accepted`, n8n), se toma el idioma de la plantilla enviada (`template.language.code`). Se guarda al crear el lead y también se completa si el lead ya existía sin idioma; nunca se pisa un valor existente.
- Backfill para leads antiguos sin idioma: `npm run leads:backfill-preferred-language` (dry-run por defecto, `--apply` para escribir). Usa el `templateLang` del primer mensaje saliente o, si no hay, el prefijo telefónico.
