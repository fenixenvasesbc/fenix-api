# Almacenamiento local de media de WhatsApp

## Objetivo

Evitar que Fenix dependa de URLs temporales o internas de YCloud/WhatsApp para imagenes, audios, videos y documentos recibidos o sincronizados por webhooks.

Cuando un webhook trae un mensaje con `mediaUrl`, la API intenta descargar el archivo y guardarlo en un storage local compartido entre `worker` y `api`.

## Flujo funcional

### Media entrante o sincronizada por webhooks

1. YCloud envia un webhook con media:
   - `whatsapp.inbound_message.received`;
   - `whatsapp.smb.message.echoes`;
   - `whatsapp.smb.history`;
   - reconstruccion manual desde `whatsapp.message.updated`.
2. El worker crea o actualiza el `Message`.
3. Si el mensaje trae `mediaUrl`, `MessageMediaService` intenta descargar el archivo.
4. El archivo se guarda en disco local con una clave no adivinable.
5. La API reemplaza `Message.mediaUrl` por la URL propia `/media-files/...`.
6. La SPA sigue renderizando `message.mediaUrl` sin cambios.

Si la descarga falla, el mensaje no falla ni se pierde. Se conserva el `mediaUrl` original y se deja warning en logs.

### Media saliente desde la SPA

1. La SPA sube primero el archivo a `POST /media/upload`.
2. La API guarda una copia local temporal y crea un registro `MediaUpload`.
3. La API sube el archivo a YCloud y devuelve:
   - `mediaUploadId`;
   - `mediaId` de YCloud;
   - `mediaUrl` propio de Fenix;
   - metadatos de storage local.
4. La SPA llama a `POST /outbound/media` enviando `mediaUploadId`.
5. Si YCloud acepta el envio, el `Message` queda creado/aceptado y el `MediaUpload` pasa a `ATTACHED`.
6. Si falla el envio, el `Message` queda `FAILED` y el `MediaUpload` queda `FAILED` con `lastError`, conservando la referencia local/YCloud para diagnostico y reintentos internos.

Este flujo evita que un archivo subido quede sin trazabilidad cuando falla el paso de envio.

## Campos en `Message`

- `mediaUrl`: URL que usa la SPA. Si el archivo fue archivado, apunta a Fenix.
- `mediaOriginalUrl`: URL original recibida desde YCloud.
- `mediaStorageDriver`: `local` cuando el archivo esta en storage local.
- `mediaStorageKey`: ruta interna relativa dentro del storage.
- `mediaSizeBytes`: tamano guardado.
- `mediaStoredAt`: fecha en que se guardo.
- `mediaExpiresAt`: fecha en que puede eliminarse por retencion.
- `mediaExpiredAt`: fecha en que fue eliminado fisicamente.

## Tabla `MediaUpload`

Controla archivos subidos por la SPA antes de que se adjunten a un `Message`.

- `status=UPLOADED`: archivo guardado localmente y, si YCloud respondio bien, con `providerMediaId`.
- `status=ATTACHED`: el upload ya fue usado por un mensaje saliente.
- `status=FAILED`: el envio asociado fallo; se conserva para diagnostico o reintento.
- `status=EXPIRED`: el cleanup elimino el archivo temporal vencido.

### Fix 28/oct/2026: adjuntos de bocetos nunca pasaban a `ATTACHED`

Los archivos subidos via `POST /media/upload-internal` para el modulo de
bocetos (ver `17-bocetos-design-board.md`) tambien crean un `MediaUpload`,
pero ese flujo nunca actualiza su `status` -- a diferencia del envio
saliente de WhatsApp, que si lo pasa a `ATTACHED` en el paso 5 de "Media
saliente desde la SPA" arriba. El resultado: `cleanupExpiredLocalMedia()`
los trataba igual que un upload abandonado y los borraba a los
`MEDIA_RETENTION_DAYS` (180 dias por defecto), aunque el
`DesignRequestAttachment` que los referencia esta pensado para persistir
para siempre (ver ADR-004 Submodulo 8).

Como no hay FK entre `MediaUpload` y `DesignRequestAttachment` (este
ultimo solo copia `mediaUrl`/`mediaStorageKey`), el cron ahora compara por
`mediaStorageKey` antes de borrar cada `MediaUpload` candidato: si existe
un `DesignRequestAttachment` con esa misma clave, el cron "adopta" el
`MediaUpload` (lo pasa a `ATTACHED` en vez de borrarlo) y no vuelve a
tocarlo -- la comprobacion solo hace falta una vez por archivo, porque el
filtro de `status` de la consulta ya descarta `ATTACHED` en adelante. Ver
`MessageMediaService.cleanupExpiredLocalMedia()`.

## Limite de tamano en subidas (`POST /media/upload` y `/upload-internal`)

