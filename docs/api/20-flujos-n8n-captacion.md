# Flujos de n8n de captación: reparto de leads y envío de plantillas

Documenta los dos workflows de n8n que llevan un lead de Meta hasta Fenix. Analizados a partir de los JSON exportados el 22/nov/2026 (`Reparto Leads` y `Envio Plantillas 2026`, ambos activos). La atribución de campañas que se apoya en ellos está en [19](./19-atribucion-campanas-roi.md).

## Visión general

```
Meta (formularios / landings)
  └─► Google Sheets "Reparto de leads" › pestaña Leads        (Nombre, WhastApp, Mensaje, Producto)
        │
        ▼  n8n "Reparto Leads" — lunes a viernes 10:00
  Google Sheets "Envío Plantillas" › 1 pestaña por comercial  (fila con Enviado = "No")
  Google Sheets "Reparto de leads" › Totales / Total Asignado (contadores del día)
        │
        ▼  n8n "Envio Plantillas 2026" — 1 ramal por comercial, 10:10–11:30
  YCloud POST /v2/whatsapp/messages/sendDirectly             (plantilla de la campaña)
        │ OK                                   │ error
        ▼                                      ▼
  Fenix POST /events/outbound/accepted     Fila marcada "Fallido" + Error en la hoja.
  + fila marcada "Enviado = Sí"            NO se llama a Fenix.
```

Ambos workflows tienen como error workflow "🚨 Alertas Errores n8n" (`DqB25n5Mg9QT6hRwchdR9`).

## 1. Reparto Leads

| Paso | Nodo | Qué hace |
|---|---|---|
| Disparo | `Schedule Trigger` | Cron `0 0 10 * * 1-5`: **lunes a viernes a las 10:00** (zona de la instancia, Europe/Paris = hora de España). |
| Lectura | `GS Origen - Leads`, `GS Origen - Config` | Lee **todas** las filas de la pestaña Leads y la configuración de comerciales (`Activo XX` / `Peso XX` por segmento). |
| Segmento | `Detectar + Contar + Asignar` | `detectSegment(Producto)`, por subcadenas y en este orden: `tarta` → TART; `francia` → FR; `italia` → IT; `suiza`/`sui` → SUI; `alemania` → DE; `españa` → ES; si no coincide ninguna → **ES**. |
| Reparto | ídem | Por segmento: baraja los leads y asigna con la lógica del ODS, `ROUND(total × peso / Σpesos)` más un ajuste exacto (las faltas van al que tiene menos, las sobras se quitan al que tiene más). Sin comerciales activos → `SIN_ASIGNAR`. DE no tiene columnas en Config, así que sus leads quedan `SIN_ASIGNAR`. |
| Salida | `GS Destino - Append por Comercial` | Añade una fila en la pestaña del comercial del libro **"Envío Plantillas"**: `Nombre`, `Teléfono` (= WhastApp), `Cantidad` (= Mensaje), `Campaña` (= Producto), `Fecha` (= `FechaAsignacion`, ISO UTC de la ejecución) y `Enviado = "No"`. |
| Contadores | `GS Origen - Totales (Update)`, `UpdateTotalsByComercia` → `Update row in sheet`, `Update Total Assigned` | Totales del día por país (España, Tartas, Francia, Italia, Suiza, Alemania) y tabla CAMPAÑA × comercial (LANDING, LANDING FRANCIA, LANDING ITALIA, LANDING SUIZA). `/tartas` cuenta dentro de LANDING (ES). |

Notas:
- El workflow **no borra** la pestaña Leads. El vaciado diario de la hoja se hace fuera de este flujo.
- Los leads que entran en fin de semana se reparten el lunes, que por eso concentra más volumen.
- `sui` como subcadena puede coincidir con productos que no son de Suiza.

## 2. Envio Plantillas 2026

Un ramal idéntico por comercial (19 nodos cada uno). Cada comercial tiene **su propio número de WhatsApp** (`from`), es decir, su propia cuenta en Fenix (`wabaId` + `phoneE164`).

