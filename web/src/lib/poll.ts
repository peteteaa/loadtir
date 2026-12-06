/** Delay before poll number `attempt` (0-based): 2 s, growing x1.5, capped at 10 s. */
export function nextPollDelay(attempt: number): number {
  return Math.min(10_000, Math.round(2000 * 1.5 ** attempt));
}
