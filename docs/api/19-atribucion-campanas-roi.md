# Atribución de captación y ROI de campañas

Mide por semana (martes–lunes) y por día la efectividad de las campañas de Meta por **familia de inversión** (p. ej. `LANDING PIZZA FRANCIA`):

**inversión diaria → mensajes (leads) → presupuestos / bocetos pedidos → bocetos aprobados**, con un objetivo de €/mensaje por familia.

Decisión de arquitectura: `claude/adr-007-atribucion-landings-roi.md` (proyecto Fenix).

## Flujo de captación

1. Meta → hoja "Reparto de leads" de n8n.
2. n8n reparte el lead y lo contacta con la **plantilla de WhatsApp de su campaña** (p. ej. `cajas_pizza_es`), pasando por Fenix: `POST /events/outbound/accepted`.
3. Fenix guarda un `LeadAcquisitionTouch` por cada envío con plantilla.

Ese endpoint solo lo usa n8n. Los envíos manuales desde Fenix (OutboundService + webhook de estado) **no** pasan por él y no cuentan como captación. Tampoco cuenta quien escribe por su cuenta. No hace falta ningún cambio en n8n.

## Reglas de negocio

| Regla | Detalle |
|---|---|
| Mensajes (leads) | Leads distintos con un toque en el periodo, en la familia de la plantilla de ese envío. |
| Boceto pedido | La **primera** solicitud de boceto del lead con `requestType = 'BOCETO'` (o `null` en solicitudes antiguas). |
| Atribución | Esa solicitud se atribuye al **último toque del lead anterior a su creación** (si el lead re-entró por otra campaña, cuenta la última). |
| Aprobado | Esa misma solicitud con `approvedAt` no nulo, aunque tenga varias categorías. |
| Presupuesto | Primera asignación al lead de la etiqueta configurada como "Presupuesto enviado" (`LeadLabelAssignment.assignedAt`), atribuida igual: último toque anterior. Cuenta en el periodo de entrada del lead. |
| Semana | **Martes a lunes** (`Europe/Madrid`) del toque atribuido = semana de entrada del lead. n8n solo envía de lunes a viernes y los leads del fin de semana se contactan el lunes, que cierra la semana. Clave = el martes. |
| Día | Día de envío del toque: mar, mié, jue, vie y lun. Sábado y domingo se agregan al lunes siguiente. |
| Inversión | Desde el primer día con gasto sincronizado de Meta (`CampaignDailySpend`, 06/dic/2026): suma del gasto real de las campañas de la familia ese día (sin dato = sin inversión ese día; familias sin campaña en Meta quedan sin inversión). Antes de esa fecha: importe **diario** manual por familia, vigente desde su fecha hasta el siguiente cambio. Ambos cubren todos los días naturales; inversión de un periodo = suma de sus días (el lunes de la vista diaria incluye sábado y domingo). |
| Objetivo €/mensaje | Por familia, con historial por fecha. Cada lead toma el objetivo vigente el día de su entrada; el del periodo es la media ponderada por mensajes (sin mensajes, la media de los objetivos de sus días de envío). €/mensaje real > objetivo = rojo; ≤ = verde. |
| Desvío y sobrecoste | Por familia y periodo. **Sobrecoste** = inversión − Σ(objetivo vigente el día de entrada de cada mensaje); negativo = ahorro. **Desvío** = sobrecoste / ese coste objetivo (equivale a €/mensaje real ÷ objetivo − 1). Con inversión y sin mensajes, todo es sobrecoste y el desvío queda vacío. Sin inversión, sin objetivo o con algún mensaje sin objetivo: vacío (`null`). País, totales y varios periodos suman las familias; "Sin familia asignada" no cuenta. |
| Ventas a clientes nuevos | Solo en `granularity=month`: suma de los importes del mes para los `salesFamilyCodes` de la landing en su país. No están atribuidas a leads ni a campañas. Ver "Ventas a clientes nuevos". |
| Sin toque previo | Si el lead no tiene ningún toque anterior a su primera BOCETO, no se atribuye. |

Todo se calcula al consultar (sin snapshot): reasignar plantillas, borrar solicitudes o cambiar su tipo se refleja en el histórico.

## Entidades

