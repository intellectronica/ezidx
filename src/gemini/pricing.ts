// Verified December 2026 Gemini Developer API paid-tier list prices (USD per 1M tokens).
export const MODEL_PRICING = {
  "gemini-embedding-2": {
    textInputPerM: 0.2,
    imageInputPerM: 0.45,
    outputPerM: 0,
  },
  "gemini-embedding-001": {
    textInputPerM: 0.15,
    imageInputPerM: 0.15,
    outputPerM: 0,
  },
  "gemini-decision-2": {
    textInputPerM: 0.1,
    imageInputPerM: 0.1,
    outputPerM: 0,
  },
  "gemini-decision-1": {
    textInputPerM: 0.1,
    imageInputPerM: 0.1,
    outputPerM: 0,
  },
  "gemini-helium": {
    textInputPerM: 1.5,
    imageInputPerM: 1.5,
    outputPerM: 7.5,
  },
  "gemini-3.5-flash-lite": {
    textInputPerM: 0.3,
    imageInputPerM: 0.3,
    outputPerM: 2.5,
  },
} as const;

export function estimateCostUsd(
  model: string,
  textInputTokens: number,
  imageInputTokens = 0,
  outputTokens = 0,
): number {
  const key = model as keyof typeof MODEL_PRICING;
  const price = MODEL_PRICING[key] ?? MODEL_PRICING["gemini-helium"];
  return (
    (textInputTokens * price.textInputPerM +
      imageInputTokens * price.imageInputPerM +
      outputTokens * price.outputPerM) /
    1_000_000
  );
}

export function estimateTokensFromChars(chars: number): number {
  return Math.max(1, Math.ceil(chars / 4));
}
