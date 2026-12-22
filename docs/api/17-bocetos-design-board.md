# Bocetos: tablero de solicitudes de diseño

## Objetivo funcional

Tablero Kanban para que una comercial pida un boceto a Diseño desde el chat de un lead, y el equipo de Diseño lo gestione con columnas, plazos en días hábiles, pausa, comentarios con adjuntos, reenvío al lead y reportes. Hay **un solo tablero global** (`DesignBoard`), compartido por todas las cuentas comerciales.

Módulo: `src/modules/design-board/`. Pantalla: `app/dashboard/bocetos`. Endpoints: doc 09.

Países (`DesignRequestCountry`): `ES` (por defecto), `FR`, `IT`, `DE`, `CH`.

Tipos de solicitud (`requestType`): `BOCETO` (por defecto), `REPET_BOCETO`, `MOD`, `REPET_MOD`, `REPET_ANADE`.

## Roles

`SUPPORT` tiene los mismos permisos que `ADMIN` en todo el módulo. `SALES_MANAGER` se trata como `SALES`, salvo en reportes.

| Rol | Alcance |
|---|---|
| `SALES` / `SALES_MANAGER` | Crea solicitudes y ve solo las suyas, en Nuevos, Modificación, En revisión, Terminado y Aprobados. Aprueba, envía a modificación y reenvía sus tarjetas. En "Aprobados" puede devolver la solicitud a modificación, pero no archivarla; "En revisión" es solo lectura y **no puede abrir el detalle**. `SALES_MANAGER` ve además "Reportes y estadísticas" e "Informe semanal". |
| `DESIGNER` | Ve todas las columnas excepto "Aprobados", solo sus tarjetas asignadas. Mueve ±1 columna y puede pausar/reanudar sus solicitudes. |
| `DESIGNER_MANAGER` | Asigna diseñador, ve "Aprobados" (no aprueba), pausa/reanuda, archiva, envía a modificación y ve reportes, "Por diseñador" y "Archivo". Su acceso a la SPA se limita a este módulo. |
| `ADMIN` | Todo, sin restricción. |

## Columnas

Nuevos → Modificación → En revisión → Terminado (`isFinal`) → Aprobados (`isApproved`).

- Movimiento normal: `PATCH /requests/:id/move`, ±1 columna, saltando "Modificación" salvo que la tarjeta ya esté en ella.
- Solo se entra a "Modificación" con `POST /requests/:id/send-to-modification`, desde "Terminado" o "Aprobados" (sin archivar). Reinicia el plazo a `modificationSlaBusinessDays` (1 día hábil por defecto).
- De "Aprobados" solo se sale así: `move` lo rechaza.
- La columna "Terminado" se ordena por `completedAt` (más reciente primero, invertible).
- `POST /requests/:id/archive` ("Marcar como hecho") saca una tarjeta de "Aprobados" del tablero sin borrar datos; sigue contando en reportes.

Filtros del tablero (`DESIGNER_MANAGER`/`ADMIN`): diseñador asignado, comercial creadora y "Sin asignar" (`unassignedOnly=true`, excluyente con el filtro por diseñador; si llegan ambos, prevalece `unassignedOnly`). Para el resto, filtro por título.

## Plazos (SLA) en días hábiles

`BusinessDaysService.computeBusinessDueAt()` cuenta periodos reales de 24 h hábiles:

- El día de entrada nunca cuenta. Corte a las **14:00 hora de España**: antes del corte, el día de entrada es el "día efectivo"; en o después, se toma el día siguiente.
- Desde el día siguiente al efectivo se cuentan N días hábiles, saltando fines de semana y festivos (`PublicHoliday`). `dueAt` es el último de ellos a las 14:00.
- Ejemplo: entra un miércoles antes de las 14:00 con 3 días → jueves (24 h), viernes (48 h), lunes (72 h) → `dueAt` lunes 14:00.

Plazo inicial según tipo (al crear y al cambiar `requestType`):

