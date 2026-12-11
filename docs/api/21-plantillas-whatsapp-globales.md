# Plantillas WhatsApp globales y plantillas de campaña

Módulos `src/modules/global-templates/`, `cloudinary/`, `template-status/` y `campaign-templates/`. Pantalla de la SPA: **Plantillas** (`app/dashboard/plantillas`).

## Objetivo

Cada comercial tiene su propio número de WhatsApp y su propio WABA en YCloud/Meta, y Meta aprueba las plantillas **por WABA**. Las plantillas globales permiten definir una plantilla una sola vez en Fenix y replicarla en el WABA de cada comercial, siguiendo el estado de aprobación de cada copia por separado.

## Modelo

| Entidad | Descripción |
|---|---|
| `GlobalWhatsappTemplate` | Definición única: `name`, `language`, `category`, `payload` (componentes header/body/footer/botones tal como se envían a YCloud). Único por `name + language`. |
| `GlobalWhatsappTemplateAccount` | Copia de la plantilla en una cuenta: `accountId`, `wabaId`, `officialTemplateId`, `status`, `statusDetail`, `lastWebhookPayload`, `lastSyncedAt`. Única por `globalTemplateId + accountId`. |
| `AccountGlobalTemplateStatus` | `PENDING`, `SUBMITTED`, `APPROVED`, `REJECTED`, `PAUSED`, `DISABLED`, `IN_APPEAL`, `ARCHIVED`, `ERROR`. |

## Contenido de una plantilla

| Campo | Reglas |
|---|---|
| `name` | Solo minúsculas, números y `_`. Inmutable tras crearla. |
| `language` | Código de idioma (máx. 20). Inmutable. |
| `category` | `MARKETING`, `UTILITY` o `AUTHENTICATION`. Inmutable (Meta no permite cambiarla por API). |
| Cabecera | Texto (máx. 60) o media `IMAGE`/`VIDEO`/`DOCUMENT` con `headerMediaUrl`. |
| `bodyText` | Obligatorio, máx. 1024, con hasta 10 ejemplos de variables (`bodyExamples`). |
| `footerText` | Opcional, máx. 60. |
| `buttons` | Hasta 10: `QUICK_REPLY`, `URL` o `PHONE_NUMBER` (texto máx. 25). |

La imagen de cabecera se sube con `POST /templates/upload-image` a Cloudinary (JPEG, PNG o WEBP, máx. 5 MB) y se usa su URL pública como `headerMediaUrl`. Credenciales: `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`.

## Flujos

### Crear

`POST /templates` guarda la definición y la crea en YCloud en **todas las cuentas comerciales activas**, una por una. Si una cuenta falla, no se aborta el lote: el error queda en `statusDetail` de esa copia con `status=ERROR`. Si no hay cuentas activas, se rechaza.

Reconciliación automática al crear en una cuenta:

- **409 ALREADY_EXISTS** (ya existía en Meta, creada fuera de Fenix o por un intento previo).
- **400 "Template Category Doesn't Match"** (ese WABA ya tiene una plantilla con el mismo nombre+idioma pero otra categoría).

En ambos casos se busca la plantilla en YCloud por nombre+idioma (tolerando espacios y variantes `es-ES`/`es_ES`) y se guarda su estado real. Solo si no se encuentra queda en `ERROR`, con un mensaje que indica revisarla en el WhatsApp Manager de Meta. La plantilla sigue sirviendo para enviar: el envío no filtra por categoría.

### Editar

`PATCH /templates/:id` actualiza cabecera, cuerpo, pie y botones, y llama a YCloud por cada cuenta donde ya está replicada. Las copias `ARCHIVED` no se editan; los fallos de una cuenta se registran sin frenar las demás.

### Cuentas

