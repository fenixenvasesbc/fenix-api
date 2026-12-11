import {
  buildCorrectionsEvidence,
  cosineSimilarity,
  mergeEvidence,
  selectMatchingCorrections,
  CORRECTIONS_EVIDENCE_HEADER,
} from './correction-matching';

describe('correction-matching', () => {
  describe('cosineSimilarity', () => {
    it('vale 1 para vectores iguales y 0 para ortogonales', () => {
      expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1);
      expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    });

    it('vale 0 si las dimensiones no coinciden o algún vector está vacío o es nulo', () => {
      expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
      expect(cosineSimilarity([], [])).toBe(0);
      expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    });
  });

  describe('selectMatchingCorrections', () => {
    const candidates = [
      { id: 'a', question: 'qa', answer: 'ra', embedding: [1, 0, 0] },
      { id: 'b', question: 'qb', answer: 'rb', embedding: [0.9, 0.1, 0] },
      { id: 'c', question: 'qc', answer: 'rc', embedding: [0, 1, 0] },
      { id: 'sin-embedding', question: 'qd', answer: 'rd', embedding: [] },
    ];

    it('devuelve solo las que superan el umbral, de mayor a menor similitud', () => {
      const result = selectMatchingCorrections([1, 0, 0], candidates, {
        minSimilarity: 0.9,
        maxResults: 5,
      });
      expect(result.map((match) => match.id)).toEqual(['a', 'b']);
      expect(result[0].similarity).toBeGreaterThan(result[1].similarity);
    });

    it('respeta maxResults', () => {
      const result = selectMatchingCorrections([1, 0, 0], candidates, {
        minSimilarity: 0,
        maxResults: 1,
      });
      expect(result.map((match) => match.id)).toEqual(['a']);
    });

    it('ignora correcciones sin embedding y consultas vacías', () => {
      expect(
        selectMatchingCorrections([], candidates, { minSimilarity: 0, maxResults: 5 }),
      ).toEqual([]);
      const result = selectMatchingCorrections([1, 0, 0], candidates, {
        minSimilarity: 0.01,
        maxResults: 10,
      });
      expect(result.map((match) => match.id)).not.toContain('sin-embedding');
    });
  });

  describe('evidencia', () => {
    it('no agrega nada si no hay correcciones', () => {
      expect(buildCorrectionsEvidence([])).toBe('');
      expect(mergeEvidence('', 'doc')).toBe('doc');
      expect(mergeEvidence('', '')).toBe('');
    });

    it('antepone las correcciones a la evidencia documental', () => {
      const corrections = buildCorrectionsEvidence([
        { id: 'a', question: '¿Plazo de entrega?', answer: '10 días hábiles', similarity: 0.95 },
      ]);
      expect(corrections.startsWith(CORRECTIONS_EVIDENCE_HEADER)).toBe(true);
      expect(corrections).toContain('Respuesta correcta: 10 días hábiles');

      const merged = mergeEvidence(corrections, 'texto del documento');
      expect(merged.indexOf(CORRECTIONS_EVIDENCE_HEADER)).toBe(0);
      expect(merged).toContain('EVIDENCIA DOCUMENTAL:');
      expect(merged.endsWith('texto del documento')).toBe(true);
    });
  });
});