| Tipo | Días hábiles |
|---|---|
| `BOCETO` | 3 (4 si la descripción menciona vaso, pala, panini, "hamburguesa folding" o ensaladera, en singular o plural y como palabra completa) |
| `REPET_BOCETO` | 2 |
| `MOD`, `REPET_MOD`, `REPET_ANADE` | 1 |

Semáforo (calculado al leer):

- 🟢 más de 1 día hábil para `dueAt`;
- 🟠 1 día hábil o menos;
- 🔴 vencida;
- pausada: queda el color que tenía al pausar.

Pausa: `POST /requests/:id/pause` y `.../resume` (`DESIGNER_MANAGER`, `ADMIN` y el diseñador asignado). Al reanudar, `dueAt` se desplaza el tiempo real que estuvo pausada.

Cron `DesignRequestSlaSchedulerService` (cada hora, minuto 15): aplica `BOCETOS_ATRASADOS` una sola vez por solicitud vencida y no pausada (`overdueLabelAppliedAt`).

## Etiquetas de lead (ver doc 03)

| Momento | Etiqueta | Tipo |
|---|---|---|
| Crear la solicitud | `BOCETO_EN_PROCESO` | Sistema |
| Plazo vencido | `BOCETOS_ATRASADOS` | Sistema |
| Reenviar el boceto al lead estando en "Terminado" | `BOCETO_ENVIADO` | Personalizada (hay que crearla en Configuración > Etiquetas; si no existe, el reenvío se envía igual sin etiquetar) |
| Aprobar desde el tablero | `BOCETO_APROBADO` | Sistema |
| Enviar a modificación | `BOCETO_EN_PROCESO` | Sistema |

`BOCETO_EN_PROCESO`, `BOCETO_ENVIADO` y `BOCETO_APROBADO` son **mutuamente excluyentes**: `applyBocetoStageLabel()` aplica la nueva y quita las otras dos. Si aplicar la nueva falla, no quita las demás. Así, un boceto reenviado, devuelto a modificación y reenviado de nuevo no arrastra etiquetas viejas que puedan disparar reglas de mensajes por error.

`BOCETO_APROBADO` **no se puede asignar a mano**: `PATCH /leads/:leadId/label` la rechaza, y `GET /lead-label-definitions` la devuelve con `manuallyAssignable: false`. Solo la pone la aprobación desde el tablero.

## Categorías (Configuración > Categorías)

Catálogo global `DesignRequestCategory`, separado de las etiquetas de lead: sin `code`, sin automatizaciones; solo clasifica y filtra (por ejemplo "Vasos", "Caja de envío").

- `GET /design-request-categories`: cualquier rol del módulo.
- Alta, edición y borrado: solo `ADMIN`/`SUPPORT` (no `DESIGNER_MANAGER`, que no accede a Configuración). No se puede borrar una categoría asignada a alguna solicitud.
- `categoryIds` en `POST /design-board/requests` y `PATCH /design-board/requests/:id`: al editar **reemplaza** el conjunto (`[]` las quita todas; omitirlo no cambia nada). Solo ids activos.
- El formulario de creación de la SPA exige al menos una categoría. La API no lo valida (`categoryIds` sigue siendo opcional) y al editar se pueden quitar todas.
- Las respuestas devuelven `categories` aplanado, cada una con su `approved`.

### Aprobación parcial por categoría

Una solicitud puede quedar aprobada solo en algunas categorías (por ejemplo, el cliente aprueba vasos y bolsas pero no la caja).

- `DesignRequestCategoryAssignment.approved` (por defecto `true`).
- `POST .../approve` acepta `rejectedCategoryIds` con las categorías no aceptadas (deben estar asignadas a la solicitud). Cada aprobación reescribe el estado de todas las categorías: la última decisión manda.
- En la SPA, al aprobar se muestra un checklist con todas marcadas; las rechazadas aparecen tachadas en el detalle.

## Aprobar y "versión aprobada"