| Modelo | Descripción |
|---|---|
| `InvestmentFamily` | Unidad de inversión: `name` único, `country` (`DesignRequestCountry`: ES/FR/IT/DE/CH), `sortOrder`, `active`, `salesFamilyCodes` (códigos del servicio de ventas). |
| `NewCustomerSale` | Copia de las ventas a clientes nuevos: `month` (día 1), `familyCode`, `countryCode`, `amount` (4 decimales, sin IVA), `syncedAt`. Única por mes, familia y país. |
| `AcquisitionTemplate` | Plantilla de captación (`templateName` único, tal como en YCloud) → `familyId` (null = pendiente de asignar). `autoCreated` si la registró la captura. |
| `LeadAcquisitionTouch` | Toque de captación: `leadId`, `templateId`, `templateName`, `occurredAt` (hora del proveedor), `externalMessageId` único (id de YCloud), `source` (`LIVE` \| `BACKFILL` \| `BACKFILL_LEAD`). Append-only. |
| `FamilySpendRate` | Inversión diaria: `familyId`, `effectiveFrom` (`date`), `dailyAmountCents` (0 = deja de invertir). Único por `(familyId, effectiveFrom)`. Sustituye a `FamilyWeeklySpend` (migración `20261123100000`: importe/7 desde el lunes de cada semana cargada y 0 desde el lunes siguiente si no había más). |
| `FamilyLeadTarget` | Objetivo de €/mensaje: `familyId`, `effectiveFrom`, `targetCentsPerLead` (`null` = sin objetivo desde esa fecha). |
| `AcquisitionSettings` | Fila única `default`: `quoteLabelCode` = `code` de la etiqueta "Presupuesto enviado" (la migración la busca por nombre). |

## Captura (`POST /events/outbound/accepted`)

- Usa `template.name` del envío.
- Plantilla en el catálogo → toque con esa plantilla.
- Plantilla desconocida → se crea un `AcquisitionTemplate` sin familia (aparece como **Pendiente** en Configuración) y el toque se guarda igual.
- Idempotente por `externalMessageId`.
- Nunca bloquea el registro del mensaje: los errores se registran en log.
- El campo `producto` del DTO (de la primera versión) se sigue aceptando pero se ignora.

## Histórico (backfill)

Los toques anteriores se reconstruyen desde `Message`, con los envíos que entraron por el endpoint de n8n:

- `direction = OUTBOUND`, `templateName` en el catálogo y `externalId` nulo;
- `rawPayload` con las claves `wabaId` y `template` (body plano de n8n);
- sin `source` (envíos manuales de Fenix) ni `whatsappMessage` (mensajes reconstruidos desde webhooks).

Después, para los leads que siguen **sin ningún toque**, se usa `Lead.firstOutboundTemplateName` + `firstOutboundAt` si la plantilla está en el catálogo (`source = BACKFILL_LEAD`). Cubre los leads antiguos, cuyo primer envío llegó reconstruido desde el webhook de YCloud. Es una aproximación: si n8n volvió a contactar al lead, la plantilla es la última y la fecha, la primera.

Se ejecuta en la migración `20261122180000_acquisition_by_template` para las plantillas sembradas, y al crear o renombrar una plantilla desde Configuración (`AcquisitionTouchService.backfillTemplate`). Es idempotente.

## Endpoints