| Comercial | Pestaña | Hora | Pausa entre envíos |
|---|---|---|---|
| Sofía | Sofía | 10:10 | 15 s |
| Verónica | Veronica | 10:20 | 15 s |
| Lidia | Lidia | 10:30 | 15 s |
| Lucía | Lucia | 10:40 | 15 s |
| Tamara | Tamara | 10:50 | 30 s |
| Conchi | Conchi | 11:00 | 20 s |
| Jessica | Jessica | 11:10 | 20 s |
| Reme | Reme | 11:20 | 20 s |
| Estefanía | Estefania | 11:30 | 15 s |
| Diana | Diana | 11:30 | 15 s |

Los triggers se disparan **todos los días**, pero solo envían filas asignadas ese día (ver el filtro), así que en la práctica solo hay envíos de lunes a viernes.

| Paso | Nodo | Qué hace |
|---|---|---|
| Plantillas | `Get Capains` | Lee la pestaña **Plantillas** de "Envío Plantillas": `Campaña` (= Producto, p. ej. `/landing-combo`) → `Plantilla`, `Idioma`, `Imagen`. Es la tabla de equivalencias campaña → plantilla. |
| Pendientes | `Get Customers` | Filas de la pestaña del comercial con `Enviado = "No"`. |
| Filtro de fecha | `Filter By Date` | `Fecha` posterior a `$now.toUTC().toISODate()`: **solo filas asignadas hoy** (fecha UTC). Una fila que no se envía su día **no se reintenta** al día siguiente. |
| Campaña → plantilla | `Match Customer Campain` | Busca `Campaña` en Plantillas (normalizada a minúsculas y sin espacios). Si no la encuentra, `Plantilla` queda vacía. |
| Bucle | `Loop Over Items` + `Wait` | De uno en uno, con la pausa de la tabla. |
| País | `Extract Country` | Por subcadena de `Campaña`: `francia` → FR, `italia` → IT, `suiza` → CH, `alemania` → DE; si no, ES. |
| Teléfono | `Formatear Número` | Normaliza a E.164 según el país (ES: 9 dígitos que empiezan por 6/7/8/9; FR: 9–10 dígitos; IT: 3… o 0…; CH y DE con prefijo **+41**). Si no cuadra, `phoneFormatted = null`. |
| Envío | `Send Message With Image` / `Without Image` (`If` según `Imagen`) | `POST https://api.ycloud.com/v2/whatsapp/messages/sendDirectly` con la plantilla, el idioma, la imagen de cabecera opcional, `from` del comercial y `to` formateado. `onError: continueRegularOutput`. |
| ¿Error? | `If` sobre `$json.error` | **Sin error** → `Edit Fields` (añade `leadName` = Nombre) → **`Post Fenix`** → `Update row in sheet` (`Enviado = "Sí"`, `Estado` = status de YCloud, `MessageId`). **Con error** → `Parse Error` → `Update Error row in sheet` (`Estado = "Fallido"`, `Error` legible y `MessageId` = requestId). **No se llama a Fenix.** |

### Body que n8n envía a Fenix (`POST /events/outbound/accepted`)

La respuesta de YCloud reenviada tal cual, más `leadName`:

```json
{ "id", "wamid", "status", "from", "to", "wabaId", "type", "template",
  "createTime", "updateTime", "pricingCategory", "leadName" }
```

No se envía `leadEmail` ni `producto`. La campaña llega a Fenix **solo a través de `template.name`**, que es la base de la atribución del doc 19.

## 3. Implicaciones para Fenix

| Situación | Hoja "Envío Plantillas" | Fenix |
|---|---|---|
| Envío aceptado por YCloud | `Enviado = Sí`, `Estado` = accepted… | Lead + mensaje + toque de captación. Si luego falla, el webhook lo pasa a `FAILED`, pero **cuenta**. |
| YCloud rechaza el envío al momento (número mal formado, plantilla vacía porque la campaña no está en Plantillas, número sin WhatsApp…) | `Estado = Fallido` + `Error` | **Nada**: n8n no llama a Fenix. El lead aparece en el reparto (y en los contadores) pero no en Fenix. |
| Fenix responde con error (400/500) en `Post Fenix` | La fila sigue `Enviado = No`, aunque el WhatsApp **sí salió** | El nodo **no tiene `onError`**: la ejecución de ese comercial se corta (salta la alerta) y **los leads siguientes de su lista ese día no se envían**. Al día siguiente el filtro de fecha los excluye. |
| Fila con la misma `Teléfono` repetida | Las actualizaciones se hacen por `Teléfono` (`matchingColumns`), así que pueden pisarse entre sí | Un lead por número y cuenta. |