Ambos endpoints usan Multer con `storage: memoryStorage()` (el archivo
completo se buffer-iza en RAM del proceso Node antes de escribirse a
disco en `MessageMediaService.storeUploadedMedia()`), cada uno con su
propio limite fijado en `media-upload.controller.ts`:

- `POST /media/upload` (media saliente hacia WhatsApp via YCloud):
  `YCLOUD_MEDIA_MAX_FILE_BYTES = 100MB`. Es un techo de seguridad del
  lado Fenix, no viene de YCloud/WhatsApp -- la API de WhatsApp igual
  rechaza archivos por encima de sus propios limites por tipo de media
  (bastante menores a 100MB en la mayoria de los casos), asi que subir
  este numero no tendria efecto util y no se toco.
- `POST /media/upload-internal` (adjuntos del tablero de bocetos, no
  depende de YCloud): `DESIGN_BOARD_MEDIA_MAX_FILE_BYTES = 300MB`.

### Fix 02/dic/2026 (pedido explicito del usuario): limite de bocetos subido de 100MB a 300MB

El limite de 100MB para ambos endpoints se origino en el commit que
implemento la subida de media (`53bed43`), sin documentacion ni
justificacion -- antes era 16MB. No habia ninguna razon de negocio
registrada para el numero, solo para el modulo de bocetos.

Antes de subirlo se verifico que no introdujera un riesgo nuevo:

1. **Retencion/borrado automatico**: el cron diario de limpieza
   (`cleanupExpiredLocalMedia()`, ver seccion "Fix 28/oct/2026" arriba)
   ya protege los `MediaUpload` de bocetos que esten referenciados por
   un `DesignRequestAttachment` -- los "adopta" (`status=ATTACHED`) en
   vez de borrarlos al vencer `MEDIA_RETENTION_DAYS`. Archivos de disenio
   mas grandes no corren mas riesgo de borrado que uno pequeno.
2. **RAM por `memoryStorage()`**: 300MB por archivo en RAM durante la
   subida es un salto moderado frente a 100MB; sigue siendo seguro para
   el volumen de subidas concurrentes esperado en bocetos (subidas
   manuales de disenadores/comerciales, no un flujo masivo). Si en el
   futuro se necesita subir recurrentemente por encima de esto, conviene
   migrar `upload-internal` a `diskStorage()`/streaming en vez de seguir
   subiendo el numero, para no arriesgar memoria del proceso con varias
   subidas grandes en paralelo.
3. **Sin limite adicional aguas abajo**: no hay `bodyParser`/`json()`
   limit en `src/main.ts` que recorte antes (Multer maneja el stream
   multipart directamente), y no existe todavia validacion de tamano en
   la SPA (el usuario podria ver el error generico de Multer en vez de
   un mensaje claro -- pendiente, no implementado en este fix).

300MB cubre con margen los formatos reales de entrega de disenio (PSD/AI
nativos, PDFs de alta resolucion, mockups en video corto) sin acercarse a
un uso de RAM peligroso por subida. `/media/upload` (YCloud) no se
modifico.

## Tipos de archivo permitidos en bocetos (`POST /media/upload-internal`)

`MediaUploadService.uploadInternal()` valida el tipo contra un allowlist
propio (`allowedInternalMimeTypes`) -- no hay `fileFilter` de Multer ni
validacion de tipo en la SPA (`design-request-attachment-picker.tsx` no
tiene atributo `accept` ni valida nada antes de subir), asi que esta
funcion es el unico punto de control.

### Fix 09/dic/2026 (pedido explicito del usuario): aceptar .EPS, .AI, .PSD y .SVG

El modulo de bocetos recibe entregas de disenio que llegan nativas en
estos formatos (mockups en Photoshop/Illustrator, logos vectoriales) y
el allowlist no los contemplaba -- se agregaron:

- `image/svg+xml` (SVG)
- `image/vnd.adobe.photoshop`, `application/x-photoshop`,
  `application/photoshop`, `image/x-psd` (PSD)
- `application/postscript`, `application/illustrator`,
  `application/vnd.adobe.illustrator` (AI)
- `image/eps`, `image/x-eps`, `application/eps` (EPS; el `.ai` clasico
  tambien es PostScript y puede llegar con `application/postscript`)

El navegador/SO no reporta el mimetype de PSD/AI/EPS de forma
consistente -- es comun que lleguen como `application/octet-stream` o
con `mimetype` vacio, a diferencia de SVG que si es confiable
(`image/svg+xml`). Por eso se agrego ademas un fallback por
**extension** (`DESIGN_FILE_EXTENSIONS = ['.eps', '.ai', '.psd',
'.svg']`): si el mimetype no esta en el allowlist pero el nombre
original del archivo (`file.originalname`) termina en una de estas
extensiones, igual se acepta. Es la unica senial confiable que queda
para esos formatos.

No hizo falta tocar nada mas:

- `MessageMediaService.resolveExtension()` ya deriva la extension de
  `fileName`/`originalname` primero (regex), antes de caer a mapeo por
  mimetype -- estos archivos ya se guardaban con la extension correcta
  si lograban pasar el allowlist.