- Aprobar (`POST .../approve`) es exclusivo de la comercial dueña o `ADMIN`. Es el **único** camino para aprobar.
- Requiere al menos un adjunto marcado como **versión aprobada** (`isApprovedVersion`), ya marcado antes o enviado en la misma llamada (`approvedAttachmentIds`, que reemplaza el marcado previo). Si no, `BadRequestException`; la SPA oculta el botón y explica qué falta.
- `PATCH .../attachments/:attachmentId/approved-version` `{ approved }`: marca o desmarca (comercial dueña o `ADMIN`; el jefe de diseño solo consulta). Puede haber varios marcados (por ejemplo frontal y trasera). Vale para adjuntos de la tarjeta o de comentarios.
- La descarga de la versión aprobada es archivo por archivo, no en zip.
- El detalle lista los archivos de la versión aprobada ordenados por nombre, con orden numérico (V2 antes que V10).

### Devolver una solicitud aprobada a modificación

`POST .../send-to-modification` también acepta solicitudes en "Aprobados", para cuando el cliente pide cambios después de aprobar. Pueden hacerlo la comercial dueña, `DESIGNER_MANAGER` y `ADMIN`. Una archivada ("Marcar como hecho") no se puede devolver.

- Se deshace la aprobación: `approvedAt` y `completedAt` quedan vacíos, se desmarcan las versiones aprobadas y se limpian las categorías rechazadas. Para volver a aprobarla hay que marcar la versión nueva.
- El lead pasa de `BOCETO_APROBADO` a `BOCETO_EN_PROCESO`.
- **Estadísticas:** deja de contar como terminada y aprobada en los reportes, el informe semanal y el ROI. Al terminarla y aprobarla de nuevo cuenta una sola vez, en el mes en que se vuelve a terminar; el mes anterior baja en uno. El ROI la sigue atribuyendo al mes en que se creó la solicitud.
- Las indicaciones se escriben como comentario en cualquier momento; no son obligatorias. La comercial puede comentar en "Modificación".
- El historial conserva la aprobación anterior y la devolución. Cada aprobación avisa de nuevo.

## Búsquedas

| Buscador | Endpoint | Quién | Alcance |
|---|---|---|---|
| Tablero | `GET /design-board/requests` | Todos | Mes en curso por defecto, filtros del tablero. |
| Global | `GET /design-board/requests/search/quick?search=` | Todos | Título o instrucciones, cualquier fecha y estado, respetando la visibilidad del rol. Máx. 20 resultados, respuesta ligera, sin paginar (desplegable con debounce en la cabecera). |
| Archivo | `GET /design-board/requests/archive/search` | Todos los roles del módulo | `SALES` solo ve sus propios archivados (aunque mande `createdByUserId`); `SALES_MANAGER`, `DESIGNER`, `DESIGNER_MANAGER` y `ADMIN` ven todos. El detalle (`GET requests/:id`) abre cualquier archivado dentro de ese alcance. Solo archivadas, sin límite de fecha. Filtros: `search`, `requestType`, `categoryId`, `createdByUserId`, `assignedUserId`, `country`, `dateFrom`/`dateTo` (sobre `archivedAt`). Paginado (25 por defecto, máx. 100). Cada resultado incluye `approvedVersionAttachments`. Pestaña "Archivo". |

Para `SALES`, el buscador global no devuelve solicitudes en "En revisión".

### Filtro de mes del tablero y columna "Aprobados"

El tablero filtra por mes de creación (`month=YYYY-MM`, mes en curso por defecto; `month=all` para todo el histórico). Una solicitud no aprobada aparece también en el mes en que se envió por última vez a modificación, para que una de un mes anterior no desaparezca al devolverla.

| `approvedAllMonths` | "Aprobados" | Resto de columnas |
|---|---|---|
| `true` | Todos los aprobados **sin archivar**, de cualquier mes | Mes seleccionado |
| omitido o `false` | Mes seleccionado | Mes seleccionado |