| Método | Ruta | Roles | Descripción |
|---|---|---|---|
| GET | `/acquisition/families` | ADMIN, SUPPORT | Familias con sus plantillas. |
| POST | `/acquisition/families` | SUPPORT | Crear familia (`name`, `country`, `sortOrder?`, `salesFamilyCodes?`). |
| PATCH | `/acquisition/families/:id` | SUPPORT | Editar nombre, país, orden, `active` o `salesFamilyCodes`. 409 si otra landing del mismo país ya tiene ese código. |
| GET | `/acquisition/templates` | SUPPORT | Plantillas (pendientes primero) con `touchCount`. |
| POST | `/acquisition/templates` | SUPPORT | Añadir plantilla (`templateName`, `familyId?`); reconstruye su histórico y devuelve `backfilled`. |
| PATCH | `/acquisition/templates/:id` | SUPPORT | Asignar/mover familia (`familyId`, `null` = sin familia) o renombrar (solo si no tiene toques). |
| DELETE | `/acquisition/templates/:id` | SUPPORT | Solo si no tiene toques. |
| GET | `/acquisition/spend?date=YYYY-MM-DD` | ADMIN, SUPPORT | Importe diario y objetivo vigentes ese día (por defecto hoy) por familia activa, con `spendEffectiveFrom`, `targetEffectiveFrom` y `nextChangeFrom` (cambio guardado después). |
| PUT | `/acquisition/spend` | ADMIN, SUPPORT | `{ date, items: [{ familyId, dailyAmountCents?, targetCentsPerLead? }] }`. Campo omitido = sin cambios; solo se guarda (desde `date`) lo que difiere de lo vigente. `targetCentsPerLead: null` quita el objetivo. |
| GET | `/acquisition/settings` | ADMIN, SUPPORT | Etiqueta de presupuesto configurada. |
| PATCH | `/acquisition/settings` | SUPPORT | `{ quoteLabelCode \| null }`. |
| GET | `/acquisition/report?granularity=week\|day\|month&from&to&groupBy=family\|country` | ADMIN, SUPPORT, MARKETING | Embudo por periodo. `week`: semanas martes–lunes, por defecto las últimas 8 (máx. 104). `day`: días de envío, por defecto la semana actual (máx. 92 días). `month` (15/dic/2026): meses naturales con todos sus días, por defecto los últimos 6 (máx. 24); un mes está maduro cuando su último día ya cumplió el plazo de madurez. Sustituye a `/report/weekly`. |
| GET | `/acquisition/report/conversion-lag?from&to` | ADMIN, SUPPORT, MARKETING | Tiempos de conversión. Por defecto las últimas 26 semanas. |
| POST | `/acquisition/meta/refresh` | ADMIN, SUPPORT, MARKETING | Lo llama la SPA al abrir Campañas / ROI. Sincroniza con Meta solo si la última sincronización tiene más de 10 minutos (las llamadas simultáneas comparten una corrida). Devuelve `{ refreshed, lastSyncedAt, error }`. |

El catálogo es exclusivo de SUPPORT: la herencia de roles SUPPORT→ADMIN es unidireccional (mismo criterio que `LabelMessageRule`).

### Reporte por periodo

`periods[]` = `{ key, start, end, status }` (en `day`, el lunes tiene `start` = sábado). Cada fila (familia, país o "Sin familia asignada") trae por periodo `leads`, `quotes`, `bocetos`, `approved`, `spendCents` (`null` = sin inversión cargada, distinto de 0) `targetCentsPerLead`, `overspendCents` (sobrecoste en céntimos), `deviationRatio` (desvío, 0.25 = +25 %) `failed` (envíos rechazados, ver abajo) y `newCustomerSalesCents` (ventas a clientes nuevos; `null` fuera de la vista mensual, sin códigos o sin datos), más `totals`. `failuresTrackedFrom` = primer día con datos de n8n (reparto o fallo); los periodos anteriores traen `failed: null`. `quoteLabel` = etiqueta usada para los presupuestos (`null` = no configurada, `quotes` = 0). Familias inactivas solo aparecen si tienen datos.

Estado de cada periodo:

| Estado | Significado |
|---|---|
| `CURRENT` | Periodo en curso (o futuro). |
| `IN_PROGRESS` | Cerrada, pero todavía pueden llegar aprobaciones. |
| `MATURE` | Ya pasaron `maturity.weeks` semanas desde su inicio. |

`maturity.weeks` se calcula con los datos de las últimas 26 semanas: la semana desde la entrada en la que se alcanza el 80 % de las aprobaciones. Con menos de 10 aprobaciones se usa 4 (`estimated: true`).

### Tiempos de conversión

**No dependen de la captación de n8n.** Se calculan sobre la primera solicitud BOCETO de **cada** lead creada en el rango (semana de creación del boceto; por defecto las últimas 26 semanas), venga o no de una campaña. Dos tramos, con media, mediana, p80 y p90 (días):

| Tramo | Desde | Hasta |
|---|---|---|
| `daysReplyToBoceto` | Primera respuesta del lead (primer mensaje `INBOUND`, `Message.occurredAt`) | Creación de la primera solicitud BOCETO |
| `daysBocetoToApproval` | Creación de la solicitud | `approvedAt` |

Primera respuesta: el primer mensaje entrante anterior al boceto y, si el lead tuvo un contacto de n8n antes del boceto, posterior al último de esos contactos (para no tomar una respuesta de una campaña anterior). Sin contacto de n8n equivale a `Lead.firstInboundAt`. `replied` = bocetos con respuesta previa (los que no la tienen quedan fuera del primer tramo).

