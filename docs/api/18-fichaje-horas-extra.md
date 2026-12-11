# Fichaje y horas extra

Módulo `src/modules/time-tracking/`. Los empleados de fábrica fichan entrada y salida; el sistema calcula las horas extra pagables según el tipo de día (entre semana, sábado, domingo, festivo) y ofrece un resumen agregado por periodo. Pantalla de la SPA: **Fichaje** (`app/dashboard/fichaje`).

## Roles

| Grupo | Roles | Puede |
|---|---|---|
| Módulo | `ADMIN`, `FACTORY`, `FACTORY_MANAGER` | Fichar, listar empleados y ver los fichajes de un empleado. |
| Gestión | `ADMIN`, `FACTORY_MANAGER` | Empleados, corrección de fichajes y su auditoría, tarifas, festivos y resumen. |
| Purga | `ADMIN` | Borrado total del módulo. |

## Modelo

- `Employee`: `contractType` (`FIJO` | `POR_HORAS`), `isActive`, `hourlyRate` opcional (precio por hora propio).
- `TimeEntry`: un fichaje (`clockInAt`/`clockOutAt`, `clockInByUserId`). Al cerrarse (fichar salida o editar) se calculan y guardan `totalMinutes`, `wasCapped`, `payableHours`, `rateType`, `rateApplied` y `amount`.
- `TimeEntryRateType`: `OVERTIME_WEEKDAY`, `OVERTIME_SATURDAY`, `OVERTIME_SUNDAY`, `OVERTIME_HOLIDAY`, `HOURLY`.
- `TimeEntryAudit`: rastro de cada corrección manual (quién, email, entrada/salida anteriores y nuevas). La relación con `TimeEntry` es `ON DELETE SET NULL`: al borrar un fichaje, su auditoría se conserva.
- `TimeTrackingRate`: tarifas vigentes (una fila): `overtimeWeekdayRate`, `overtimeSaturdayRate`, `overtimeSundayRate`, `overtimeHolidayRate`, `hourlyRate`, `maxShiftEnabled`/`maxShiftMinutes`.
- `PublicHoliday`: festivos cargados a mano (`date` única, `name`, `scope` `NATIONAL`/`REGIONAL`/`LOCAL`, `region` opcional).

## Fichar (`POST /time-tracking/clock`)

Un único endpoint alterna entrada y salida para un empleado:

- Si no tiene fichaje abierto, crea uno con la hora actual → `action: CLOCK_IN`.
- Si tiene uno abierto, lo cierra con la hora actual y calcula los importes → `action: CLOCK_OUT`.
- Rechaza empleados inactivos.

## Cálculo por fichaje (`computeFinancials`)

1. Duración real del turno, sin capar (se guarda siempre).
2. Si `maxShiftEnabled` y se supera `maxShiftMinutes` (reloj dejado corriendo), el pago se calcula solo hasta el tope y el fichaje queda con `wasCapped = true` para revisión.
3. Tipo de día, por prioridad: **festivo** (fecha cargada en `PublicHoliday`, según el día civil en Madrid) > domingo > sábado > entre semana.
4. Contrato `FIJO`:
   - Entre semana: solo es extra lo que supere 8 h.
   - Sábado, domingo y festivo: toda la jornada es extra desde la primera hora, a la tarifa de ese tipo de día.
5. Contrato `POR_HORAS`: todas las horas se pagan como `HOURLY`, a `Employee.hourlyRate` si lo tiene, o a la tarifa global `hourlyRate`.
6. Fracciones de 30 min o más cuentan como hora completa; las inferiores no se pagan.

### Precio por hora individual

- `Employee.hourlyRate` vacío → se usa la tarifa global. Con valor → reemplaza a la global solo para ese empleado y solo en el paso 5 (`POR_HORAS`).
- Las cuatro tarifas de hora extra de contrato `FIJO` son siempre globales.
- En `PATCH /time-tracking/employees/:id`, omitir `hourlyRate` lo deja igual y enviar `null` lo borra.
- La pestaña Empleados muestra la columna "Precio/h" con el valor propio o "Global (Tarifas)".

## Corrección de fichajes

- `PATCH /time-tracking/entries/:id`: cambia entrada y/o salida de un fichaje **cerrado** y recalcula horas, tarifa e importe con las mismas reglas. La salida debe ser posterior a la entrada. Cada cambio crea un registro en `TimeEntryAudit`.
- `GET /time-tracking/entries/:id/audit`: historial de correcciones.
- `DELETE /time-tracking/entries/:id`: elimina el fichaje (la auditoría queda sin vínculo, no se borra).

## Empleados

- `DELETE /time-tracking/employees/:id`:
  - Si tiene un fichaje abierto, se rechaza (primero hay que fichar la salida).
  - Sin fichajes: se borra (`deleted: true`).
  - Con fichajes: se desactiva para conservar el histórico (`deactivated: true`).

## Festivos

- `POST /time-tracking/holidays`: alta individual; rechaza una fecha ya cargada.
- `POST /time-tracking/holidays/bulk`: carga masiva (CSV o selección en calendario). Las fechas ya cargadas se saltan sin fallar el lote; responde `{ created, skipped, errors }`. Formato de fecha `YYYY-MM-DD`.
- En la SPA, la pestaña Festivos filtra por año:
  - El calendario solo permite navegar y seleccionar dentro del año elegido, y marca y bloquea los días ya cargados.
  - Si un CSV trae fechas de un único año distinto al seleccionado, el selector cambia a ese año automáticamente.
  - Si un CSV mezcla varios años, se avisa de que hay que revisar el selector.
- Los festivos también afectan a los envíos automáticos (repetición, reglas por etiqueta y reenganche); ver doc 06.

## Resumen agregado (`GET /time-tracking/summary`)

Agrupa los fichajes cerrados por periodo (`groupBy`: `day`, `week` o `month`, con rango `from`/`to`) y empleado. Suma horas e importe por tipo en columnas separadas: `overtimeWeekday*`, `overtimeSaturday*`, `overtimeSunday*`, `overtimeHoliday*`, `hourly*`, más `totalAmount` (suma de las cinco). Lee los importes ya guardados en cada `TimeEntry`, así que refleja cualquier tarifa individual aplicada.

## Purga total del módulo

Pensada para el script de escritorio de borrado completo; solo `ADMIN`.

- `GET /time-tracking/purge/preview` → `{ employees, entries, auditRecords }`.
- `DELETE /time-tracking/purge` con `{ confirmationPhrase: "ELIMINAR TODOS LOS FICHAJES" }`. Borra en una transacción auditoría, fichajes y empleados, y devuelve los recuentos borrados. No toca tarifas ni festivos.
