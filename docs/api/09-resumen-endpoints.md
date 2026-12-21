# Resumen de endpoints

## Auth

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `POST` | `/auth/login` | Público | Login. |
| `POST` | `/auth/logout` | Público | Logout por refresh token. |
| `POST` | `/auth/refresh` | Público | Renovar access token. |
| `POST` | `/auth/forgot-password` | Público | Solicitar email de recuperación de contraseña. |
| `POST` | `/auth/reset-password` | Público | Fijar nueva contraseña con el token de recuperación. |
| `POST` | `/auth/admins` | `ADMIN` | Crear admin. |
| `POST` | `/auth/sales` | `ADMIN` | Crear comercial. |
| `POST` | `/auth/factory` | `ADMIN` | Crear usuario fábrica. |
| `POST` | `/auth/sales-managers` | `ADMIN` | Crear jefe de ventas (`SALES_MANAGER`). |
| `POST` | `/auth/factory-managers` | `ADMIN` | Crear jefe de fábrica (`FACTORY_MANAGER`). |
| `POST` | `/auth/cliche-operators` | `ADMIN` | Crear operario de clichés. |
| `POST` | `/auth/administration` | `ADMIN` | Crear usuario de administración. |
| `POST` | `/auth/sessions/revoke-all` | `ADMIN` | Revocar todas las sesiones activas (también corre cada mañana, ver doc 02). |
| `GET` | `/auth/me` | Autenticado | Validar token. |

## Accounts

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/accounts/me/profile` | `SALES` | Perfil del comercial. |
| `GET` | `/accounts/me/leads` | `SALES` | Leads de su cuenta. |
| `POST` | `/accounts/create` | `ADMIN` | Crear cuenta. |
| `GET` | `/accounts` | `ADMIN` | Listar cuentas. |
| `GET` | `/accounts/:id` | `ADMIN` | Detalle cuenta. |
| `GET` | `/accounts/:id/leads` | `ADMIN` | Leads de cuenta. |
| `PATCH` | `/accounts/:id` | `ADMIN` | Actualizar cuenta/usuario. |
| `PATCH` | `/accounts/:id/deactivate` | `ADMIN` | Desactivar usuario asociado. |

## Usuarios

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/users` | `ADMIN`, `SALES_MANAGER`, `DESIGNER_MANAGER` | Listar usuarios. |
| `GET` | `/users/sales` | `ADMIN`, `SALES_MANAGER`, `DESIGNER_MANAGER` | Listar comerciales (selectores de filtros). |
| `GET` | `/users/:id` | `ADMIN`, `SALES_MANAGER`, `DESIGNER_MANAGER` | Detalle de usuario. |
| `POST` | `/users` | `ADMIN`, `SALES_MANAGER`, `DESIGNER_MANAGER` | Crear usuario. |
| `PATCH` | `/users/:id` | `ADMIN`, `SALES_MANAGER`, `DESIGNER_MANAGER` | Editar usuario. |
| `PATCH` | `/users/:id/activate` | `ADMIN`, `SALES_MANAGER`, `DESIGNER_MANAGER` | Activar usuario. |
| `PATCH` | `/users/:id/deactivate` | `ADMIN`, `SALES_MANAGER`, `DESIGNER_MANAGER` | Desactivar usuario. |