`byFamily` agrupa por la familia del último contacto de n8n; los leads sin contacto van en `__no_campaign__` ("Sin contacto de n8n").

`curve`, `curveSample`, `maturityWeeks` y `daysEntryToApproval` salen de la cohorte de campañas (semana del contacto de n8n) y solo sirven para la madurez.

## UI (Fenix-SPA)

- **Dashboard > Campañas / ROI** (ADMIN y SUPPORT; MARKETING en lectura, sin el diálogo de objetivos y sin el resto del Dashboard): botones Mensual (por defecto, mes en curso, evolución de 3/6/12 meses) / Semanal / Diaria y flechas por mes o semana (martes–lunes). Al abrirla pide la sincronización con Meta (`meta/refresh`), recarga el reporte si hubo datos nuevos y muestra la hora de la última sincronización. Las familias sin inversión ni actividad (mensajes, presupuestos, bocetos, aprobados) en el periodo elegido se ocultan en el detalle y en la evolución; reaparecen al ir a un periodo en el que sí la tuvieron. Orden de las filas, en ambas tablas: primero las que cumplen el objetivo de €/mensaje (verde), después las que lo superan (rojo) y al final las que no se pueden comparar; dentro de cada grupo, de mejor a peor respecto al objetivo. Resumen del periodo (inversión total, mensajes, €/mensaje frente al objetivo, presupuestos, bocetos, aprobados); detalle por familia o país con mensajes, fallidos, inversión, €/mensaje (rojo/verde), objetivo, desvío y sobrecoste (rojo por encima del objetivo, verde por debajo), presupuestos, % msg→presupuesto, bocetos, % msg→boceto, €/boceto, aprobados, % boceto→aprobado y €/aprobado; evolución por semana o día de la métrica elegida; diálogo "Objetivos" (objetivo €/mensaje por familia a partir de una fecha, precargado; solo se guarda lo que cambia; la inversión ya no se edita, viene de Meta); tiempos de conversión.
- **Botón "Sincronizar con Meta"** en Campañas / ROI (ADMIN, MARKETING; 16/dic/2026): `POST /acquisition/meta/refresh?force=true`, trae ya la inversión y el estado de las campañas (como mucho una vez por minuto) y recarga el reporte.
- **Configuración > Campañas y familias > Campañas de Meta** (solo SUPPORT, 15/dic/2026): lista de campañas de Meta asociadas con su estado en Meta, cambio de familia y quitar (solo sin gasto sincronizado); botón "Asociar campaña de Meta" que lista las campañas de la cuenta (`GET /acquisition/meta/account-campaigns`, buscador y "Solo activas") para elegir una y su familia.
- **Configuración > Campañas y familias** (solo SUPPORT): etiqueta de presupuesto enviado; familias (crear, editar, activar) y equivalencias plantilla → familia (añadir con recuperación del histórico, asignar pendientes, mover, borrar si no tiene datos). Meta Ads (ADR-009): estado de la cuenta/token configurados y botón "Sincronizar ahora".

## ADR-009: integración con Meta Ads — Fase 1 (sincronizar gasto real)


**Sincronización (corregida 15/dic/2026):** cada corrida pide a Insights el gasto diario por campaña desde el primer día del mes anterior hasta hoy, en páginas de 500 filas y siguiendo `paging.next` hasta el final. Antes solo se guardaba la primera página (25 filas) y faltaba casi la mitad del gasto.

Objetivo: sincronizar la inversión real de Meta Ads y, en fases posteriores, gestionar las campañas (pausar/reanudar, presupuesto) desde Fenix. Esta sección cubre solo la **Fase 1** (lectura del gasto real); la gestión y la optimización automática están planificadas en `claude/adr-009-integracion-meta-ads.md` (Project Fenix) pero no implementadas todavía.

### Modelo de datos

