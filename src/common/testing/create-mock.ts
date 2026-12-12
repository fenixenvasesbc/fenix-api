/**
 * Simulación automática para dependencias de Nest en pruebas unitarias.
 *
 * Uso: `Test.createTestingModule({ providers: [X] }).useMocker(createMock)`.
 * Cada propiedad a la que se accede es un `jest.fn()` (el mismo en accesos
 * repetidos), así que se puede configurar y verificar como cualquier mock:
 *
 *   const prisma = module.get(PrismaService);
 *   (prisma.lead.findMany as jest.Mock).mockResolvedValue([]);
 *
 * Las propiedades anidadas (p. ej. `prisma.lead.findMany`) también se crean
 * solas. Nunca devuelve una instancia real: ninguna dependencia simulada
 * puede tocar la base de datos ni servicios externos.
 */
export function createMock<T = unknown>(): T {
  return deepMock() as T;
}

function deepMock(): unknown {
  const cache = new Map<PropertyKey, unknown>();

  const fn = jest.fn();
  return new Proxy(fn, {
    get(target, prop, receiver) {
      // Que no parezca una promesa (await mock) ni un módulo ES.
      if (prop === 'then' || prop === '__esModule') return undefined;
      if (prop in target) return Reflect.get(target, prop, receiver) as unknown;
      if (!cache.has(prop)) cache.set(prop, deepMock());
      return cache.get(prop);
    },
  });
}