Caso real (LANDING COMBO, lunes 16/11/2026): 32 leads repartidos, 1 con `Estado = Fallido` y error de YCloud `400 PARAM_MISSING "Either 'to' or 'recipient' must be provided"`, y 31 en Fenix. Ese error significa que `Formatear Número` no pudo normalizar el teléfono (`phoneFormatted = null`) y el envío salió sin destinatario. El lead **no se registró en Fenix**, que es el comportamiento esperado del flujo.

Conciliación verificada por el usuario (LANDING COMBO, 16 y 17/11/2026): **leads repartidos − filas `Fallido` = leads en Fenix**, exacto los dos días (32 − 1 = 31; 9 − 1 = 8). Las diferencias con el Excel de estadísticas (33 y 11) venían de ese Excel, no del flujo ni de Fenix. Para conciliar, la referencia es la hoja "Envío Plantillas" (que no se borra), no la pestaña Leads del reparto (que se vacía a diario).

Consecuencias para conciliar con el Excel:

- **Diferencias "Excel > Fenix"** en un día: buscar en la pestaña de cada comercial de "Envío Plantillas" las filas de ese día (`Fecha`) con la campaña en cuestión y **`Estado = Fallido`**. La columna `Error` dice el motivo.
- **Desfase de un día entre el Excel y Fenix** (más un día, menos al siguiente): el envío no puede salir otro día por el filtro de fecha, así que la causa está en cómo se asigna la fecha en el Excel de estadísticas, no en n8n ni en Fenix.

## 4. Riesgos y mejoras posibles

Los avisos a Fenix (sección 5) están activos desde el 21/dic/2026, en Fenix y en n8n.

- `Post Fenix` sin `onError`: un fallo de Fenix corta el resto de envíos del comercial ese día. Con `continueRegularOutput` y registrando el error en la hoja, se aislaría cada lead.
- Los rechazos inmediatos de YCloud no llegan a Fenix: no hay rastro en el CRM de leads repartidos que no se pudieron contactar. Se podría enviar a Fenix un evento de "fallo de envío" para que aparezcan en el reporte de captación.
- `Filter By Date` con fecha UTC: los envíos fallidos o pendientes no se reintentan nunca.
- DE se formatea con +41 (Suiza) y en el reparto queda `SIN_ASIGNAR` (no hay columnas DE en Config).

## 5. Avisos a Fenix (contrato v1)