- `MetaAdsSettings` (fila única `id="default"`): `adAccountId`, `accessTokenEncrypted`/`accessTokenHint` (el token de System User de Meta se cifra con `CredentialCryptoService`, la misma pieza que ya cifra las credenciales de YCloud — nunca se guarda ni se devuelve en claro), `syncEnabled` (empieza en `false`), `lastSyncedAt`, `lastSyncError`.
- `MetaCampaignMapping`: catálogo campaña de Meta → familia (análogo a `AcquisitionTemplate`). Pedido del usuario, 06/dic/2026: **una campaña de Meta corresponde a una única familia**.
- `CampaignDailySpend`: gasto real diario por campaña (`spendCents`, `impressions`, `clicks`), con `@@unique([mappingId, date])`. Pensado para tener prioridad sobre el importe manual "vigente desde" de `FamilySpendRate` cuando exista un dato real para ese día — conectada en `AcquisitionReportService` el 15/dic/2026: desde el primer día con datos de Meta el reporte usa solo el gasto real (ver regla "Inversión").

### Sincronización (`MetaAdsSyncService`)

- Cron a las 6:00 y 11:00 (Europe/Madrid, pedido del usuario 08/dic/2026), mismo patrón que Repetición/Reglas de mensajes/Reenganche, más un disparo manual (`POST /acquisition/meta/sync`).
- Llama a `GET https://graph.facebook.com/{version}/act_{adAccountId}/insights?level=campaign&fields=campaign_id,campaign_name,spend,impressions,clicks&time_increment=1&time_range={since,until}`, pidiendo siempre los últimos 3 días (Meta puede seguir ajustando el spend atribuido después del día). El Ad Account ID se guarda sin el prefijo `act_` (así se pide copiarlo), pero la URL de Insights sí lo necesita — bug encontrado y corregido el 08/dic/2026 al probar el botón "Sincronizar ahora" por primera vez (antes de eso nunca se había confirmado un sync real con datos, solo el endpoint de `settings`).
- No hace nada si `syncEnabled` está en `false` o faltan credenciales — así el cron puede desplegarse ya, antes de que el usuario tenga el token de Meta configurado.
- Las filas de campañas que no están en el catálogo se cuentan como `unmapped` y se descartan (no se auto-registran, a diferencia de las plantillas de WhatsApp).

### Endpoints nuevos

| Método | Ruta | Rol | Qué hace |
|---|---|---|---|
| GET | `/acquisition/meta/campaigns` | ADMIN, SUPPORT | Catálogo campaña de Meta → familia. |
| POST | `/acquisition/meta/campaigns` | SUPPORT | Alta: `{ metaCampaignId, metaCampaignName?, familyId }`. |
| PATCH | `/acquisition/meta/campaigns/:id` | SUPPORT | `{ metaCampaignName?, familyId?, active? }`. |
| DELETE | `/acquisition/meta/campaigns/:id` | SUPPORT | Solo si no tiene gasto sincronizado. |
| GET | `/acquisition/meta/settings` | SUPPORT | Ajustes (sin el token en claro, solo `accessTokenHint`/`hasAccessToken`). |
| PATCH | `/acquisition/meta/settings` | SUPPORT | `{ adAccountId?, accessToken?, syncEnabled? }`. El token se cifra al guardar. |
| POST | `/acquisition/meta/sync` | SUPPORT | Dispara la sincronización a mano, además del cron diario. |

### Requisito externo (lo gestiona el usuario, no Fenix)

Aunque la cuenta de anuncios sea propia, Meta exige una app propia en Meta for Developers (mismo Business Manager), pasar App Review para `ads_read` (y `ads_management` en la Fase 2) y un token de System User. El usuario confirmó el 06/dic/2026 que todavía no lo tiene — por eso `syncEnabled` empieza desactivado y el cron no hace nada hasta que se configure desde `PATCH /acquisition/meta/settings`.

### Pendiente (no implementado en esta fase)

- UI en Fenix-SPA para el catálogo de campaña→familia (tabla de `MetaCampaignMapping`, alta/edición/borrado) y para `onlyActiveInMeta` (ocultar inactivas, ordenar por precio del mensaje). Lo único agregado hasta ahora (08/dic/2026) es el botón "Sincronizar ahora" en Configuración > Campañas y familias (`MetaSyncSetting` en `acquisition-catalog-panel.tsx`), que muestra el estado de la cuenta/token configurados y dispara `POST /acquisition/meta/sync` sin esperar al cron. Dashboard > Campañas/ROI: mostrar el gasto real cuando exista.
- ~~Conectar `CampaignDailySpend` como fuente prioritaria en los reportes~~ (hecho 15/dic/2026; el formulario manual de inversión se retiró de la SPA).
- Fase 2 (gestión: pausar/reanudar, presupuesto) y Fase 3 (optimización automática) — ver `claude/adr-009-integracion-meta-ads.md`.