- La SPA lo envía en `true` por defecto: check "Todos los meses (sin archivar)" en la cabecera de "Aprobados". Al desmarcarlo, la columna se acota al mes del tablero.
- Con `month=all` el check no tiene efecto (todo el tablero ya muestra todos los meses).
- Se siguen aplicando la visibilidad por rol y los demás filtros (título, diseñador, comercial). Para `SALES`, sus propios aprobados; `DESIGNER` sigue sin ver la columna.
- Al archivar una tarjeta deja de aparecer, como hasta ahora.

## Navegación entre chat y boceto

- `GET /design-board/requests/by-lead/:leadId/latest` → `{ id | null }`: último boceto visible del lead (excluye "En revisión" para `SALES`). Botón "Último boceto" en el chat, que abre el detalle en otra pestaña (`?requestId=`).
- Desde la tarjeta y el detalle, el nombre del lead enlaza al chat (`/dashboard/messages?leadId=&accountId=`), solo para roles con acceso a mensajes.

## Fechas en la tarjeta y el detalle

La tarjeta muestra la fecha y hora de creación ("Creado") y la fecha límite ("Vence") o, si ya está aprobada, la de aprobación ("Aprobado"). El detalle muestra la de creación en "Creado el", junto a la persona que la creó. La fecha y hora de creación, también en el buscador rápido, se muestran siempre en horario de Madrid; "Vence" y "Aprobado" usan la zona horaria del navegador.

## Comentarios y actividad nueva

- `POST /requests/:id/comments`: exige texto o al menos un adjunto; como mucho 20 adjuntos por comentario (hasta el 21/dic/2026 eran 10 y la SPA dejaba elegir 20, así que el comentario se rechazaba). Edición y borrado con `PATCH`/`DELETE .../comments/:commentId`. En la SPA, Enter envía y Shift+Enter hace salto de línea.
- Indicador de actividad nueva en la tarjeta, **por usuario**: se enciende si otra persona comentó o editó la solicitud (título, instrucciones, país, tipo o categorías; campos `lastEditedAt`/`lastEditedByUserId`) después de la última vez que ese usuario abrió el detalle. Abrir el detalle lo apaga.

## Reenviar al lead

`POST /requests/:id/attachments/:attachmentId/forward` (comercial dueña o `ADMIN`). El adjunto puede estar en la tarjeta o en un comentario.

- Ventana de 24 h abierta: se envía como mensaje de media libre.
- Ventana cerrada: plantilla según tipo de archivo (`boceto_jpg2` imagen, `boceto_pdf` documento) con el archivo real como cabecera. El archivo real se guarda en el `Message`, así la bandeja de Fenix muestra el archivo enviado y no la imagen de ejemplo de la plantilla (imagen, vídeo o enlace descargable según el formato).
- Marca `forwardedToLeadAt` en el adjunto y, si la tarjeta está en "Terminado", aplica `BOCETO_ENVIADO`.
- **Subida previa a WhatsApp** (desde el 16/dic/2026): antes de enviar, el archivo se lee del disco (`MessageMediaService.getLocalMedia`) y se sube con `YcloudService.uploadMedia`. El mensaje (o la cabecera de la plantilla) va con el **id** del archivo en vez del link, así Meta no tiene que descargarlo de `api.fenixcrm.site`. El `Message` sigue guardando el link para la bandeja.
  - Solo para tipos que admite la subida de WhatsApp: `image/jpeg`, `image/png`, PDF, Office y texto. El resto (webp, PSD, vídeo, audio…) va por link.
  - Si la subida falla (archivo ausente, cuenta sin teléfono, error de YCloud, respuesta sin id), se registra un aviso y se envía por link: el reenvío no se rompe.
  - Motivo: con el link, Meta tardaba a veces minutos en descargar el archivo (en los últimos 30 días, 14 de 74 reenvíos tardaron más de 1 min en pasar a "enviado"; máximo 5 min 38 s). Fenix lo servía al instante.

