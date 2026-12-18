import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/ratelimit.js";

const base = { rate_limit: { window_seconds: 60, max_requests: 3 }, daily_token_budget: 100 };

describe("RateLimiter", () => {
  it("blocks after the per-window cap", () => {
    const rl = new RateLimiter(base);
    expect(rl.check("1").allowed).toBe(true);
    expect(rl.check("1").allowed).toBe(true);
    expect(rl.check("1").allowed).toBe(true);
    const fourth = rl.check("1");
    expect(fourth.allowed).toBe(false);
    if (!fourth.allowed) expect(fourth.reason).toBe("rate");
  });

  it("tracks limits per user", () => {
    const rl = new RateLimiter(base);
    rl.check("1");
    rl.check("1");
    rl.check("1");
    expect(rl.check("1").allowed).toBe(false);
    expect(rl.check("2").allowed).toBe(true);
  });

  it("blocks once the daily token budget is spent", () => {
    const rl = new RateLimiter(base);
    rl.recordTokens("1", 100);
    const verdict = rl.check("1");
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toBe("budget");
  });

  it("does not charge other users for one user's spend", () => {
    const rl = new RateLimiter(base);
    rl.recordTokens("1", 100);
    expect(rl.check("2").allowed).toBe(true);
  });
});
