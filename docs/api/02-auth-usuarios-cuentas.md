# Autenticación, usuarios y cuentas

## Objetivo funcional

Controlar el acceso a la API, asociar usuarios comerciales a cuentas y permitir administración de cuentas/canales WhatsApp.

## Roles

| Rol | Permisos principales | Módulos en la SPA |
|---|---|---|
| `ADMIN` | Crear usuarios, gestionar cuentas, consultar cuentas/leads globales. | Todo |
| `SUPPORT` | Todo lo de `ADMIN` (herencia) y, en exclusiva, configurar reglas de mensajes por etiqueta, Meta Ads y familias de captación. | Todo |
| `SALES` | Trabajar sobre su cuenta asignada (chats, leads, bocetos propios). | Comercial |
| `SALES_MANAGER` | Todo lo de `SALES` (herencia) más gestionar usuarios `SALES`, etiquetas, plantillas y reportes de bocetos. | Comercial + gestión |
| `DESIGNER` | Trabajar las solicitudes de boceto asignadas. | Solo bocetos |
| `DESIGNER_MANAGER` | Asignar solicitudes, reportes de bocetos y gestionar usuarios `DESIGNER`. | Solo bocetos |
| `MARKETING` | Leer el reporte de ROI de campañas (`GET /acquisition/report` y `/report/conversion-lag`). | Solo Dashboard > Campañas / ROI |
| `FACTORY` | Fichar entrada/salida. | Solo fichaje |
| `FACTORY_MANAGER` | Clichés y gestión completa de fichaje (empleados, tarifas, festivos, resúmenes). | Clichés y fichaje |
| `CLICHE_OPERATOR` | Módulo de clichés. | Solo clichés |
| `ADMINISTRATION` | Sin acceso a `/dashboard`; solo el módulo de facturación (fuera de esta API). | Solo facturación |

### Herencia de roles

`RolesGuard` aplica una herencia unidireccional (`ROLE_INHERITANCE`):

- `SALES_MANAGER` pasa cualquier ruta que exija `SALES`.
- `SUPPORT` pasa cualquier ruta que exija `ADMIN`. Lo contrario no ocurre: las rutas marcadas solo con `SUPPORT` (por ejemplo `/label-message-rules`) quedan fuera del alcance de `ADMIN`.

Las restricciones "solo bocetos", "solo fichaje", etc. se aplican en la SPA (rutas permitidas por rol en el layout del dashboard); el backend solo valida cada ruta.

## Flujo de login

Endpoint:

```http
POST /auth/login
```

Entrada:

- `email`
- `password`

Salida esperada:

- access token;
- refresh token;
- datos de usuario según implementación del servicio.

Reglas:

- La contraseña se valida contra `passwordHash`.
- El access token se usa en endpoints protegidos con `JwtAuthGuard`.
- El refresh token permite renovar sesión.

## Refresh token

Endpoint:

```http
POST /auth/refresh
```

Regla:

- El refresh token debe existir, no estar revocado y no estar expirado.

## Logout

Endpoint:

```http
POST /auth/logout
```

Regla:

- Revoca el refresh token recibido.

## Recuperación de contraseña

Endpoints públicos:

```http
POST /auth/forgot-password   { email }
POST /auth/reset-password    { token, password }
```

Reglas funcionales:

- `forgot-password` responde siempre el mismo mensaje genérico, exista o no el email, para no revelar qué cuentas existen. Solo se envía correo a usuarios activos.
- Cada solicitud invalida los tokens de recuperación anteriores sin usar del usuario y crea uno nuevo. El token se guarda hasheado (`PasswordResetToken`).
- El enlace es `<PASSWORD_RESET_BASE_URL>/reset-password?token=...` (si no está definida, usa `SPA_PUBLIC_URL`, luego `CORS_ORIGIN`, luego `https://app.fenixcrm.site`).
- Caducidad: `PASSWORD_RESET_TOKEN_TTL_MINUTES` (30 por defecto).
- Si falla el envío del correo, se registra en logs y la respuesta al cliente no cambia.
- `reset-password` exige contraseña de al menos 8 caracteres. Rechaza tokens inexistentes, usados, caducados o de usuarios inactivos (`El enlace no es valido o ya expiro`).
- Al cambiar la contraseña se marca el token como usado, se invalidan los demás pendientes y **se revocan todas las sesiones** del usuario.
- Correo por SMTP: `SMTP_HOST`, `SMTP_PORT` (587 por defecto; 465 implica TLS), `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE`, `SMTP_FROM`, `APP_NAME`.

## Revocación diaria de sesiones (refresh tokens)

Las comerciales suelen dejar la pestaña del navegador abierta indefinidamente. Para forzar una recarga completa de la aplicación cada mañana (último build desplegado, estado en memoria limpio, re-login), un cron revoca todos los refresh tokens activos del sistema a una hora fija.

Endpoint manual (además del cron):

