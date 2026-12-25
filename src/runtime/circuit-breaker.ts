export type BreakerDecision =
  | { status: 'ok' }
  | { status: 'warn'; note: string }
  | { status: 'trip'; note: string };

/**
 * Tracks consecutive identical failing tool calls to stop retry loops deterministically.
 */
export class ToolLoopCircuitBreaker {
  private lastKey = '';
  private consecutiveCount = 0;

  constructor(private readonly tripThreshold = 3) {}

  recordSuccess(): BreakerDecision {
    this.lastKey = '';
    this.consecutiveCount = 0;
    return { status: 'ok' };
  }

  recordFailure(toolName: string, rawArguments: string, errorCode: string): BreakerDecision {
    const key = `${toolName}|${rawArguments}|${errorCode}`;
    if (key === this.lastKey) {
      this.consecutiveCount += 1;
    } else {
      this.lastKey = key;
      this.consecutiveCount = 1;
    }

    if (this.consecutiveCount >= this.tripThreshold) {
      return {
        status: 'trip',
        note: `\n[harness circuit breaker: identical failing call repeated ${this.consecutiveCount} times; stopping tool loop]`,
      };
    }

    if (this.consecutiveCount === this.tripThreshold - 1) {
      return {
        status: 'warn',
        note: `\n[harness warning: identical failing call repeated ${this.consecutiveCount} times; change arguments or stop calling this tool]`,
      };
    }

    return { status: 'ok' };
  }
}
