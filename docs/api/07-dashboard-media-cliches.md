# Dashboard, media y clichés

## Dashboard

### Objetivo

Calcular métricas comerciales: respuesta a primeros mensajes, respuesta a campañas automáticas y consumo (coste) de WhatsApp por cuenta.

En todos los endpoints `SUPPORT` se comporta como `ADMIN`, y `SALES_MANAGER` como `SALES` (solo su cuenta), salvo donde se indica.

### Endpoint general

```http
GET /dashboard/metrics/first-message-responses
```

Parámetros:

- `from`;
- `to`;
- `groupByAccount` opcional.

Reglas:

- `ADMIN` consulta global.
- `ADMIN + groupByAccount=true` agrupa por cuenta y template.
- `SALES` consulta solo su cuenta.

### Endpoint por cuenta

```http
POST /dashboard/metrics/account/first-message-responses
```

Rol:

- `ADMIN`

Uso:

- Consultar métricas de una cuenta específica enviando `accountId` en body.

### Consumo por cuenta

```http
GET /dashboard/metrics/spend?from=&to=
```

- Suma `totalPrice` de los mensajes salientes con precio informado por YCloud en el rango, agrupado por cuenta, moneda y categoría de precio (`pricingCategory`), con el número de mensajes.
- `ADMIN`: todas las cuentas. `SALES`/`SALES_MANAGER`: solo su cuenta.

### Respuesta a campañas automáticas

```http
GET /dashboard/metrics/campaign-responses?from=&to=&type=&accountId=
```

- Tasa de respuesta del lead a cada `LeadCampaign` (ADR-006), agrupada por tipo y plantilla enviada.
- `type` opcional: `WEEK1_REENGAGEMENT`, `REPETITION_REMINDER` o `LABEL_RULE`.
- `ADMIN`: global, o acotado a `accountId`. `SALES`/`SALES_MANAGER`: siempre su cuenta.
- Detalle de cómo se registra la respuesta en doc 06.

## Media upload

### Objetivo

Subir archivos para usarlos en mensajes media. El almacenamiento local, la retención y la subida de adjuntos de bocetos (`/media/upload-internal`) se describen en doc 15.

Endpoint:

```http
POST /media/upload
```

Roles: `ADMIN`, `SUPPORT`, `SALES`, `SALES_MANAGER`, `DESIGNER`, `DESIGNER_MANAGER`.

Reglas:

- Usa `multipart/form-data`, campo `file`.
- Límite de Fenix: 100 MB (techo de seguridad; YCloud aplica límites menores por tipo de media).
- El archivo se mantiene en memoria durante la subida.
- Cuenta destino (`accountId`):

| Rol | Cuenta usada |
|---|---|
| `SALES` | Siempre la suya. |
| `SALES_MANAGER` | La indicada en `?accountId=` (por ejemplo, al chatear como otra comercial) o, si no la envía, la suya. |
| `ADMIN`, `SUPPORT`, `DESIGNER`, `DESIGNER_MANAGER` | `?accountId=` obligatorio; si falta, se rechaza. |

## Clichés

### Objetivo

Gestionar clichés/productos para fábrica y permitir importación desde plan de producción PDF.

Roles permitidos: `ADMIN`, `FACTORY_MANAGER`, `CLICHE_OPERATOR` (y `SUPPORT` por herencia). `FACTORY` no tiene acceso a clichés; solo a fichaje.

### Categorías

Valores:

- `ENVIO`
- `COMBO`
- `HAMBURGUESA`
- `PIZZA`
- `LONCHEADO`
- `SOBRES`
- `BOLSAS`
- `VASOS`
- `TARTAS`

### Endpoints

| Endpoint | Método | Uso |
|---|---|---|
| `/cliches` | `POST` | Crear cliché. |
| `/cliches` | `GET` | Listar clichés. |
| `/cliches/categories` | `GET` | Listar categorías. |
| `/cliches/:id` | `GET` | Obtener cliché. |
| `/cliches/:id` | `PATCH` | Actualizar cliché. |
| `/cliches/:id` | `DELETE` | Eliminar cliché. |
| `/cliches/production-plan` | `POST` | Importar PDF de plan de producción. |

### Importación de plan de producción

Endpoint:

```http
POST /cliches/production-plan
```

Reglas:

- Usa `multipart/form-data`.
- Campo de archivo: `file`.
- Límite: 10 MB.
- Procesa PDF en memoria.

