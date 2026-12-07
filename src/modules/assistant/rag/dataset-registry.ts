/**
 * ADR-009 (07/dic/2026, a pedido del usuario): catalogo de datasets de
 * conocimiento de Dify usados por el RAG nativo de Fenix.
 *
 * Antes vivian todos juntos en una sola variable de entorno
 * (DIFY_KNOWLEDGE_DATASETS_JSON, un JSON con id/key/name/description por
 * dataset). Problema real encontrado: el panel de hosting del usuario
 * limita el VALOR de una variable de entorno a 256 caracteres, y ese JSON
 * los supera (4 datasets con name/description incluidos) — no dejaba
 * guardar la variable.
 *
 * Solucion: se separa en una variable de entorno por dataset, con SOLO el
 * id (un UUID, ~36 caracteres, muy por debajo del limite). El resto de la
 * metadata (key/name/description) no es secreta ni cambia con el deploy,
 * asi que se deja fija aqui en codigo.
 *
 * DIFY_KNOWLEDGE_DATASETS_JSON se sigue soportando como fallback (por si
 * algun entorno viejo todavia la tiene configurada), pero ya no hace falta.
 */

export type KnowledgeDataset = {
  id: string;
  key: string;
  name: string;
  description: string | null;
};

const CATALOG: Array<{ envVar: string; key: string; name: string; description: string }> = [
  {
    envVar: 'DIFY_DATASET_BASE_AGENTE',
    key: 'base-agente',
    name: 'Base del agente',
    description: 'Reglas de comportamiento',
  },
  {
    envVar: 'DIFY_DATASET_CATALOGO_MEDIDAS',
    key: 'catalogo-medidas',
    name: 'Catalogo y medidas',
    description: 'Catalogo de productos',
  },
  {
    envVar: 'DIFY_DATASET_OPERACIONES_FACTURACION',
    key: 'operaciones-facturacion',
    name: 'Operaciones y facturacion',
    description: 'Normas de facturacion y operaciones',
  },
  {
    envVar: 'DIFY_DATASET_PRODUCTO_IMPRESION',
    key: 'producto-impresion',
    name: 'Producto e impresion',
    description: 'Limitaciones',
  },
];

let cache: KnowledgeDataset[] | null = null;

/**
 * Devuelve los datasets configurados. Prioridad:
 *  1. Variables individuales (DIFY_DATASET_*, formato nuevo recomendado).
 *  2. DIFY_KNOWLEDGE_DATASETS_JSON (formato viejo, fallback de compatibilidad).
 * Si no hay nada configurado devuelve un array vacio (cada caller decide si
 * eso es un error).
 */
export function getConfiguredDatasets(): KnowledgeDataset[] {
  // No se retorna la variable modulo-level `cache` directamente: al estar
  // tambien reasignada en resetDatasetRegistryCacheForTests(), TypeScript no
  // puede angostar (narrow) su tipo de `KnowledgeDataset[] | null` a
  // `KnowledgeDataset[]` dentro de esta funcion (TS2322 en build). Por eso
  // cada rama arma una variable local ya tipada, la guarda en cache y
  // retorna la LOCAL, no `cache`.
  // Copia a una const local: TS no angosta (narrow) una variable `let`
  // modulo-level que tambien se reasigna en otra funcion del archivo
  // (resetDatasetRegistryCacheForTests), asi que se narrowea la copia.
  const cached = cache;
  if (cached) return cached;

  // Bucle explicito en vez de map+filter con un type predicate: el
  // predicado `entry is KnowledgeDataset` fallaba el build (TS2322,
  // description string vs string | null) porque el objeto intermedio
  // tenia `description` tipado como `string` (de CATALOG) en vez de
  // `string | null` (de KnowledgeDataset). Asi se evita del todo esa
  // discrepancia de tipos.
  const fromEnvVars: KnowledgeDataset[] = [];
  for (const entry of CATALOG) {
    const id = process.env[entry.envVar]?.trim();
    if (!id) continue;
    fromEnvVars.push({
      id,
      key: entry.key,
      name: entry.name,
      description: entry.description,
    });
  }

  if (fromEnvVars.length > 0) {
    cache = fromEnvVars;
    return fromEnvVars;
  }

  const raw = process.env.DIFY_KNOWLEDGE_DATASETS_JSON;
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('DIFY_KNOWLEDGE_DATASETS_JSON no es un JSON valido');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('DIFY_KNOWLEDGE_DATASETS_JSON debe ser un array de datasets');
    }
    const fromJson: KnowledgeDataset[] = (parsed as Array<Record<string, unknown>>)
      .filter((item) => typeof item.id === 'string' && typeof item.key === 'string')
      .map((item) => ({
        id: String(item.id),
        key: String(item.key),
        name: typeof item.name === 'string' ? item.name : String(item.key),
        description: typeof item.description === 'string' ? item.description : null,
      }));
    cache = fromJson;
    return fromJson;
  }

  cache = [];
  return [];
}

/** Solo para tests: limpia el cache en memoria entre casos. */
export function resetDatasetRegistryCacheForTests() {
  cache = null;
}
