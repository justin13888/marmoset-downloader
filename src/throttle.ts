export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function throttledDelay(baseMs = 1000, jitterMs = 500): Promise<void> {
  const jitter = Math.random() * jitterMs;
  await delay(baseMs + jitter);
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 2000,
): Promise<T> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err as Error;
      if (attempt < maxRetries) {
        const backoff = baseDelayMs * Math.pow(2, attempt) + Math.random() * 1000;
        console.error(
          `  Attempt ${attempt + 1} failed: ${lastError.message}. Retrying in ${Math.round(backoff / 1000)}s...`,
        );
        await delay(backoff);
      }
    }
  }
  throw lastError;
}