### Cargar el token de Meta Ads sin exponerlo

Para que el token del System User de Meta nunca pase por un chat de IA ni
quede en el historial de la shell, se agrego `scripts/set-meta-ads-token.sh`.
Es un script interactivo que el usuario ejecuta el mismo en su propia
terminal:

1. Pide la URL de la API de Fenix y credenciales de un usuario SUPPORT/ADMIN,
   hace login contra `POST /auth/login` y obtiene un `accessToken`.
2. Pide el Ad Account ID de Meta y el token de System User (con `read -s`,
   nunca se imprime en pantalla).
3. Llama a `PATCH /acquisition/meta/settings` con ese token para guardarlo
   (el backend lo cifra con `CredentialCryptoService` antes de persistirlo).

Requiere `curl` y `python3` en el sistema donde se ejecuta. No requiere `jq`.


### Configurar el token via .env en vez del endpoint cifrado

A pedido del usuario, para no tener que pasar por el script interactivo ni
por un endpoint, `MetaAdsSettingsService` ahora soporta credenciales por
variable de entorno como atajo:

- `META_ADS_AD_ACCOUNT_ID`: Ad Account ID de Meta (sin el prefijo `act_`).
- `META_ADS_ACCESS_TOKEN`: token del System User.
- `META_ADS_SYNC_ENABLED=false` (opcional): desactiva la sincronizacion sin
  borrar el token del .env.

Prioridad: si hay algo guardado en la tabla `MetaAdsSettings` (vendria de la
futura UI o del script `set-meta-ads-token.sh`), la BD manda sobre el .env.
Si no hay nada en BD, se usa el .env. `GET /acquisition/meta/settings` indica
el origen activo en el campo `source` (`db` | `env` | `none`).

El script `set-meta-ads-token.sh` y el endpoint `PATCH /acquisition/meta/settings`
siguen disponibles (utiles si en el futuro se agrega una UI o se quiere rotar
el token sin reiniciar el servidor), pero ya no son el unico camino.


### Mapeo completo del catálogo y listado activas/precio del mensaje

Pedido del usuario: "mapea todas las campañas que correspondan a mis landing
en el sistema, incluso aunque no estén activas" y "cuando la campaña no esté
activa no la muestre en el listado y que los organice de mejor a peor
respecto al precio del mensaje".

**Catálogo cargado (20 mapeos, vía `POST /acquisition/meta/campaigns` con una
sesión SUPPORT, no por DB directa):**

| País | Familias mapeadas |
|---|---|
| ES | CE con Asa, Caja Envío, Pizza, Combo, Bolsas de Papel, Hamburguesas, Antigrasa, Vasos, Tartas, **Caja Envío Negra (familia nueva)** |
| FR | Pizza Francia, Antigrasa Francia, Vasos Francia, Caja Envío Francia, **Caja Envío Negra Francia (familia nueva)** |
| IT | Antigrasa Italia, Caja Envío Italia, Vasos Italia, Combo Italia |
| CH | Caja Envío Suiza, Vasos Suiza |

Convención de nombres en Meta Ads Manager descubierta en este trabajo:
prefijo `FR_`/`IT_`/`SZ_` (Suiza, no `CH_`) delante de `Campaña Conversión -
<variante>`; sin prefijo = España. Se encontraron además campañas sin
familia correspondiente — **no se cargaron**, por pedido del usuario:
`FR_Bolsas Papel`, `FR_Combo`, `FR_Palas`, `FR_Panini` (desactivadas, sin
familia FR equivalente) y `WHATSAPP PIZZA R` / `Mensajes Pizza Video Nuevo` /
`NUEVO VIDEO PIZZA MENSAJES` (campañas de mensajería, no de landing).

Casos especiales decididos con el usuario:
- `FR_Campaña Conversión - CE Negras` y `Campaña Conversión - CE Negra` (sin
  prefijo) son una variante de color de la caja de envío, sin lanzar
  (0 € de gasto histórico). Se creó una familia nueva para cada país
  (`LANDING CAJA ENVIO NEGRA FRANCIA`, `LANDING CAJA ENVIO NEGRA`) en vez de
  reusar la familia de Caja Envío existente.