- `mapMimeToMessageType()` ya default-ea cualquier mimetype no
  reconocido a `MessageType.DOCUMENT` sin romper; SVG (`image/svg+xml`)
  cae en la rama `image/*` y se beneficia del preview de miniatura ya
  existente en el selector de adjuntos de la SPA.
- El limite de tamano (300MB, ver seccion anterior) ya cubre con
  margen estos formatos.

## Variables de entorno

```env
MEDIA_STORAGE_DRIVER=local
MEDIA_STORAGE_HOST_DIR=/data/fenix-media
MEDIA_STORAGE_LOCAL_DIR=/app/storage/media
MEDIA_PUBLIC_BASE_URL=https://api.fenixcrm.site/media-files
MEDIA_RETENTION_DAYS=180
MEDIA_MAX_FILE_MB=25
MEDIA_DOWNLOAD_TIMEOUT_MS=30000
MEDIA_CLEANUP_ENABLED=true
MEDIA_CLEANUP_TIMEZONE=Europe/Madrid
```

Notas:

- `MEDIA_STORAGE_HOST_DIR` se usa en `docker-compose.yml` para montar el mismo volumen en `api` y `worker`.
- `MEDIA_STORAGE_LOCAL_DIR` es la ruta dentro del contenedor.
- `MEDIA_PUBLIC_BASE_URL` debe apuntar al API, no a la SPA.

## Docker

`api` y `worker` deben compartir el mismo volumen:

```yaml
volumes:
  - ${MEDIA_STORAGE_HOST_DIR:-./storage/media}:/app/storage/media
```

En produccion se recomienda crear:

```bash
mkdir -p /data/fenix-media
```

y definir:

```env
MEDIA_STORAGE_HOST_DIR=/data/fenix-media
```

## Retencion

El job diario de limpieza corre a las 03:00 en `Europe/Madrid` por defecto.

Cuando encuentra media vencida:

- elimina el archivo fisico;
- mantiene el mensaje;
- conserva `fileName`, `mimeType`, `type`, `caption`;
- limpia `mediaUrl`, `mediaStorageKey`, `mediaStorageDriver`;
- marca `mediaExpiredAt`.

La SPA podra seguir mostrando el mensaje, pero sin preview/descarga del archivo expirado.

Tambien elimina uploads temporales vencidos en `MediaUpload` con estado `UPLOADED` o `FAILED` que no quedaron adjuntos correctamente.

## Nombre de archivo al descargar (`Content-Disposition`)

Pedido explicito del usuario, 27/oct/2026: los archivos se descargaban con un nombre distinto al real (el nombre que el usuario subio/vio en la UI). Causa: `/media-files/...` (`MEDIA_PUBLIC_BASE_URL`) es un dominio **distinto** al de la SPA (`app.fenixcrm.site` vs `api.fenixcrm.site`), y el atributo HTML `download="..."` de un `<a>` **solo funciona para recursos del mismo origen** — para un recurso cross-origin el navegador lo ignora y nombra el archivo segun la URL (el `storageKey`, un path interno tipo timestamp/random, no el nombre real).

La unica forma confiable de fijar el nombre de un recurso cross-origin es que el servidor lo diga via el header `Content-Disposition`. `MessageMediaController.getMedia()` (`GET /media-files/*key`) ahora acepta dos query params opcionales:

- `filename`: el nombre real del archivo (quien llama ya lo conoce — `Message.fileName`/`DesignRequestAttachment.fileName`/`MediaUpload.originalName` — así que viaja como parámetro en vez de que el controller busque en esas 3 tablas por `storageKey`).
- `download=1`: fuerza `Content-Disposition: attachment` (dispara "Guardar como" con el nombre correcto). Sin este parámetro, la URL sigue funcionando igual que antes para preview inline (`<img>`/`<video>`/`<iframe>` en `AttachmentPreviewDialog` de Fenix-SPA) — forzar `attachment` ahí haría que, por ejemplo, el iframe de un PDF dispare una descarga en vez de mostrarlo.

Sin ninguno de los dos parámetros, el comportamiento es exactamente el de antes (sin `Content-Disposition`) — no rompe ningún otro consumidor existente de esta misma URL (chat, etc.) que todavía no pase estos parámetros.

En Fenix-SPA, `buildAttachmentDownloadUrl(mediaUrl, fileName)` (`components/design-board/design-board-utils.ts`) arma la URL con ambos parámetros; lo usan los botones "Descargar" de `attachment-preview-dialog.tsx` y `design-request-detail-dialog.tsx` (módulo de bocetos).

## Limitaciones actuales

- La ruta `/media-files/...` es publica, protegida por claves UUID no adivinables.
- No se implementaron URLs firmadas todavia.
- El storage implementado es local. El diseno permite migrar luego a S3/R2 agregando otro driver.
