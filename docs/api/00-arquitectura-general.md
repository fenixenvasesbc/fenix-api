# Arquitectura general

## Vista funcional

La API Fenix CRM es un backend NestJS que coordina:

- usuarios y cuentas comerciales;
- leads y conversaciones WhatsApp;
- envío y recepción de mensajes por YCloud;
- webhooks entrantes de YCloud;
- campañas automáticas (reenganche, repetición y mensajes por etiqueta);
- métricas comerciales;
- gestión de clichés para fábrica;
- tablero de bocetos (solicitudes de diseño entre comerciales y diseñadores);
- atribución de captación y ROI de campañas, con gasto real de Meta Ads;
- asistente interno (Dify) y su base de conocimiento;
- fichaje y horas extra de fábrica;
- plantillas WhatsApp globales replicadas por cuenta.

## Mapa de módulos funcionales

| Área | Módulos (`src/modules/`) | Doc |
|---|---|---|
| Auth, usuarios y cuentas | `auth`, `users`, `accounts`, `refresh-tokens` | [02](./02-auth-usuarios-cuentas.md) |
| Leads, etiquetas y nombres | `leads`, `lead-label-definitions`, `lead-name-sync`, `contact-attributes`, `notifications` | [03](./03-leads-nombres-labels-recordatorios.md) |
| Mensajería y bandeja | `conversation`, `message`, `outbound`, `inbound-message`, `message-status`, `chat-events` | [04](./04-mensajeria-conversaciones.md), [chat-api-contract](../chat-api-contract.md) |
| Webhooks YCloud | `webhook`, `webhook-inbox`, `smb-state-sync`, `smb-history`, `smb-message-echoes`, `template-status`, `ycloud` | [05](./05-webhooks-ycloud.md) |
| Campañas automáticas | `reengagement`, `repetition-reminder`, `label-message-rule(s)`, `campaign-templates` | [06](./06-campanas-automaticas.md) |
| Plantillas globales | `global-templates`, `cloudinary` | [21](./21-plantillas-whatsapp-globales.md) |
| Dashboard y clichés | `dashboard`, `cliches` | [07](./07-dashboard-media-cliches.md) |
| Media | `media-upload`, `message-media` | [15](./15-media-storage.md) |
| Asistente interno | `assistant` | [16](./16-asistente-interno-dify.md), [16b](./16b-assistant-knowledge-import.md) |
| Bocetos | `design-board`, `design-request-categories` | [17](./17-bocetos-design-board.md) |
| Fichaje | `time-tracking` | [18](./18-fichaje-horas-extra.md) |
| Captación y ROI | `acquisition` | [19](./19-atribucion-campanas-roi.md), [20](./20-flujos-n8n-captacion.md) |
| Operación | `health`, `rabbitmq`, `worker`, `events`, `credentials` | [08](./08-operacion-jobs-colas-env.md) |

La API trabaja con tres componentes principales:

| Componente | Responsabilidad |
|---|---|
| API HTTP | Expone endpoints REST para SPA, webhooks y operaciones administrativas. |
| Worker | Consume RabbitMQ y procesa webhooks, eventos y campañas asíncronas. |
| Scheduler | Ejecuta cron jobs y publica trabajos en RabbitMQ. Actualmente corre en el proceso API. |

## Procesos

### Proceso API

Responsable de:

- autenticar usuarios;
- servir endpoints REST;
- recibir webhooks YCloud y encolarlos;
- publicar eventos realtime de chat y del tablero de bocetos (SSE);
- ejecutar schedulers (hora de Madrid):

| Scheduler | Cuándo | Qué hace |
|---|---|---|
| Revocación diaria de sesiones | 06:00 | Cierra todas las sesiones activas (doc 02). |
| Sincronización Meta Ads | 06:00 y 11:00 | Trae el gasto real por campaña (doc 19). |
| Alertas de etiquetas | 07:00 | Genera las alertas diarias por etiqueta de lead (doc 03). |
| Reenganche | 09:00 L–V | Encola campañas de reenganche; respeta festivos (doc 06). |
| Repetición | 09:15 L–V | Encola recordatorios de repetición; no envía en festivos (doc 06). |
| Mensajes por etiqueta | 09:30 L–V | Envía las `LabelMessageRule` vencidas; no envía en festivos (doc 06). |
| SLA de bocetos | Cada hora (:15) | Revisa plazos de solicitudes de diseño (doc 17). |
| Limpieza de media | 03:00 | Elimina media local vencida por retención (doc 15). |