- `LANDING PIZZA ITALIA` queda **sin campaña mapeada**: no existe ninguna
  campaña `IT_Pizza` ni variante en Meta Ads Manager a la fecha.
- `DE_Campaña Conversión - CE` (Alemania) queda **fuera del catálogo**: es la
  única campaña con prefijo `DE_`, desactivada y sin gasto histórico, y no
  existe ninguna familia para Alemania en Fenix todavía.

**`metaEffectiveStatus` (migración `20261208100000_meta_campaign_effective_status`):**
nuevas columnas `metaEffectiveStatus` y `metaStatusSyncedAt` en
`MetaCampaignMapping`. `MetaAdsSyncService` las sincroniza en cada corrida
(además del gasto), con `GET https://graph.facebook.com/{version}/?ids=id1,id2,...&fields=id,effective_status`
en lotes de 50 ids — no requiere el ad account, Meta resuelve cada
campaign id directamente. Si esta llamada falla, no tira abajo el resto del
sync (el gasto ya se guardó); queda anotado como `statusFailed` en el
resumen del cron.

**`GET /acquisition/meta/campaigns?onlyActiveInMeta=true`:** con ese query
param, `MetaAdsCatalogService.listMappings` (a) descarta las campañas cuyo
`metaEffectiveStatus` ya se sincronizó y no es `ACTIVE` (las que nunca se
sincronizaron se mantienen visibles, para no esconder campañas nuevas por
error) y (b) ordena las restantes de mejor a peor por "precio del mensaje":
gasto de esa campaña en los últimos 30 días (`CampaignDailySpend`) dividido
entre los leads de **su familia** en la misma ventana (`LeadAcquisitionTouch`
vía `AcquisitionTemplate` — Fenix no atribuye leads a campaña individual,
solo a familia, misma aproximación que ya usa `AcquisitionReportService`).
Sin el query param, el comportamiento no cambia (orden `active desc, nombre
asc`, sin filtrar). Todavía no hay UI en Fenix-SPA que use este parámetro.

### Pendiente: notificaciones automáticas de Meta (webhooks)

El usuario preguntó si Meta ofrece alguna forma de enterarse automáticamente
de cambios (campañas nuevas, cambios de estado) en vez de depender solo del
polling diario. Investigación: Meta agregó en 2026 un endpoint unificado de
webhooks de anuncios con más de 88 tipos de notificación, incluyendo
`event_type: OBJECT_CREATED` filtrado a `entity_type: CAMPAIGN` (avisa
cuando se crea una campaña nueva) y campos de `ad_account` como
`effective_status`, `ad_recommendations`, `in_process_ad_objects`,
`with_issues_ad_objects`, `creative_fatigue`. **Importante:** estas
notificaciones NO incluyen valores de gasto/métricas — siguen siendo solo
avisos de que "algo cambió"; el polling diario a Insights API sigue siendo
necesario para traer los números reales. Meta no dio fecha de deprecación
del polling ("sigue funcionando por ahora").

**Decisión del usuario (07/dic/2026): queda anotado, no se implementa en
esta fase.** Si en el futuro se implementa, serviría sobre todo para avisar
de campañas nuevas sin depender de que alguien revise Meta Ads Manager a
mano — el gasto seguiría viniendo del cron existente.

## Ventas a clientes nuevos (23/dic/2026)

Columna "Ventas clientes nuevos" en Campañas / ROI, antes de Presupuestos y solo en la vista mensual. Muestra las ventas del mes elegido.

- **Origen:** `GET https://dante.octaviogarciaorts.es/v1/ventas-nuevas?desde&hasta` (Envases BC Cajas). Importe sin IVA ni envío del primer pedido de cada cliente, por mes, familia y país. Máximo 10 peticiones por minuto y solo desde la IP del servidor.
- **Clave:** `NEW_CUSTOMER_SALES_API_KEY` en el `.env` del servidor. Sin ella, el job no hace nada. Al cambiarla hay que recrear `fenix_api`.
- **Copia local:** `NewCustomerSalesSyncService` (cron `new-customer-sales-sync`, cada 3 horas en el minuto 40, y al arrancar si la copia tiene más de 3 horas). Hace una sola petición desde enero del año anterior (mínimo 2026-01) hasta el mes en curso y sustituye lo guardado. Si falla o la respuesta no es válida, se conserva la copia anterior. Abrir el panel no llama al servicio.
- **Importes:** se suman con 4 decimales y se redondean al final.
- **Países del servicio:** 1 España, 2 Francia, 3 Italia, 6 Suiza.

