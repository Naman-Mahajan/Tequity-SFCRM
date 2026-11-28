/**
 * Token-bucket rate limiter.
 *
 * Refills at `ratePerSecond` tokens/second.
 * `acquire()` returns a Promise that resolves when a token is available.
 * This is used to cap outbound Salesforce API calls to ≤ 80 rps (design §6).
 */
export class TokenBucket {
  private tokens: number;
  private readonly capacity: number;
  private readonly refillRate: number; // tokens per ms
  private lastRefill: number;

  constructor(ratePerSecond: number) {
    this.capacity = ratePerSecond;
    this.tokens = ratePerSecond;
    this.refillRate = ratePerSecond / 1000;
    this.lastRefill = Date.now();
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillRate);
    this.lastRefill = now;
  }

  /**
   * Acquire one token. Resolves immediately if a token is available,
   * otherwise waits until one becomes available.
   */
  async acquire(): Promise<void> {
    return new Promise((resolve) => {
      const tryAcquire = (): void => {
        this.refill();
        if (this.tokens >= 1) {
          this.tokens -= 1;
          resolve();
        } else {
          // Wait until the next token is available
          const msUntilNext = Math.ceil((1 - this.tokens) / this.refillRate);
          setTimeout(tryAcquire, msUntilNext);
        }
      };
      tryAcquire();
    });
  }

  /** Current token count (for observability). */
  get available(): number {
    this.refill();
    return Math.floor(this.tokens);
  }
}