Un despliegue reinicia el proceso API. Si el reinicio coincide con la hora de un scheduler, esa ejecución se pierde y no se repite. Ver "Horario de despliegue y automatizaciones" en el doc 08.

Módulo principal: `AppModule`.

### Proceso worker

Responsable de:

- consumir colas RabbitMQ;
- procesar webhooks guardados;
- procesar mensajes inbound;
- actualizar estados outbound;
- sincronizar nombres/contactos;
- enviar campañas encoladas.

Módulo principal: `WorkerModule`.

Nota: los schedulers están separados del worker para evitar que el proceso worker registre cron jobs.

## Integraciones externas

| Sistema | Uso |
|---|---|
| YCloud | Envío de mensajes, recepción de webhooks, consulta de contactos, consulta de plantillas. |
| WhatsApp Business | Canal de comunicación final, administrado vía YCloud. |
| RabbitMQ | Procesamiento asíncrono, retries y desacoplamiento entre recepción y procesamiento. |
| PostgreSQL | Persistencia principal mediante Prisma. |
| Meta Marketing API | Gasto real de campañas de Meta Ads para el ROI. |
| Dify | Motor del asistente interno y de su base de conocimiento. |
| n8n | Reparto de leads y envío de la primera plantilla de captación (doc 20). |
| Cloudinary | Imágenes de cabecera de plantillas globales. |
| SMTP | Email de recuperación de contraseña. |

## Patrones de diseño aplicados

### Inbox de webhooks

Los webhooks no se procesan directamente en el request HTTP. El flujo es:

1. `POST /webhooks/ycloud` recibe el payload.
2. Se valida que tenga `id` y `type`.
3. Se publica un job en RabbitMQ.
4. El worker guarda el evento en `WebhookEvent`.
5. Si el evento ya existe, se ignora como duplicado.
6. Se enruta a una cola especializada según `eventType`.

Esto permite:

- responder rápido a YCloud;
- evitar duplicados por `providerEventId`;
- aplicar retries;
- auditar todos los eventos recibidos.

### Workers especializados

Cada tipo de evento complejo tiene su propio worker/servicio:

| Evento | Procesador |
|---|---|
| `whatsapp.inbound_message.received` | `InboundMessageService` |
| `whatsapp.message.updated` | `MessageStatusService` |
| `contact.attributes_changed` | `ContactAttributesService` |
| `whatsapp.smb.app.state.sync` | `SmbStateSyncService` |
| `whatsapp.smb.history` | `SmbHistoryService` (historial importado de la app WhatsApp Business) |
| `whatsapp.smb.message.echoes` | `SmbMessageEchoesService` (mensajes enviados desde la app del móvil) |
| `whatsapp.template.reviewed` | `TemplateStatusService` (aprobación/rechazo de plantillas por Meta) |
| campaña reenganche | `ReengagementDispatchService` |
| campaña repetición | `RepetitionReminderDispatchService` |

### Idempotencia

La API usa varias llaves para evitar duplicados:

- `WebhookEvent.providerEventId` único para webhooks.
- `Message.accountId + ycloudMessageId` único.
- `Message.externalId` único.
- `Lead.accountId + phoneE164` único.
- `LeadCampaign.externalId` único.
- `LeadCampaign.leadId + type + businessWindowKey` único.

## Eventos realtime hacia SPA

La API publica eventos de chat usando RabbitMQ y `ChatEventsService`. Eventos relevantes:

| Evento | Uso |
|---|---|
| `message.created` | Nuevo mensaje visible en conversación. |
| `message.status.updated` | Cambio de estado de mensaje outbound. |
| `message.deleted` | Revocación/borrado de mensaje inbound. |
| `conversation.updated` | Cambios en conversación, lead o último mensaje. |
| `conversation.read` | Conversación marcada como leída. |
| `conversation.closed` | Conversación cerrada. |
| `conversation.reopened` | Conversación reabierta. |

## Separación API vs Worker

Los schedulers viven en módulos importados solo por `AppModule`:

- `ReengagementSchedulerModule`
- `RepetitionReminderSchedulerModule`
- `LabelMessageRuleSchedulerModule`
- `DesignRequestSlaSchedulerModule`
- `SessionRefreshSchedulerModule`
- y los crons propios de `acquisition`, `notifications` y `message-media`.

El `WorkerModule` importa módulos core/dispatchers, pero no módulos scheduler. Esto evita que un cron se registre dos veces.