| Landing | Códigos |
|---|---|
| Caja Envío (ES, FR, IT, CH) | 3 cajas de envío, 19 caja base tapa, 29 caja envío económica |
| Caja Envío Negra (ES, FR) | 44 caja envío colores |
| Antigrasa (ES, FR, IT) | 20 papel antigrasa, 37 antigrasa cantidades reducidas |
| Vasos (ES, FR, IT, CH) | 30 vasos, 33 tapas vasos, 45 vaso cantidad reducida |
| Pizza (ES, FR, IT) | 6 cajas de pizza |
| Bolsas de Papel (ES) | 10 bolsa papel AP, 36 bolsas americanas, 43 bolsas papel cantidades altas |
| Combo (ES, IT) | 21 |
| Tartas (ES) | 4 |
| Hamburguesas (ES) | 14 |

CE con Asa no tiene código ("—"): sus ventas están dentro de Caja Envío. Lo que no corresponde a una landing en ese país (clichés, suplementos, calzones…) no se muestra ni suma en el total. Tampoco las ventas de una landing en un mes sin inversión ni actividad, porque su fila está oculta (`newCustomerSalesCents: null`). Los códigos se cambian en Configuración > Campañas y familias > editar familia; una landing nueva empieza sin ellos.

## Reparto de leads y fallidos de envío (21/dic/2026)

Dos datos nuevos que envía n8n (contrato en [20](./20-flujos-n8n-captacion.md#5-avisos-a-fenix-contrato-v1)). Del lead no se guarda nada en claro.

| Dato | Origen | Regla |
|---|---|---|
| Reparto | "Reparto Leads", al terminar | Totales del día por comercial y segmento (LANDING, LANDING FRANCIA, LANDING ITALIA, LANDING SUIZA) y los sin asignar. Una fila por día (`LeadDistributionDay` + `LeadDistributionItem`): **si se vuelve a ejecutar ese día, sustituye** a lo anterior y suma `runs`. |
| Fallido | "Envio Plantillas 2026", rama de error | Envío que YCloud rechazó al momento (`OutboundSendFailure`). Cuenta en la familia de su **plantilla**, igual que los mensajes; sin plantilla o con plantilla fuera del catálogo va a "Sin familia asignada". Clave única por día, cuenta, huella del teléfono, plantilla y campaña: el mismo aviso repetido no cuenta dos veces. |
| Fallido anulado | `POST /events/outbound/accepted` | Si ese mismo día llega el envío correcto al mismo número desde la misma cuenta (reintento), el fallo se anula (`resolvedAt`) y deja de contar. También si el envío correcto llegó antes que el aviso. |

- **Huella del teléfono:** HMAC-SHA256 de los dígitos con `N8N_API_KEY` como clave. Solo se compara dentro del mismo día, así que rotar la clave no afecta.
- **Columna Fallidos** (detalle del ROI, junto a Mensajes): `failed` por familia y periodo; `—` antes del primer dato de n8n.
- **Tabla del reparto** (`GET /acquisition/distribution`, antes de "Tiempos de conversión"): comercial × segmento del periodo elegido, con totales, sin asignar y `missingDays` (días de envío con contactos de n8n pero sin reparto, contados desde el primer reparto recibido).
- **Control** (`GET /acquisition/distribution/control`, solo SUPPORT; también en el panel): por día, `repartidos − contactados − fallidos`. `OK` si da 0, `MISMATCH` si no, `MISSING_DISTRIBUTION` si hubo contactos y no llegó el reparto. Contactados = leads distintos con toque de captación ese día. Por país: segmento → país (LANDING = España, tartas incluidas) y familia de la plantilla → país.
- **Aviso:** cron `lead-distribution-control` a las 12:45 L–V (tras el último ramal de envío). Si el día no cuadra, correo a `ACQUISITION_ALERT_EMAILS` (separados por comas) con el SMTP de la recuperación de contraseña. Sin esa variable, solo queda en el log.
- Una diferencia positiva suele ser un envío que salió pero no llegó a Fenix ("Post Fenix" falló y se cortaron los envíos de esa comercial) o un teléfono repetido en el reparto.
