# Modelo de datos y conceptos centrales

## Entidades principales

### User

Representa un usuario autenticable.

Roles:

| Role | Descripción |
|---|---|
| `ADMIN` | Administración global. Puede gestionar cuentas y usuarios. |
| `SALES` | Comercial. Normalmente asociado a una sola cuenta. |
| `FACTORY` | Usuario de fábrica, usado para módulo de clichés. |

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

### Fix 10/dic/2026: "Reenviar al lead" (bocetos) no aplicaba el fallback por teléfono, y `preferredLanguage` nunca se completaba al entrar por campaña

Bug reportado por el usuario: un lead entrado por la campaña de Italia (teléfono `+39...`) recibió, al reenviarle un boceto terminado con la ventana de 24h de WhatsApp ya cerrada, la plantilla en **español** en vez de italiano.

Se encontraron y corrigieron dos causas independientes, ambas necesarias para que la regla de "Resolución de idioma" de arriba se cumpliera de verdad en este camino:

**1. `OutboundService.sendTemplateMessage()` no tenía el paso 2 (fallback por teléfono).** A diferencia de los otros 3 puntos del sistema que resuelven idioma (Reenganche, Repetición, `LabelMessageRule` — los tres hacen `lead.preferredLanguage ?? leadLanguageResolverService.resolveFromPhone(lead.phoneE164)`), este método caía directo a `'es_ES'` si `lead.preferredLanguage` era `null`, sin intentar el prefijo telefónico. Es el método que usa `DesignBoardService.forwardAttachmentViaTemplate()` ("Reenviar al lead" con la ventana de 24h cerrada) y, en general, cualquier envío de plantilla sin `languageCode` explícito. Fix: se agregó `LeadLanguageResolverService` como dependencia de `OutboundModule`/`OutboundService`, con el mismo fallback:

```ts
const finalLanguage =
  languageCode ??
  lead.preferredLanguage ??
  this.leadLanguageResolverService.resolveFromPhone(lead.phoneE164) ??
  'es_ES';
```

**2. `Lead.preferredLanguage` nunca se completaba para un lead que entra por una campaña automática (n8n → YCloud → `POST /events/outbound-accepted` → `EventsService.registerOutboundAccepted()`).** Este es el único camino de creación de un lead que SÍ conoce el idioma real en el momento: el payload de YCloud trae `template.language.code` (el idioma con el que n8n mandó la primera plantilla, según la landing/campaña de origen) — de hecho el propio comentario de `Lead.preferredLanguage` en `schema.prisma` ya decía *"si viene en el payload de YCloud (ejemplo: outbound.template.language.code...)"*, pero nunca se había implementado. El campo se guardaba en el `Message` (`Message.templateLang`), nunca se copiaba al `Lead`. Fix: `registerOutboundAccepted()` ahora setea `preferredLanguage: body.template?.language?.code ?? null` al crear el lead, y además lo completa (sin pisar un valor ya existente) si el lead ya existía con `preferredLanguage: null` y este envío sí trae el idioma.

**Backfill para leads ya existentes con `preferredLanguage: null`**: script `npm run leads:backfill-preferred-language` (`src/scripts/backfill-lead-preferred-language.ts`, mismo patrón dry-run/`--apply` que `campaigns:backfill-responses` de ADR-006). Para cada lead sin idioma, resuelve en este orden: (1) el `templateLang` de su primer `Message` OUTBOUND que tenga ese campo (el dato real de cuando entró, si existe), (2) si no hay ningún `Message` así, por prefijo telefónico (`LeadLanguageResolverService.resolveFromPhone()`, igual que el fallback de arriba).