Desde el 21/dic/2026 Fenix acepta dos avisos más de n8n, con la misma cabecera `X-API-Key` que `POST /events/outbound/accepted`. Los dos llevan `schemaVersion: 1`; otra versión se rechaza con 400. Uso en Fenix: [19](./19-atribucion-campanas-roi.md#reparto-de-leads-y-fallidos-de-envío-21dic2026).

### `POST /acquisition/ingest/distribution` — al terminar "Reparto Leads"

```json
{
  "schemaVersion": 1,
  "date": "2026-12-21",
  "executionId": "{{ $execution.id }}",
  "unassigned": 2,
  "items": [
    { "salesRep": "Sofía", "segment": "LANDING", "count": 12 },
    { "salesRep": "Sofía", "segment": "LANDING FRANCIA", "count": 3 }
  ]
}
```

- `date`: día del reparto en hora de España. Volver a enviar el mismo día **sustituye** los totales (respuesta `replaced: true`).
- `segment`: el de la tabla CAMPAÑA × comercial (LANDING incluye tartas). Un segmento nuevo aparece como columna nueva.
- Solo totales: ningún dato de leads.

### `POST /acquisition/ingest/send-failure` — rama de error de cada comercial

```json
{
  "schemaVersion": 1,
  "from": "+34645730616",
  "to": "+34611111111",
  "template": "cajas_pizza_es",
  "campaign": "/landing-pizza",
  "reason": "Either 'to' or 'recipient' must be provided",
  "errorCode": "PARAM_MISSING"
}
```

- `from` (obligatorio): número del comercial. `to`: el teléfono formateado si se pudo, si no el de la hoja; Fenix solo guarda su huella. `template` vacía si la campaña no está en "Plantillas" (va a "Sin familia asignada" con `campaign`).
- `occurredAt` (opcional, ISO): por defecto, el momento de recepción.
- Repetir el aviso no duplica (respuesta `status: duplicate`).

### Cambios aplicados en n8n (21/dic/2026)

| Flujo | Cambio |
|---|---|
| "Reparto Leads" | `UpdateTotalsByComercia` → "Totales para Fenix" (Code, arma el aviso v1 con la tabla CAMPAÑA × comercial; SIN ASIGNAR va a `unassigned`) → "Enviar reparto a Fenix" (HTTP, credencial `Fenix-key`, 3 reintentos, `continueRegularOutput`). Va en paralelo a la escritura en la hoja "Totales". |
| "Avisar fallo a Fenix" (`0wEpw6kAHj8pGOkp`) | Subflujo nuevo: entradas `from`, `to`, `template`, `campaign`, `reason`, `errorCode` → POST a `ingest/send-failure` (3 reintentos, `continueRegularOutput`). Recorta los textos a los límites del contrato. |
| "Envio Plantillas 2026" | En cada ramal: `Parse Error` → "Avisar fallo a Fenix (comercial)" (Execute Sub-workflow sin esperar), en paralelo a "Update Error row in sheet". `to` = teléfono formateado o el de la hoja; `errorCode` sale del mensaje de YCloud. |
| "Envio Plantillas 2026" | "Post Fenix": 3 reintentos y `continueRegularOutput`: un fallo de Fenix ya no corta los envíos de esa comercial (lo detecta el control). |
| "Envio Plantillas 2026" | "Update row in sheet": `MessageId` y `Estado` salen de la respuesta de YCloud (`Edit Fields`); antes leían la respuesta de Fenix, que no los trae, y quedaban vacíos (el ramal de Sofía ya estaba bien). |

- Copia previa de los dos flujos: `backups/n8n/2026-12-21-antes-de-avisos-fenix/` (fuera de los repos) y el historial de versiones de n8n.
- Probado con datos fijados (sin reparto ni envíos reales, sin llamar a Fenix). La primera prueba real es el reparto siguiente.
- `ACQUISITION_ALERT_EMAILS` está en el `.env` del servidor desde el 21/dic/2026.

### Arreglo del 22/dic/2026: teléfonos no válidos

El primer día real, 5 envíos fallaron con `PARAM_MISSING` (YCloud recibió el mensaje sin número) y el aviso a Fenix falló también: el teléfono de la hoja llega como número y la entrada `to` del subflujo exige texto, así que n8n marcaba la ejecución como fallida (correo de error). Los envíos al resto de leads sí salieron.

| Cambio (en las 10 ramas) | Detalle |
|---|---|
| "Avisar fallo a Fenix (comercial)" | `to`, `template`, `campaign` y `reason` se pasan con `String(...)`. |
| "Rescatar prefijo (comercial)" | Nodo nuevo tras "Formatear Número". Si no se pudo formatear con las reglas del país de la landing pero el número ya trae un prefijo conocido sin `+` (34, 33, 39, 41, 49, con la longitud de ese país), lo acepta. Caso real: móvil italiano `39…` en una landing española. |
| "¿Teléfono válido? (comercial)" → "Teléfono no válido (comercial)" | Sin teléfono válido ya no se llama a YCloud: se genera el error `Teléfono no válido (code: INVALID_PHONE): …`, que sigue por `Parse Error` (hoja: Fallido) y avisa a Fenix con `errorCode: INVALID_PHONE`. |

- Los 5 fallos del 22/dic se registraron a mano en Fenix con el mismo endpoint.
- Copia previa: `backups/n8n/2026-12-22-antes-de-arreglo-telefonos/`.
- Sin cambiar: los números de otros países (p. ej. México, `52…`) siguen siendo no válidos, y las landings de Alemania usan las reglas de Suiza (`+41`) en "Formatear Número".
