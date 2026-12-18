import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeState } from "../src/state.js";
import { RateLimiter } from "../src/ratelimit.js";

describe("RuntimeState usage ledger", () => {
  it("persists daily usage across limiter restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-qq-state-"));
    try {
      const file = join(dir, "state.json");
      const config = { rate_limit: { window_seconds: 60, max_requests: 10 }, daily_token_budget: 100 };
      const first = new RateLimiter(config, new RuntimeState(file));
      first.recordTurn("dm:1", { input_tokens: 60, output_tokens: 40, model: "m1", duration_ms: 120 });
      expect(first.check("dm:1").allowed).toBe(false);
      const second = new RateLimiter(config, new RuntimeState(file));
      expect(second.snapshot("dm:1").tokens_used).toBe(100);
      expect(second.check("dm:1").allowed).toBe(false);
      const detail = second.snapshot("dm:1") as any;
      expect(detail.tokens_used).toBe(100);
      const snap = new RuntimeState(file).usageSnapshot(14);
      expect(snap.totals["dm:1"].input_tokens).toBe(60);
      expect(snap.totals["dm:1"].models?.["m1"].requests).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