| Acción | Endpoint | Comportamiento |
|---|---|---|
| Agregar comercial | `POST /templates/:id/accounts` | Crea la copia en esa cuenta. Si existía una copia en `ERROR` o `REJECTED`, se borra y se reintenta. |
| Alta de comercial | `POST /templates/accounts/:accountId/bootstrap` | Asigna todo el catálogo de plantillas globales a una cuenta nueva, sin abortar si alguna falla. |
| Quitar comercial | `DELETE /templates/:id/accounts/:accountTemplateId` | Borra la copia en Fenix e intenta borrarla en YCloud; si YCloud falla, lo informa pero Fenix queda limpio. |
| Eliminar plantilla | `DELETE /templates/:id` | Borra del catálogo e intenta borrarla en cada cuenta; informa en cuántas no se pudo. |

### Sincronizar estados

- `POST /templates/:id/sync` ("Sincronizar estados"): vuelve a consultar YCloud para cada copia existente, incluidas las que están en `ERROR`. Si la plantilla no aparece en YCloud, no se pisa el estado, solo se anota el intento. No crea copias nuevas.
- `POST /templates/sync-all` ("Sincronizar todas"): lo mismo para todo el catálogo.

### Webhook `whatsapp.template.reviewed`

Cuando Meta aprueba, rechaza o pausa una plantilla, YCloud envía este webhook y el worker `template-status` actualiza todas las copias que coinciden en `wabaId + name + language` (un WABA puede tener varias cuentas). Si Meta envía un estado que Fenix no rastrea (`FLAGGED`, `PENDING_DELETION`…), no se cambia el estado; solo se guarda el payload para revisión.

Si el nombre coincide con una plantilla de campaña (ver abajo), el mismo webhook dispara también la sincronización de campañas de esa cuenta. Es best-effort: si falla, no afecta a la actualización de la plantilla global.

## Uso

- **Mensajes automáticos por etiqueta** (`LabelMessageRule`, doc 06): la regla referencia `templateName`; solo se envía si la copia de la cuenta del lead está `APPROVED`. Si no, se registra el salto con motivo `TEMPLATE_NOT_APPROVED`.
- **Envío manual y vista de conversación**: la previsualización de un mensaje de plantilla se arma a partir del `payload` global; si el envío llevaba un archivo real de cabecera (reenvío de bocetos), se muestra ese archivo.

En la lista (`GET /templates`) cada plantilla incluye `accountStatusCounts`: `total`, `approved`, `pending` (incluye `SUBMITTED`), `rejected`, `error`, `other`.

## Plantillas de campaña (Reenganche y Repetición)

Las campañas automáticas no usan `GlobalWhatsappTemplate`, sino `CampaignDefinition` + `AccountCampaignTemplate` (ADR-003). El catálogo `CAMPAIGN_TEMPLATE_REGISTRY` indica qué plantilla de YCloud alimenta cada campaña:

| Plantilla YCloud | Campaña |
|---|---|
| `recordatorio_repeticion` | Recordatorio de repetición (`REPETITION_REMINDER`) |
| `re_enganche` | Reenganche semana 1 (`WEEK1_REENGAGEMENT`) |

Añadir un tipo de campaña nuevo es añadir una fila al catálogo.

`POST /campaign-templates/accounts/:accountId/sync` ("Sincronizar campañas") sincroniza esas plantillas de una cuenta contra YCloud una vez aprobadas en Meta. Reglas:

- Se reutiliza la `CampaignDefinition` activa del mismo tipo e idioma, sin importar su `key`, para no crear duplicados.
- Si YCloud tiene varias variantes de idioma para la misma plantilla (`es`/`es_ES`), no se aplica nada de ese grupo salvo que se indique `preferLanguage`, por ejemplo `{ "recordatorio_repeticion": "es" }`. El conflicto queda marcado para revisión.
- Los scripts `sync-*-templates-from-ycloud.ts` siguen disponibles para uso manual multicuenta.

## Roles

Todos los endpoints de `/templates` y `/campaign-templates`: `ADMIN` y `SALES_MANAGER`.
