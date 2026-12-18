import type { GatewayConfig } from "./config.js";
import { RuntimeState, currentLocalDay } from "./state.js";

interface Bucket {
  timestamps: number[];
  tokensUsed: number;
  day: string;
}

export type LimitVerdict =
  | { allowed: true }
  | { allowed: false; reason: "rate" | "budget"; retry_after_s?: number };

/**
 * Local calendar day, not UTC.
 *
 * Using the UTC date would reset the budget at 08:00 Beijing time, which is
 * neither "the day" the user sees nor a stable boundary.
 */
function today(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Per-QQ rate limit plus a daily token budget. Public tier reaches the model,
 * so an unbounded public path is an unbounded bill.
 */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private readonly state?: RuntimeState;

  constructor(
    private config: Pick<GatewayConfig, "rate_limit" | "daily_token_budget">,
    state?: RuntimeState,
  ) {
    this.state = state;
  }

  update(config: Pick<GatewayConfig, "rate_limit" | "daily_token_budget">): void {
    this.config = config;
  }

  private bucket(key: string): Bucket {
    const day = this.state ? currentLocalDay() : today();
    let b = this.buckets.get(key);
    if (!b || b.day !== day) {
      const persisted = this.state?.usageForMeter(key, day);
      b = {
        timestamps: [],
        tokensUsed: persisted ? persisted.input_tokens + persisted.output_tokens : 0,
        day,
      };
      this.buckets.set(key, b);
    }
    return b;
  }

  check(key: string, dailyBudget?: number): LimitVerdict {
    const b = this.bucket(key);
    const budget = dailyBudget && dailyBudget > 0 ? dailyBudget : this.config.daily_token_budget;
    if (b.tokensUsed >= budget) {
      return { allowed: false, reason: "budget" };
    }
    const windowMs = this.config.rate_limit.window_seconds * 1000;
    const now = Date.now();
    b.timestamps = b.timestamps.filter((t) => now - t < windowMs);
    if (b.timestamps.length >= this.config.rate_limit.max_requests) {
      const oldest = b.timestamps[0];
      const retry = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
      return { allowed: false, reason: "rate", retry_after_s: retry };
    }
    b.timestamps.push(now);
    return { allowed: true };
  }

  recordTokens(key: string, tokens: number): void {
    const positive = Math.max(0, Math.trunc(Number(tokens) || 0));
    if (positive > 0) this.bucket(key).tokensUsed += positive;
  }

  /** Records one completed turn (including tokens and a failed-at-the-end flag). */
  recordTurn(
    key: string,
    patch: {
      input_tokens?: number;
      output_tokens?: number;
      tokens?: number;
      failed?: boolean;
      duration_ms?: number;
      model?: string;
    },
  ): void {
    const input = Math.max(0, Math.trunc(Number(patch.input_tokens) || 0));
    const output = Math.max(0, Math.trunc(Number(patch.output_tokens) || 0));
    const total = input + output > 0 ? input + output : Math.max(0, Math.trunc(Number(patch.tokens) || 0));
    if (total > 0) this.bucket(key).tokensUsed += total;
    this.state?.recordUsage(key, { ...patch, input_tokens: input, output_tokens: output, tokens: total });
  }

  /** Used when the gateway only knows the aggregate token count from an older agent. */
  recordLegacyTokens(key: string, tokens: number, durationMs = 0, model = ""): void {
    const total = Math.max(0, Math.trunc(Number(tokens) || 0));
    if (total > 0) this.bucket(key).tokensUsed += total;
    this.state?.recordUsage(key, { tokens: total, duration_ms: durationMs, model });
  }

  snapshot(key: string): { tokens_used: number; requests_in_window: number } {
    const b = this.bucket(key);
    const windowMs = this.config.rate_limit.window_seconds * 1000;
    const now = Date.now();
    return {
      tokens_used: b.tokensUsed,
      requests_in_window: b.timestamps.filter((t) => now - t < windowMs).length,
    };
  }
}
