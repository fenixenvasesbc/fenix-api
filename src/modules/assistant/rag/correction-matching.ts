/**
 * Lógica pura (sin Nest ni Prisma) para usar las correcciones del equipo
 * (AssistantAnswerCorrection) dentro del orquestador RAG: similitud coseno
 * entre embeddings, selección de las correcciones relevantes y armado del
 * bloque de evidencia prioritaria que ve el LLM.
 */

export type CorrectionCandidate = {
  id: string;
  question: string;
  answer: string;
  embedding: number[];
};

export type MatchedCorrection = {
  id: string;
  question: string;
  answer: string;
  similarity: number;
};

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Devuelve las correcciones cuya pregunta se parece a la consulta por encima
 * de `minSimilarity`, de mayor a menor similitud, como mucho `maxResults`.
 * Las correcciones sin embedding (o con otra dimensión) se ignoran.
 */
export function selectMatchingCorrections(
  queryEmbedding: number[],
  candidates: CorrectionCandidate[],
  options: { minSimilarity: number; maxResults: number },
): MatchedCorrection[] {
  if (!queryEmbedding.length || options.maxResults <= 0) return [];

  return candidates
    .map((candidate) => ({
      id: candidate.id,
      question: candidate.question,
      answer: candidate.answer,
      similarity: cosineSimilarity(queryEmbedding, candidate.embedding),
    }))
    .filter((match) => match.similarity >= options.minSimilarity)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, options.maxResults);
}

export const CORRECTIONS_EVIDENCE_HEADER =
  'RESPUESTAS CORREGIDAS POR EL EQUIPO (validadas por personas; prioritarias sobre la documentación si se contradicen):';

/**
 * Bloque de texto que se antepone a la evidencia documental. Vacío si no hay
 * correcciones, para no alterar el comportamiento cuando no aplican.
 */
export function buildCorrectionsEvidence(corrections: MatchedCorrection[]): string {
  if (!corrections.length) return '';

  const entries = corrections.map((correction, index) =>
    [
      `[Corrección ${index + 1}]`,
      `Pregunta corregida: ${correction.question.trim()}`,
      `Respuesta correcta: ${correction.answer.trim()}`,
    ].join('\n'),
  );

  return [CORRECTIONS_EVIDENCE_HEADER, ...entries].join('\n\n');
}

/** Une el bloque de correcciones y la evidencia documental. */
export function mergeEvidence(correctionsEvidence: string, documentEvidence: string): string {
  const parts = [correctionsEvidence.trim(), documentEvidence.trim()].filter(Boolean);
  if (parts.length < 2) return parts[0] ?? '';
  return `${parts[0]}\n\n=====\n\nEVIDENCIA DOCUMENTAL:\n\n${parts[1]}`;
}