## Leads

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/leads` | `ADMIN`, `SALES` | Listar leads por cuenta/filtros. |
| `PATCH` | `/leads/:leadId/name` | `ADMIN`, `SALES` | Renombrar lead (ver doc 03). |
| `PATCH` | `/leads/:leadId/label` | `ADMIN`, `SALES` | Cambiar label. |
| `DELETE` | `/leads/:leadId/labels/:label` | `ADMIN`, `SALES` | Quitar label activa. |
| `GET` | `/leads/:leadId/labels` | `ADMIN`, `SALES` | Listar labels activas/historicas. |
| `GET` | `/leads/:leadId/label-history` | `ADMIN`, `SALES` | Historial de labels. |
| `GET` | `/leads/repetition-reminders/due` | `ADMIN`, `SALES` | Recordatorios vencidos manuales. |
| `POST` | `/leads/repetition-reminders/:reminderId/sent` | `ADMIN`, `SALES` | Marcar reminder como enviado. |
| `GET` | `/leads/export` | API key (`ApiKeyGuard`) | Exportación de leads para integraciones externas (n8n). |
| `POST` | `/leads/lookup-by-phone` | API key (`ApiKeyGuard`) | Búsqueda puntual de leads por teléfono, para integraciones. |
| `POST` | `/lead-name-sync/ycloud-backfill` | `SUPPORT` | Rellenar nombres de lead desde la agenda de WhatsApp/YCloud (ADR-008). |

## Etiquetas y reglas de mensajes por etiqueta

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/lead-label-definitions` | `ADMIN`, `SALES`, `SALES_MANAGER` | Catálogo de etiquetas (sistema + personalizadas). |
| `POST` | `/lead-label-definitions` | `ADMIN`, `SALES_MANAGER` | Crear etiqueta personalizada. |
| `PATCH` | `/lead-label-definitions/:id` | `ADMIN`, `SALES_MANAGER` | Editar etiqueta. |
| `DELETE` | `/lead-label-definitions/:id` | `ADMIN`, `SALES_MANAGER` | Eliminar etiqueta personalizada. |
| `GET` | `/label-message-rules` | `SUPPORT` | Listar reglas de mensaje automático por etiqueta. |
| `POST` | `/label-message-rules` | `SUPPORT` | Crear regla. |
| `PATCH` | `/label-message-rules/:id` | `SUPPORT` | Editar regla. |
| `DELETE` | `/label-message-rules/:id` | `SUPPORT` | Eliminar regla. |

Detalle en [03](./03-leads-nombres-labels-recordatorios.md) y [06](./06-campanas-automaticas.md).

## Notificaciones

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/notifications` | `ADMIN`, `SALES` | Listar alertas por cuenta. |
| `POST` | `/notifications/:notificationId/read` | `ADMIN`, `SALES` | Marcar una alerta como leida. |
| `POST` | `/notifications/read-all` | `ADMIN`, `SALES` | Marcar todas las alertas de la cuenta como leidas. |
| `POST` | `/notifications/read-label-stale` | `ADMIN`, `SALES` | Marcar como leidas las alertas pendientes de una etiqueta especifica. |

## Conversaciones

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `POST` | `/conversations/start` | `ADMIN`, `SALES` | Buscar/crear lead por telefono e iniciar conversacion con plantilla si aplica. |
| `GET` | `/conversations` | `ADMIN`, `SALES` | Listar conversaciones. |
| `GET` | `/conversations/:leadId` | `ADMIN`, `SALES` | Detalle por lead. |
| `POST` | `/conversations/:leadId/read` | `ADMIN`, `SALES` | Marcar como leída. |
| `POST` | `/conversations/:leadId/close` | `ADMIN`, `SALES` | Cerrar conversación. |
| `POST` | `/conversations/:leadId/reopen` | `ADMIN`, `SALES` | Reabrir conversación. |
| `GET` (SSE) | `/chat/events` | `ADMIN`, `SALES` | Canal de tiempo real de la bandeja (ver `docs/chat-api-contract.md`). |

## Mensajes

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/message/lead/:leadId` | `ADMIN`, `SALES` | Historial de mensajes. |
| `GET` | `/message/conversations` | `ADMIN`, `SALES` | Vista legacy/agregada de conversaciones. |

## Outbound

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/outbound/templates` | `ADMIN`, `SALES` | Listar plantillas WhatsApp desde YCloud sin exponer API key a la SPA. |
| `POST` | `/outbound/template` | `ADMIN`, `SALES` | Enviar plantilla. |
| `POST` | `/outbound/text` | `ADMIN`, `SALES` | Enviar texto libre. |
| `POST` | `/outbound/media` | `ADMIN`, `SALES` | Enviar media. |

## Plantillas globales y de campaña

Detalle en [21](./21-plantillas-whatsapp-globales.md).

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET`/`POST` | `/templates` | `ADMIN`, `SALES_MANAGER` | Listar/crear plantillas globales. |
| `GET`/`PATCH`/`DELETE` | `/templates/:id` | `ADMIN`, `SALES_MANAGER` | Detalle/editar/eliminar plantilla global. |
| `POST` | `/templates/upload-image` | `ADMIN`, `SALES_MANAGER` | Subir imagen de cabecera. |
| `POST` | `/templates/:id/accounts` | `ADMIN`, `SALES_MANAGER` | Asociar la plantilla a una cuenta. |
| `DELETE` | `/templates/:id/accounts/:accountTemplateId` | `ADMIN`, `SALES_MANAGER` | Quitar la plantilla de una cuenta. |
| `POST` | `/templates/:id/sync` | `ADMIN`, `SALES_MANAGER` | Sincronizar con YCloud en sus cuentas. |
| `POST` | `/templates/sync-all` | `ADMIN`, `SALES_MANAGER` | Sincronizar todas las plantillas. |
| `POST` | `/templates/accounts/:accountId/bootstrap` | `ADMIN`, `SALES_MANAGER` | Dar de alta las plantillas base en una cuenta nueva. |
| `POST` | `/campaign-templates/accounts/:accountId/sync` | `ADMIN`, `SALES_MANAGER` | Sincronizar plantillas de Repetición/Reenganche de una cuenta con YCloud (ADR-003). |

