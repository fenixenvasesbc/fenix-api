export interface BusinessWindow {
  businessWindowKey: string;
  start: Date;
  end: Date;
  // true si el loop de "pliegue" (ver resolveReengagementWindow) llego al
  // tope de seguridad sin encontrar una corrida real anterior -- senial de
  // que hay una cadena de mas de MAX_LOOKBACK_CALENDAR_DAYS dias entre
  // semana sin correr (festivos mal cargados, probablemente). No deberia
  // pasar en operacion normal; el scheduler lo loguea como warning.
  truncated?: boolean;
}

const startOfDay = (d: Date): Date => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

const endOfDay = (d: Date): Date => {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
};

const addDays = (d: Date, days: number): Date => {
  const x = new Date(d);
  x.setDate(x.getDate() + days);
  return x;
};

// Misma clave que BusinessDaysService.toDateKey (YYYY-MM-DD). Se duplica
// aca en vez de inyectar el servicio porque este archivo expone una
// funcion pura (se prueba sin DI); `holidaySet` siempre viene de
// BusinessDaysService.loadHolidaySet(), que usa exactamente este formato.
function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Un dia calendario "corre" la corrida de re enganche si es entre semana,
// no es lunes y no es festivo. El lunes se salta por una regla de negocio
// propia de re enganche (pedido explicito del usuario, 02/dic/2026: "el re
// enganche se salta el lunes por reglas de negocio no por que sea
// festivo") -- es un motivo totalmente distinto al de festivo/fin de
// semana, pero a efectos de "hay que plegar este dia en la proxima
// corrida" se trata igual.
function reengagementRunsOn(day: Date, holidaySet: Set<string>): boolean {
  const dow = day.getDay(); // 0 domingo, 1 lunes, 2 martes...
  if (dow === 0 || dow === 6) return false; // fin de semana
  if (dow === 1) return false; // lunes: regla de negocio, no festivo
  return !holidaySet.has(dateKey(day));
}

// Tope de seguridad del loop de pliegue hacia atras -- ver `truncated` en
// BusinessWindow.
const MAX_LOOKBACK_CALENDAR_DAYS = 30;

/**
 * Resuelve la ventana de busqueda de leads elegibles para re enganche de
 * "hace 7 dias", plegando hacia la corrida de hoy cualquier dia entre
 * semana inmediatamente anterior que no haya corrido (lunes, por regla de
 * negocio, o festivo, desde el fix del 02/dic/2026) -- asi no se pierde
 * ningun lead cuyo `firstOutboundAt` haya caido en uno de esos dias
 * saltados, igual que ya pasaba antes solo para el caso lunes->martes.
 *
 * Fin de semana: nunca se pliega explicitamente (no hace falta: el envio
 * saliente que genera `firstOutboundAt` tambien es solo entre semana, asi
 * que no deberia haber leads con esa fecha un sabado/domingo), pero SI se
 * cruza al buscar mas atras en la cadena -- por ejemplo, un festivo en
 * viernes se pliega en el martes siguiente atravesando el fin de semana
 * sin cortar la busqueda ahi.
 *
 * `holidaySet` es opcional (default vacio) para no romper ningun llamador
 * existente que no lo pase -- sin festivos cargados, el comportamiento es
 * identico al anterior (null en lunes/sabado/domingo, pliegue fijo
 * lunes->martes, ventana de un solo dia el resto de dias entre semana).
 */
export function resolveReengagementWindow(
  now: Date,
  holidaySet: Set<string> = new Set(),
): BusinessWindow | null {
  const current = new Date(now);

  if (!reengagementRunsOn(current, holidaySet)) {
    return null;
  }

  // Busca hacia atras, dia calendario por dia calendario, el dia entre
  // semana mas antiguo que haya que plegar en la ventana de hoy. Se
  // detiene en cuanto encuentra un dia entre semana que SI corrio (ese
  // dia ya proceso su propia ventana, no hay que volver a incluirlo); los
  // fines de semana se cruzan sin plegarse ni cortar la busqueda.
  let foldStart = current;
  let cursor = addDays(current, -1);
  let guard = 0;

  while (guard < MAX_LOOKBACK_CALENDAR_DAYS) {
    const dow = cursor.getDay();

    if (dow !== 0 && dow !== 6) {
      if (reengagementRunsOn(cursor, holidaySet)) {
        break;
      }
      foldStart = cursor;
    }

    cursor = addDays(cursor, -1);
    guard += 1;
  }

  const truncated = guard >= MAX_LOOKBACK_CALENDAR_DAYS;

  const start = startOfDay(addDays(foldStart, -7));
  const end = endOfDay(addDays(current, -7));

  const yyyy = current.getFullYear();
  const mm = String(current.getMonth() + 1).padStart(2, '0');
  const dd = String(current.getDate()).padStart(2, '0');

  return {
    businessWindowKey: `WEEK1_REENGAGEMENT:${yyyy}-${mm}-${dd}`,
    start,
    end,
    ...(truncated ? { truncated: true } : {}),
  };
}
