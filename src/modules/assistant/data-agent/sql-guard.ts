/**
 * Validacion de la SQL que escribe el modelo en la herramienta
 * `consulta_sql` del asistente de datos (ADR-011). Es la primera barrera;
 * la segunda la pone AssistantDataToolsService ejecutando dentro de una
 * transaccion READ ONLY con statement_timeout, asi que aunque algo pasara
 * este filtro no podria escribir ni quedarse colgado.
 *
 * Logica pura (sin Nest ni Prisma) para poder testearla sola.
 */

export class SqlGuardError extends Error {}

// Tablas/columnas con secretos o credenciales: ni siquiera un ADMIN las ve
// desde la UI, asi que el asistente tampoco.
const FORBIDDEN_IDENTIFIERS = [
  'passwordhash',
  'refreshtoken',
  'passwordresettoken',
  'tokenhash',
  'accountprovidercredential',
  'apikeyencrypted',
  'accesstokenencrypted',
  'metaadssettings',
];

// Sentencias que no son de lectura. La transaccion READ ONLY ya las
// bloquearia, pero asi el modelo recibe un error claro y corrige.
const FORBIDDEN_KEYWORDS = [
  'insert',
  'update',
  'delete',
  'merge',
  'upsert',
  'drop',
  'alter',
  'create',
  'grant',
  'revoke',
  'truncate',
  'copy',
  'vacuum',
  'analyze',
  'call',
  'execute',
  'prepare',
  'listen',
  'notify',
  'lock',
  'reindex',
  'cluster',
  'refresh',
  'security',
];

// Funciones de servidor que pueden leer ficheros, dormir o tocar otras
// sesiones (la conexion de la app puede ser superusuario en el contenedor).
const FORBIDDEN_FUNCTION_PATTERNS = [
  /\bpg_[a-z0-9_]*\s*\(/i,
  /\blo_[a-z0-9_]*\s*\(/i,
  /\bdblink[a-z0-9_]*\s*\(/i,
  /\bset_config\s*\(/i,
  /\bcurrent_setting\s*\(/i,
  /\bquery_to_xml[a-z0-9_]*\s*\(/i,
];

export const MAX_SQL_LENGTH = 8000;

/**
 * Devuelve la consulta limpia (sin `;` final) o lanza SqlGuardError con un
 * mensaje pensado para que el modelo lo lea y reintente.
 */
export function validateReadOnlySql(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new SqlGuardError('La consulta está vacía.');
  }
  if (raw.length > MAX_SQL_LENGTH) {
    throw new SqlGuardError(`La consulta supera ${MAX_SQL_LENGTH} caracteres.`);
  }
  if (/--|\/\*/.test(raw)) {
    throw new SqlGuardError('No uses comentarios (-- o /* */) en la consulta.');
  }

  const sql = raw.trim().replace(/;\s*$/, '');
  if (sql.includes(';')) {
    throw new SqlGuardError('Solo se permite una sentencia (sin ";" intermedios).');
  }
  if (!/^(select|with)\b/i.test(sql)) {
    throw new SqlGuardError('La consulta debe empezar por SELECT o WITH.');
  }

  // Se busca sobre el texto sin literales para no rechazar, por ejemplo,
  // un WHERE "title" ILIKE '%update%'.
  const withoutLiterals = sql.replace(/'(?:[^']|'')*'/g, "''");
  const lower = withoutLiterals.toLowerCase();

  for (const keyword of FORBIDDEN_KEYWORDS) {
    if (new RegExp(`\\b${keyword}\\b`, 'i').test(withoutLiterals)) {
      throw new SqlGuardError(`La palabra "${keyword.toUpperCase()}" no está permitida: solo lectura.`);
    }
  }
  const compact = lower.replace(/["\s]/g, '');
  for (const identifier of FORBIDDEN_IDENTIFIERS) {
    if (compact.includes(identifier)) {
      throw new SqlGuardError('La consulta toca datos de credenciales, que no están disponibles.');
    }
  }
  for (const pattern of FORBIDDEN_FUNCTION_PATTERNS) {
    if (pattern.test(withoutLiterals)) {
      throw new SqlGuardError('La consulta usa funciones de sistema que no están permitidas.');
    }
  }

  return sql;
}

/** Envuelve la consulta para limitar filas (pide una de mas para saber si se trunco). */
export function wrapWithLimit(sql: string, maxRows: number) {
  return `SELECT * FROM (\n${sql}\n) AS fenix_assistant_q LIMIT ${Math.max(1, Math.floor(maxRows)) + 1}`;
}

/** Convierte filas de $queryRaw a algo que JSON.stringify acepte. */
export function toJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return '[binario]';
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (typeof value === 'object') {
    const maybeDecimal = value as { constructor?: { name?: string }; toNumber?: () => number };
    if (maybeDecimal.constructor?.name === 'Decimal' && typeof maybeDecimal.toNumber === 'function') {
      return maybeDecimal.toNumber();
    }
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = toJsonSafe(inner);
    }
    return out;
  }
  return value;
}

/** Serializa el resultado de una herramienta acotando su tamaño para el modelo. */
export function serializeToolResult(value: unknown, maxChars: number): string {
  const json = JSON.stringify(toJsonSafe(value));
  if (json.length <= maxChars) return json;
  return JSON.stringify({
    truncado: true,
    aviso: `El resultado ocupa ${json.length} caracteres y se recortó a ${maxChars}. Agrega o filtra más la consulta.`,
    inicio: json.slice(0, maxChars),
  });
}