### Entrega real y reintento

`forwardedToLeadAt` solo indica que YCloud aceptó el envío: WhatsApp puede rechazarlo segundos después.

- El detalle (`GET /requests/:id`) añade a cada adjunto `forwardDelivery` = `{ status: "SENT" | "FAILED", errorCode, errorMessage }` (`null` = nunca reenviado). Sale del último `Message` del adjunto, sin columnas nuevas, así que también vale para reenvíos anteriores.
- `isCustomerWindowOpen` indica si la ventana de 24 h sigue abierta (ausente si la solicitud no tiene adjuntos).
- Reintento: cada intento `FAILED` estrena `clientRequestId` (`...:retry-N`). Si el último no ha fallado, se repite el mismo id y no se duplica el envío.
- SPA: muestra "No entregado" con el motivo y el botón "Reintentar"; comprueba la entrega a los 3, 8 y 20 s. Con la ventana cerrada y otro archivo reenviado en las últimas 24 h, pide confirmación.
- Error `131049`: límite de Meta de plantillas de marketing por cliente. Conviene esperar a que el cliente responda: abre la ventana y el resto sale como mensaje libre.
- La etiqueta `BOCETO_ENVIADO` se aplica al aceptar el envío y no se retira si WhatsApp lo rechaza.

### Arrastrar archivos a otra ventana (SPA)

Los adjuntos del detalle, las imágenes de la vista previa, las versiones aprobadas del archivo y las imágenes y documentos del chat se pueden arrastrar fuera del navegador (`lib/file-drag.ts`). Usa el tipo `DownloadURL`, propio de Chrome y Edge: al soltar, el navegador descarga el archivo con su nombre. Va de uno en uno; que una app acepte el archivo depende de ella. En Firefox, Safari y móvil sigue estando "Descargar".

## "En revisión": tarjeta visible, detalle bloqueado para SALES

La comercial ve su tarjeta en "En revisión", pero no puede abrir el detalle mientras el jefe de diseño la revisa. Lo impide el backend (`getRequestDetail()` → `ForbiddenException`), no solo la SPA, que muestra un aviso en vez de abrir el diálogo.

## Reportes

Cuentan el histórico completo, incluidas las tarjetas archivadas.

### `GET /design-board/reports/summary` (`ADMIN`, `DESIGNER_MANAGER`, `SALES_MANAGER`)

Parámetros: `dateFrom`, `dateTo`, `createdByUserId`, `categoryId`, `country`, `mode`.

- `createdByUserId`, `categoryId` y `country` (`ES`, `FR`, `IT`, `DE`, `CH`) se combinan y acotan todo el reporte: totales, desgloses y diseñadores. Ejemplo: `country=FR` muestra en `byCategory` las categorías de Francia.

- `mode: "range"`: un único periodo `[dateFrom, dateTo]`. Es lo que usa la SPA: un mes navegable con flechas (sin pasar del mes actual) y un sub-rango opcional dentro del mes.
- Sin `mode` (o `"months"`): los últimos 3 meses por separado.
- Por periodo:
  - totales: `completedCount`, `approvedCount`, `notApprovedCount`, `approvalRate`;
  - desgloses: `byCountry`, `byCreator` y `byCategory`, cada uno con terminados, aprobados, no aprobados y tasa;
  - `byDesigner`, con el detalle de títulos.
- `byCategory` cuenta como aprobada solo la categoría aceptada dentro de una solicitud aprobada. Una solicitud puede sumar en varias categorías.
- `byDesigner` solo cuenta `BOCETO` y `REPET_BOCETO`: las modificaciones no son trabajo nuevo.
- Para `SALES_MANAGER`, `byDesigner` y `byCategory` vienen vacíos y se ignora `categoryId`; `country` sí se aplica.

### `GET /design-board/reports/weekly` (`ADMIN`, `DESIGNER_MANAGER`, `SALES_MANAGER`)

