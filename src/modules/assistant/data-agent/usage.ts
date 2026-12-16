/**
 * Suma de tokens y coste estimado de varias llamadas al modelo, con los
 * mismos precios por defecto (gpt-4.1) y variables de entorno que
 * RagOrchestratorService.summarizeUsage, para que la SPA muestre el coste
 * del asistente de datos igual que el del RAG.
 */
export function summarizeLlmUsage(usages: Array<Record<string, any> | null | undefined>) {
  const priceIn = Number(process.env.RAG_LLM_PRICE_INPUT_PER_1M ?? '2.00');
  const priceOut = Number(process.env.RAG_LLM_PRICE_OUTPUT_PER_1M ?? '8.00');
  const currency = process.env.RAG_LLM_PRICE_CURRENCY ?? 'USD';

  let promptTokens = 0;
  let completionTokens = 0;
  for (const usage of usages) {
    if (!usage) continue;
    promptTokens += Number(usage.prompt_tokens ?? 0);
    completionTokens += Number(usage.completion_tokens ?? 0);
  }
  const price = (promptTokens / 1_000_000) * priceIn + (completionTokens / 1_000_000) * priceOut;

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    total_price: price.toFixed(6),
    currency,
  };
}
