import {
  SqlGuardError,
  serializeToolResult,
  toJsonSafe,
  validateReadOnlySql,
  wrapWithLimit,
} from './sql-guard';

describe('sql-guard', () => {
  describe('validateReadOnlySql', () => {
    it('acepta SELECT y WITH y quita el ; final', () => {
      expect(validateReadOnlySql('SELECT 1;')).toBe('SELECT 1');
      expect(
        validateReadOnlySql('WITH x AS (SELECT "id" FROM "Lead") SELECT COUNT(*) FROM x'),
      ).toContain('WITH x');
    });

    it('no confunde columnas como "updatedAt" o "deletedAt" con sentencias', () => {
      expect(() =>
        validateReadOnlySql(
          'SELECT COUNT(*) FROM "DesignRequest" WHERE "deletedAt" IS NULL AND "updatedAt" > now() AND "createdAt" < now()',
        ),
      ).not.toThrow();
    });

    it('permite palabras prohibidas dentro de literales', () => {
      expect(() =>
        validateReadOnlySql(`SELECT * FROM "DesignRequest" WHERE "title" ILIKE '%update%'`),
      ).not.toThrow();
    });

    it.each([
      ['DELETE FROM "Lead"'],
      ['UPDATE "Lead" SET "name" = null'],
      ['SELECT 1; DROP TABLE "Lead"'],
      ['WITH d AS (DELETE FROM "Lead" RETURNING *) SELECT * FROM d'],
      ['SELECT 1 -- comentario'],
      ['SELECT /* x */ 1'],
      ['SELECT pg_read_file(\'/etc/passwd\')'],
      ['SELECT pg_sleep(10)'],
      ['SELECT "passwordHash" FROM "User"'],
      ['SELECT * FROM "AccountProviderCredential"'],
      ['SELECT * FROM "MetaAdsSettings"'],
      ['SELECT * FROM "Lead" FOR UPDATE'],
      ['EXPLAIN ANALYZE SELECT 1'],
      [''],
    ])('rechaza %s', (sql) => {
      expect(() => validateReadOnlySql(sql)).toThrow(SqlGuardError);
    });
  });

  it('wrapWithLimit pide una fila de más para detectar truncado', () => {
    expect(wrapWithLimit('SELECT 1', 200)).toMatch(/LIMIT 201$/);
  });

  it('toJsonSafe convierte bigint, Date y Decimal', () => {
    class Decimal {
      constructor(private readonly v: number) {}
      toNumber() {
        return this.v;
      }
    }
    expect(
      toJsonSafe({ n: BigInt(3), d: new Date('2026-12-01T00:00:00Z'), x: new Decimal(1.5) }),
    ).toEqual({ n: 3, d: '2026-12-01T00:00:00.000Z', x: 1.5 });
  });

  it('serializeToolResult recorta resultados grandes', () => {
    const big = { filas: Array.from({ length: 1000 }, (_, i) => ({ i, texto: 'abcdefghij' })) };
    const out = JSON.parse(serializeToolResult(big, 500));
    expect(out.truncado).toBe(true);
    expect(out.inicio.length).toBe(500);
  });
});