"Informe semanal": por comercial y por cada uno de los últimos 3 meses, `pendingCount` (sin aprobar a día de hoy) y `approvedThisWeekCount` (aprobados en la semana `weekStart` + 7 días; por defecto, los últimos 7 días), más `approvedThisWeekByCategory` (solo categorías aceptadas). Ejemplo: 20 de agosto sin aprobar, se aprueban 2 esta semana → `pendingCount: 18`, `approvedThisWeekCount: 2`. Exportable a PDF desde la SPA (versión imprimible).

### `GET /design-board/reports/my-approval-rate` (`SALES`)

Bocetos terminados sin aprobar de la comercial, últimos 3 meses. El widget de la SPA que lo usaba está oculto; el endpoint sigue disponible.

Pestañas de la SPA:

| Pestaña | Quién la ve |
|---|---|
| Tablero | Todos |
| Reportes y estadísticas | `DESIGNER_MANAGER`, `ADMIN`, `SALES_MANAGER` |
| Informe semanal | `DESIGNER_MANAGER`, `ADMIN`, `SALES_MANAGER` |
| Por diseñador | `DESIGNER_MANAGER`, `ADMIN` |
| Archivo | Todos (`SALES` solo sus propios bocetos) |

## Tiempo real

`GET /design-board/events` (SSE) emite `design_request.created`, `.moved`, `.commented` y `.updated` con solo IDs; el cliente vuelve a consultar por REST. Para `SALES` filtra por cuenta.

## Notificaciones in-app (campanita)

`DesignBoardService` emite eventos de dominio y `DesignRequestNotificationsListener` decide destinatarios (con `dedupeKey`).

| Evento | Cuándo | Destinatarios |
|---|---|---|
| `DESIGN_REQUEST_READY` | Llega a "Terminado" | Comercial creadora |
| `DESIGN_REQUEST_COMMENTED` | Comentario nuevo | Si comenta Diseño, la comercial; si no, el diseñador asignado |
| `DESIGN_REQUEST_SENT_TO_MODIFICATION` | Enviada a modificación | Diseñador asignado |
| `DESIGN_REQUEST_APPROVED` | Aprobada | Diseñador asignado y todos los `DESIGNER_MANAGER` activos |
| `DESIGN_REQUEST_IN_REVIEW` | Entra a "En revisión" | Todos los `DESIGNER_MANAGER` activos |
| `DESIGN_REQUEST_UPDATED` | Se editan título, instrucciones, país, tipo o categorías | Diseñador asignado (si existe y no es quien edita); el mensaje lista los campos cambiados |

## Nombres de archivo con tildes y Ñ

Multer lee el nombre de los archivos subidos como Latin-1 y los navegadores lo envían en UTF-8: "navideña.png" se guardaba como "navideÃ±a.png". Desde el 14/dic/2026 todos los endpoints de subida usan `Utf8FileInterceptor` (`src/common/uploads/uploaded-file-name.ts`), que corrige el nombre antes de guardarlo. Afectaba a adjuntos de bocetos y comentarios, archivos enviados por chat, documentos del asistente, clichés y plantillas. Los archivos que llegan desde WhatsApp nunca tuvieron el problema.

Los 20 nombres guardados antes del arreglo (`DesignRequestAttachment.fileName`, `MediaUpload.originalName`, `Message.fileName`) se corrigieron en la base de datos el 14/dic/2026 con `convert_from(convert_to(col, 'LATIN1'), 'UTF8')`.

## Pendientes conocidos

- Crear la etiqueta personalizada "Boceto enviado" en Configuración > Etiquetas (no viene sembrada).
- "Crear boceto" aún no permite adjuntar archivos ya existentes del chat (`kind: 'FROM_CHAT'`), aunque el backend lo soporta.
- El filtro "por comercial" del tablero solo lista comerciales presentes en la vista actual.
- El buscador de archivo no tiene filtro por comercial en la UI (sí en el backend).

Histórico de decisiones: ADR-004 en el proyecto Claude "Fenix".
