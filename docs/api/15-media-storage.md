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

### Adjuntos de bocetos

Los archivos subidos con `POST /media/upload-internal` (bocetos, doc 17) también crean un `MediaUpload`, pero quedan referenciados por un `DesignRequestAttachment`, que debe persistir indefinidamente. Como no hay FK entre ambos, la limpieza diaria compara por `mediaStorageKey` antes de borrar: si un adjunto de boceto usa ese archivo, el `MediaUpload` pasa a `ATTACHED` en vez de borrarse, y ya no se vuelve a evaluar.

## Límite de tamaño en subidas

Ambos endpoints usan Multer con `memoryStorage()`: el archivo completo pasa por la RAM del proceso antes de guardarse en disco.

| Endpoint | Límite | Motivo |
|---|---|---|
| `POST /media/upload` (media hacia WhatsApp) | 100 MB | Techo de seguridad de Fenix; YCloud/WhatsApp aplican límites menores por tipo de media. |
| `POST /media/upload-internal` (adjuntos de bocetos) | 300 MB | Cubre entregas de diseño reales (PSD/AI nativos, PDF de alta resolución, vídeo corto). |

Notas:

- Si se necesitara subir habitualmente por encima de 300 MB, conviene pasar `upload-internal` a `diskStorage()`/streaming en vez de subir el número, para no arriesgar memoria con varias subidas en paralelo.
- La SPA no valida tamaño antes de subir; el usuario ve el error genérico de Multer.

## Tipos de archivo permitidos en bocetos (`POST /media/upload-internal`)

`MediaUploadService.uploadInternal()` es el único punto de control (la SPA no filtra tipos). Acepta:

| Grupo | Tipos |
|---|---|
| Imagen | JPEG, PNG, WEBP, GIF, SVG |
| Diseño | PSD, AI, EPS (varios mimetypes de Adobe/PostScript) |
| Vídeo | MP4, WEBM, 3GPP, QuickTime |
| Audio | AAC, MP4, MPEG, AMR, OGG, WEBM, WAV |
| Documentos | TXT, PDF, Word, Excel, PowerPoint (antiguos y OOXML) |

Como navegadores y sistemas suelen enviar PSD/AI/EPS como `application/octet-stream` o sin mimetype, también se aceptan por **extensión** del nombre original: `.eps`, `.ai`, `.psd`, `.svg`. Los archivos se guardan con su extensión real; los tipos no reconocidos se tratan como `DOCUMENT`.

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

`/media-files/...` está en un dominio distinto al de la SPA (`api.fenixcrm.site` frente a `app.fenixcrm.site`), y el atributo `download` de un enlace no funciona entre orígenes distintos: el navegador nombraría el archivo con el `storageKey` interno. Por eso el nombre lo fija el servidor.

`GET /media-files/*key` acepta dos parámetros opcionales:

- `filename`: nombre real del archivo, que la SPA ya conoce (`Message.fileName`, `DesignRequestAttachment.fileName`, `MediaUpload.originalName`).
- `download=1`: fuerza `Content-Disposition: attachment` (descarga). Sin él, la URL sirve para vista previa (`<img>`, `<video>`, `<iframe>` de PDF).

Sin parámetros, el comportamiento no cambia. En la SPA, `buildAttachmentDownloadUrl(mediaUrl, fileName)` arma la URL de los botones "Descargar".

## Limitaciones actuales

- La ruta `/media-files/...` es publica, protegida por claves UUID no adivinables.
- No se implementaron URLs firmadas todavia.
- El storage implementado es local. El diseno permite migrar luego a S3/R2 agregando otro driver.