```http
POST /auth/sessions/revoke-all
```

Rol:

- `ADMIN`

Reglas funcionales:

- Revoca **todos** los refresh tokens activos del sistema (todos los usuarios, todas las cuentas), en una sola operación (`RefreshTokensService.revokeAllActive()`).
- Cron automático: `SessionRefreshScheduler`, todos los días a las 6:00 (zona horaria `Europe/Madrid` por defecto, configurable con `DAILY_SESSION_REFRESH_TIMEZONE`). Se puede desactivar sin tocar código con la variable de entorno `DAILY_SESSION_REFRESH_ENABLED=false`.
- Efecto en el cliente: no se notifica activamente a la SPA. El access token en curso sigue siendo válido hasta que caduca (`JWT_ACCESS_TTL_SECONDS`, 15 minutos por defecto); en cuanto caduca, el intento de refresh falla (el refresh token ya está revocado) y `Fenix-SPA` hace una recarga completa de la página (`window.location.href = '/'`), que lleva a la pantalla de login.
- No distingue por rol: afecta también a cuentas `ADMIN`.

## Creación de usuarios (endpoints directos)

Solo `ADMIN`.

| Endpoint | Crea |
|---|---|
| `POST /auth/admins` | Usuario `ADMIN`. |
| `POST /auth/sales` | Usuario `SALES`. |
| `POST /auth/sales-managers` | Usuario `SALES_MANAGER`. |
| `POST /auth/factory` | Usuario `FACTORY`. |
| `POST /auth/factory-managers` | Usuario `FACTORY_MANAGER`. |
| `POST /auth/cliche-operators` | Usuario `CLICHE_OPERATOR`. |
| `POST /auth/administration` | Usuario `ADMINISTRATION`. |

## Gestión de usuarios (Configuración → Usuarios)

Endpoints `/users` (ver doc 09). Roles con acceso: `ADMIN`, `SALES_MANAGER`, `DESIGNER_MANAGER` (y `SUPPORT` por herencia).

Alcance por rol:

| Quién gestiona | Qué usuarios ve y gestiona |
|---|---|
| `ADMIN` / `SUPPORT` | Cualquier rol, incluido otro `ADMIN`. |
| `SALES_MANAGER` | Solo `SALES` (crear, editar, activar/desactivar). |
| `DESIGNER_MANAGER` | Solo `DESIGNER`. |

Al cambiar el rol de un usuario se valida tanto el rol actual como el de destino.

Reglas:

- Crear un `SALES` exige `accountName`, `wabaId`, `phoneE164` y `apiKey` de YCloud. En una sola transacción se crean la `Account`, el `User` y la credencial (`AccountProviderCredential`, API key cifrada con pista visible). Si ya existe una cuenta con ese `wabaId + phoneE164`, se rechaza.
- El nombre visible de un `SALES` es siempre `Account.name`; al editar su nombre se actualiza la cuenta, no el usuario. El resto de roles usan `User.name`.
- Un usuario no puede desactivarse a sí mismo.
- El email es único.
- `GET /users/sales` devuelve comerciales (`SALES` y `SALES_MANAGER`) para selectores y filtros.

## Cuentas

### Crear cuenta

Endpoint:

```http
POST /accounts/create
```

Rol:

- `ADMIN`

Reglas funcionales:

- La cuenta representa un número WhatsApp/YCloud.
- La identidad externa de cuenta es `wabaId + phoneE164`.
- Puede vincularse a un usuario `SALES`.

### Consultar cuentas

Endpoints:

| Endpoint | Rol | Uso |
|---|---|---|
| `GET /accounts` | `ADMIN` | Lista cuentas. |
| `GET /accounts/:id` | `ADMIN` | Detalle de cuenta. |
| `GET /accounts/:id/leads` | `ADMIN` | Leads de una cuenta. |
| `GET /accounts/me/profile` | `SALES` | Perfil/cuenta del comercial autenticado. |
| `GET /accounts/me/leads` | `SALES` | Leads de su cuenta. |

### Actualizar cuenta y usuario

Endpoint:

```http
PATCH /accounts/:id
```

Rol:

- `ADMIN`

Uso:

- Actualizar datos de cuenta y/o usuario asociado.

### Desactivar usuario de cuenta

Endpoint:

```http
PATCH /accounts/:id/deactivate
```

Rol:

- `ADMIN`

Uso:

- Desactiva el usuario asociado a la cuenta.

## Reglas de acceso multi-cuenta

Patrón repetido en módulos de leads, conversaciones, mensajes y outbound:

- Si el usuario es `ADMIN`, debe enviar `accountId` explícito.
- Si el usuario es `SALES`, se usa `req.user.accountId`.
- Si un `SALES` intenta enviar otro `accountId`, se rechaza con `Forbidden`.
- `SALES_MANAGER` puede enviar el `accountId` de cualquier comercial; si no lo envía, se usa su propia cuenta (ver doc 04).