## Webhooks

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `POST` | `/webhooks/ycloud` | Público/proveedor | Recibir webhook YCloud. |

## Dashboard

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/dashboard/metrics/first-message-responses` | Autenticado | Métricas generales. |
| `POST` | `/dashboard/metrics/account/first-message-responses` | `ADMIN` | Métricas por cuenta. |
| `GET` | `/dashboard/metrics/spend` | Autenticado | Consumo/gasto: `ADMIN` agrupado por cuenta; `SALES`/`SALES_MANAGER` su cuenta. |
| `GET` | `/dashboard/metrics/campaign-responses` | Autenticado | Respuestas a campañas automáticas por rango de fechas. |

## Media

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `POST` | `/media/upload` | `ADMIN`, `SALES`, `DESIGNER`, `DESIGNER_MANAGER` | Subir media para mensajes (ver doc 07 para la cuenta destino). |
| `POST` | `/media/upload-internal` | `ADMIN`, `SALES`, `DESIGNER`, `DESIGNER_MANAGER` | Subir adjuntos internos (bocetos) a storage propio. |
| `GET` | `/media-files/*key` | Público (clave no adivinable) | Servir archivos; `?filename=` y `?download=1` controlan nombre y descarga (ver doc 15). |

## Clichés

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `POST` | `/cliches` | `ADMIN`, `FACTORY_MANAGER`, `CLICHE_OPERATOR` | Crear cliché. |
| `GET` | `/cliches` | `ADMIN`, `FACTORY_MANAGER`, `CLICHE_OPERATOR` | Listar clichés. |
| `GET` | `/cliches/categories` | `ADMIN`, `FACTORY_MANAGER`, `CLICHE_OPERATOR` | Categorías. |
| `GET` | `/cliches/:id` | `ADMIN`, `FACTORY_MANAGER`, `CLICHE_OPERATOR` | Detalle. |
| `PATCH` | `/cliches/:id` | `ADMIN`, `FACTORY_MANAGER`, `CLICHE_OPERATOR` | Actualizar. |
| `DELETE` | `/cliches/:id` | `ADMIN`, `FACTORY_MANAGER`, `CLICHE_OPERATOR` | Eliminar. |
| `POST` | `/cliches/production-plan` | `ADMIN`, `FACTORY_MANAGER`, `CLICHE_OPERATOR` | Importar PDF producción. |

## Categorías de boceto (Configuración > Categorías)

| Método | Ruta | Roles | Notas |
|---|---|---|---|
| `GET` | `/design-request-categories` | `ADMIN`, `SALES`, `SALES_MANAGER`, `DESIGNER`, `DESIGNER_MANAGER` | Catálogo global, aparte de `lead-label-definitions`. |
| `POST` | `/design-request-categories` | `ADMIN` | |
| `PATCH` | `/design-request-categories/:id` | `ADMIN` | |
| `DELETE` | `/design-request-categories/:id` | `ADMIN` | Bloqueado si está asignada a alguna solicitud. |

Ver doc 17, sección "Categorías", para el detalle completo (por qué están separadas de las labels de lead, y la decisión explícita de no darle acceso a `DESIGNER_MANAGER`).

## Bocetos (tablero de diseño)

Ver doc 17 para el detalle funcional completo (columnas, SLA, roles, reportes).

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `POST` | `/design-board/requests` | `ADMIN`, `SALES` | Crear solicitud de boceto desde el chat de un lead. Acepta `categoryIds?: string[]` (una o varias categorías, ver doc 17). |
| `GET` | `/design-board/requests` | Todos los roles del módulo | Listar solicitudes (visibilidad por rol). Filtros opcionales para `DESIGNER_MANAGER`/`ADMIN`: `assignedUserId`, `createdByUserId`, `unassignedOnly=true` (solo sin diseñador asignado; prevalece sobre `assignedUserId` si llegan los dos). Para todos: `title`, `month` (`YYYY-MM` o `all`; mes en curso por defecto) y `approvedAllMonths=true` (la columna "Aprobados" muestra todos los aprobados sin archivar de cualquier mes; ver doc 17). |
| `GET` | `/design-board/requests/:id` | Todos los roles del módulo | Detalle de una solicitud. |
| `GET` | `/design-board/requests/search/quick` | Todos los roles del módulo | Buscador global de bocetos. |
| `GET` | `/design-board/requests/archive/search` | `ADMIN`, `SALES`, `SALES_MANAGER`, `DESIGNER`, `DESIGNER_MANAGER` | Buscar en archivados (`SALES`: solo los suyos). |
| `GET` | `/design-board/requests/by-lead/:leadId/latest` | Todos los roles del módulo | Última solicitud de un lead (enlace desde el chat). |
| `PATCH` | `/design-board/requests/:id` | `ADMIN`, `SALES`/`SALES_MANAGER` (dueña) | Editar título/instrucciones/país/tipo/`categoryIds` (reemplaza el set completo de categorías). |
| `PATCH` | `/design-board/requests/:id/assign` | `ADMIN`, `DESIGNER_MANAGER` | Asignar/desasignar diseñador. |
| `PATCH` | `/design-board/requests/:id/move` | `ADMIN`, `DESIGNER`, `DESIGNER_MANAGER` | Mover tarjeta ±1 columna. |
| `POST` | `/design-board/requests/:id/send-to-modification` | `ADMIN`, `SALES` (dueña), `DESIGNER_MANAGER` | Enviar a "Modificación" desde "Terminado" o "Aprobados" (sin archivar; deshace la aprobación). |
| `POST` | `/design-board/requests/:id/approve` | `ADMIN`, `SALES` (dueña), `DESIGNER_MANAGER` | Aprobar manualmente. |
| `POST` | `/design-board/requests/:id/pause` | `ADMIN`, `DESIGNER_MANAGER` | Pausar el plazo. |
| `POST` | `/design-board/requests/:id/resume` | `ADMIN`, `DESIGNER_MANAGER` | Reanudar el plazo. |
| `POST` | `/design-board/requests/:id/archive` | `ADMIN`, `DESIGNER_MANAGER` | Archivar desde "Aprobados" ("Marcar como hecho"). |
| `POST` | `/design-board/requests/:id/comments` | Todos los roles del módulo | Comentar (con hasta 20 adjuntos opcionales). |
| `PATCH`/`DELETE` | `/design-board/requests/:id/comments/:commentId` | Todos los roles del módulo | Editar/borrar comentario propio. |
| `DELETE` | `/design-board/requests/:id/attachments/:attachmentId` | Todos los roles del módulo | Borrar adjunto. |
| `PATCH` | `/design-board/requests/:id/attachments/:attachmentId/approved-version` | `ADMIN`, `SALES` | Marcar el adjunto como versión aprobada (requisito para aprobar). |
| `POST` | `/design-board/requests/:id/attachments/:attachmentId/forward` | `ADMIN`, `SALES` (dueña) | Reenviar el adjunto al lead por WhatsApp; si la tarjeta sigue en "Terminado", aplica la label personalizada `BOCETO_ENVIADO`. |
| `GET` | `/design-board/reports/summary` | `ADMIN`, `DESIGNER_MANAGER`, `SALES_MANAGER` | Reportes mensuales (terminados/aprobados/tasa/por país/por comercial); `byDesigner` se omite para `SALES_MANAGER`. Filtros: `createdByUserId`, `categoryId`, `country`, `dateFrom`/`dateTo`, `mode`. |
| `GET` | `/design-board/reports/my-approval-rate` | `SALES` | Tasa de aprobación personal del comercial. |
| `GET` | `/design-board/reports/weekly` | `ADMIN`, `DESIGNER_MANAGER`, `SALES_MANAGER` | Informe semanal de aprobaciones por categoría. |
| `GET` | `/design-board/events` | Todos los roles del módulo | Canal SSE de tiempo real. |

## Eventos legacy/manuales

| Método | Endpoint | Uso |
|---|---|---|
| `POST` | `/events/outbound/accepted` | Procesar evento outbound aceptado legacy/manual. Lo usa n8n en el primer contacto; la plantilla del envío registra la captación (ver [19](./19-atribucion-campanas-roi.md)). |
| `POST` | `/events/inbound/received` | Procesar evento inbound legacy/manual. |

## Atribución de captación y ROI de campañas

Detalle en [Atribución de captación y ROI semanal de campañas](./19-atribucion-campanas-roi.md).

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/acquisition/families` | `ADMIN`, `SUPPORT` | Familias de inversión con sus plantillas. |
| `POST`/`PATCH` | `/acquisition/families[/:id]` | `SUPPORT` | Crear/editar familias. |
| `GET`/`POST` | `/acquisition/templates` | `SUPPORT` | Listar/añadir equivalencias plantilla → familia (añadir reconstruye el histórico). |
| `PATCH`/`DELETE` | `/acquisition/templates/:id` | `SUPPORT` | Mover/asignar familia; borrar si no tiene toques. |
| `GET`/`PUT` | `/acquisition/spend` | `ADMIN`, `SUPPORT` | Objetivo €/mensaje por familia (vigente desde una fecha). La inversión diaria manual sigue en la API, pero la SPA ya no la edita: viene de Meta. |
| `GET`/`PATCH` | `/acquisition/settings` | `ADMIN`, `SUPPORT` / `SUPPORT` | Etiqueta de presupuesto enviado. |
| `GET` | `/acquisition/report` | `ADMIN`, `SUPPORT`, `MARKETING` | Embudo por mes, semana (martes–lunes) o día, por familia o país, con desvío y sobrecoste frente al objetivo. |
| `GET` | `/acquisition/report/conversion-lag` | `ADMIN`, `SUPPORT`, `MARKETING` | Tiempos de conversión y madurez. |
| `GET` | `/acquisition/distribution?from&to` | `ADMIN`, `SUPPORT`, `MARKETING` | Reparto de leads de n8n por comercial y segmento (LANDING, LANDING FRANCIA…), días sin reparto recibido. |
| `GET` | `/acquisition/distribution/control?from&to` | `SUPPORT` | Control por día: repartidos = contactados + fallidos. |
| `POST` | `/acquisition/ingest/distribution` | n8n (`X-API-Key`) | Totales del reparto del día. Reenviar el mismo día sustituye. |
| `POST` | `/acquisition/ingest/send-failure` | n8n (`X-API-Key`) | Envío de captación rechazado por YCloud. |
| `GET`/`PATCH` | `/acquisition/meta/settings` | `ADMIN`, `SUPPORT` / `SUPPORT` | Configuración de Meta Ads (cuenta publicitaria; el token no se expone). |
| `GET` | `/acquisition/meta/campaigns` | `ADMIN`, `SUPPORT` | Campañas de Meta con estado efectivo y vínculo a familia. |
| `POST`/`PATCH`/`DELETE` | `/acquisition/meta/campaigns[/:id]` | `SUPPORT` | Vincular campañas de Meta a familias. |
| `GET` | `/acquisition/meta/account-campaigns` | `SUPPORT` | Campañas de la cuenta de Meta (nombre, estado, familia asociada) para asociarlas desde Configuración. |
| `POST` | `/acquisition/meta/refresh` | `ADMIN`, `SUPPORT`, `MARKETING` | Sincroniza con Meta al abrir Campañas / ROI si la última sincronización tiene más de 10 minutos. Con `?force=true` (botón "Sincronizar con Meta" del panel) basta con 1 minuto. |
| `POST` | `/acquisition/meta/sync` | `SUPPORT` | "Sincronizar ahora": trae el gasto real de Meta Ads (ADR-009). |

## Asistente interno

Detalle en [16](./16-asistente-interno-dify.md) y [16b](./16b-assistant-knowledge-import.md).

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `POST` | `/assistant/query` | `ADMIN`, `SALES` | Preguntar al asistente. |
| `GET` | `/assistant/sessions[/:sessionId]` | `ADMIN`, `SALES` | Historial de sesiones. |
| `POST` | `/assistant/messages/:messageId/feedback` | `ADMIN`, `SALES` | Valorar una respuesta. |
| `GET` | `/assistant/feedback/review` | `ADMIN`, `SALES_MANAGER` | Cola de feedback a revisar. |
| `POST` | `/assistant/feedback/:feedbackId/annotate` | `ADMIN`, `SALES_MANAGER` | Guardar la respuesta correcta como corrección. |
| `POST` | `/assistant/feedback/:feedbackId/dismiss` | `ADMIN`, `SALES_MANAGER` | Descartar feedback. |
| `GET` | `/assistant/usage-by-account` | `ADMIN` | Consumo por cuenta. |
| `GET`/`POST` | `/assistant/corrections` | `ADMIN`, `SALES_MANAGER` | Listar/crear correcciones del asistente. |
| `PATCH`/`DELETE` | `/assistant/corrections/:correctionId` | `ADMIN`, `SALES_MANAGER` | Editar, activar/desactivar o eliminar una corrección. |
| `GET` | `/assistant/knowledge/datasets` | `ADMIN`, `SALES_MANAGER` | Datasets de conocimiento disponibles. |
| `GET`/`POST` | `/assistant/knowledge/imports` | `ADMIN`, `SALES_MANAGER` | Listar/subir importaciones de documentos. |
| `GET` | `/assistant/knowledge/imports/:importId` | `ADMIN`, `SALES_MANAGER` | Detalle de una importación. |
| `POST` | `/assistant/knowledge/imports/:importId/approve` | `ADMIN`, `SALES_MANAGER` | Aprobar y publicar en Dify. |
| `POST` | `/assistant/knowledge/imports/:importId/discard` | `ADMIN`, `SALES_MANAGER` | Descartar importación. |
| `GET` | `/assistant/knowledge/documents` | `ADMIN`, `SALES_MANAGER` | Documentos publicados. |
| `POST` | `/assistant/knowledge/documents/:documentId/status` | `ADMIN`, `SALES_MANAGER` | Activar/desactivar documento. |

## Fichaje y horas extra

Detalle en [18](./18-fichaje-horas-extra.md). Módulo: `ADMIN`, `FACTORY`, `FACTORY_MANAGER`; gestión: `ADMIN`, `FACTORY_MANAGER`.

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `POST` | `/time-tracking/clock` | Módulo | Fichar entrada/salida. |
| `GET` | `/time-tracking/employees` | Módulo | Listar empleados. |
| `POST` | `/time-tracking/employees` | Gestión | Crear empleado. |
| `PATCH`/`DELETE` | `/time-tracking/employees/:id` | Gestión | Editar/eliminar empleado. |
| `GET` | `/time-tracking/employees/:id/entries` | Módulo | Fichajes de un empleado. |
| `PATCH`/`DELETE` | `/time-tracking/entries/:id` | Gestión | Corregir/eliminar fichaje (recalcula importes). |
| `GET` | `/time-tracking/entries/:id/audit` | Gestión | Historial de cambios del fichaje. |
| `GET`/`PATCH` | `/time-tracking/rates` | Gestión | Tarifas de horas extra y tope de jornada. |
| `GET` | `/time-tracking/summary` | Gestión | Resumen agregado por periodo. |
| `GET`/`POST` | `/time-tracking/holidays` | Gestión | Listar/crear festivos. |
| `POST` | `/time-tracking/holidays/bulk` | Gestión | Carga masiva de festivos (CSV/calendario). |
| `DELETE` | `/time-tracking/holidays/:id` | Gestión | Eliminar festivo. |
| `GET` | `/time-tracking/purge/preview` | `ADMIN` | Previsualizar el borrado total del módulo (lo usa el script de escritorio). |
| `DELETE` | `/time-tracking/purge` | `ADMIN` | Borrado total del módulo; exige frase de confirmación. |

## Operación

| Método | Endpoint | Roles | Uso |
|---|---|---|---|
| `GET` | `/health` | Público | Estado de API, base de datos y RabbitMQ (ver doc 08). |
