import { describe, expect, it } from "vitest";
import { Scheduler, cronMatches, nextRun, validCron } from "../src/scheduler.js";

const at = (y: number, mo: number, d: number, h: number, mi: number) =>
  new Date(y, mo - 1, d, h, mi, 0, 0);

describe("cron matching", () => {
  it("validates field counts, ranges, lists and steps", () => {
    expect(validCron("*/5 9-17 1,15 * 1-5")).toBe(true);
    expect(validCron("not-a-cron")).toBe(false);
    expect(validCron("60 * * * *")).toBe(false);
    expect(validCron("*/0 * * * *")).toBe(false);
  });
  it("matches every minute for * * * * *", () => {
    expect(cronMatches("* * * * *", at(2026, 9, 23, 12, 34))).toBe(true);
  });

  it("matches a fixed daily time", () => {
    expect(cronMatches("0 9 * * *", at(2026, 9, 23, 9, 0))).toBe(true);
    expect(cronMatches("0 9 * * *", at(2026, 9, 23, 9, 1))).toBe(false);
    expect(cronMatches("0 9 * * *", at(2026, 9, 23, 10, 0))).toBe(false);
  });

  it("supports lists", () => {
    expect(cronMatches("0 9,18 * * *", at(2026, 9, 23, 18, 0))).toBe(true);
    expect(cronMatches("0 9,18 * * *", at(2026, 9, 23, 12, 0))).toBe(false);
  });

  it("supports ranges", () => {
    expect(cronMatches("0 9-11 * * *", at(2026, 9, 23, 10, 0))).toBe(true);
    expect(cronMatches("0 9-11 * * *", at(2026, 9, 23, 12, 0))).toBe(false);
  });

  it("supports steps", () => {
    expect(cronMatches("*/15 * * * *", at(2026, 9, 23, 12, 30))).toBe(true);
    expect(cronMatches("*/15 * * * *", at(2026, 9, 23, 12, 31))).toBe(false);
  });

  it("rejects malformed expressions instead of matching everything", () => {
    expect(cronMatches("* * * *", at(2026, 9, 23, 12, 0))).toBe(false);
    expect(cronMatches("not a cron", at(2026, 9, 23, 12, 0))).toBe(false);
  });
});

describe("nextRun", () => {
  it("finds today's upcoming time", () => {
    const next = nextRun("0 9 * * *", at(2026, 9, 23, 8, 0));
    expect(next).not.toBeNull();
    const d = new Date(next!);
    expect(d.getHours()).toBe(9);
    expect(d.getMinutes()).toBe(0);
  });

  it("rolls to tomorrow when today's time has passed", () => {
    const next = nextRun("0 9 * * *", at(2026, 9, 23, 10, 0));
    const d = new Date(next!);
    expect(d.getDate()).toBe(24);
    expect(d.getHours()).toBe(9);
  });
});

describe("Scheduler", () => {
  it("rejects malformed schedules", () => {
    expect(() => new Scheduler(
      [{ name: "invalid", schedule: "not-a-cron", target_session: "dm:1", prompt: "test" }],
      async () => "unexpected",
    )).toThrow(/cron/i);
  });

  it("runs all due tasks once in the same minute", async () => {
    const calls: string[] = [];
    const scheduler = new Scheduler([
      { name: "first", schedule: "* * * * *", target_session: "dm:1", prompt: "first" },
      { name: "second", schedule: "* * * * *", target_session: "dm:1", prompt: "second" },
    ], async (_target, prompt) => { calls.push(prompt); return prompt; });
    for (const task of scheduler.list()) task.next_run_at = Date.now() - 1;
    const tick = scheduler as unknown as { tick(): Promise<void> };
    await tick.tick();
    await tick.tick();
    expect(calls).toEqual(["first", "second"]);
  });

  it("lists configured tasks with next run computed", () => {
    const s = new Scheduler(
      [{ name: "daily", schedule: "0 9 * * *", target_session: "dm:1", prompt: "hi" }],
      async () => "ok",
    );
    const [task] = s.list();
    expect(task.name).toBe("daily");
    expect(task.enabled).toBe(true);
    expect(task.next_run_at).not.toBeNull();
  });

  it("runs a task on demand and records the outcome", async () => {
    const calls: Array<[string, string]> = [];
    const s = new Scheduler(
      [{ name: "daily", schedule: "0 9 * * *", target_session: "dm:1", prompt: "总结新闻" }],
      async (target, prompt) => {
        calls.push([target, prompt]);
        return "sent";
      },
    );
    const status = await s.runTask("daily");
    expect(status).toBe("sent");
    expect(calls[0]).toEqual(["dm:1", "总结新闻"]);
    const [task] = s.list();
    expect(task.last_run_status).toBe("sent");
    expect(task.last_run_at).not.toBeNull();
  });

  it("records a failure without throwing away the task", async () => {
    const s = new Scheduler(
      [{ name: "bad", schedule: "0 9 * * *", target_session: "dm:1", prompt: "x" }],
      async () => {
        throw new Error("llm down");
      },
    );
    await expect(s.runTask("bad")).rejects.toThrow("llm down");
    expect(s.list()[0].last_run_status).toContain("llm down");
  });

  it("rejects an unknown task", async () => {
    const s = new Scheduler([], async () => "ok");
    await expect(s.runTask("nope")).rejects.toThrow("unknown task");
  });

  it("preserves run history across a config update", async () => {
    const s = new Scheduler(
      [{ name: "daily", schedule: "0 9 * * *", target_session: "dm:1", prompt: "x" }],
      async () => "ok",
    );
    await s.runTask("daily");
    s.update([{ name: "daily", schedule: "0 10 * * *", target_session: "dm:1", prompt: "y" }]);
    const [task] = s.list();
    expect(task.schedule).toBe("0 10 * * *");
    expect(task.last_run_status).toBe("ok");
  });

  it("runs a one-off reminder once and skips expired ones after reload", async () => {
    let calls = 0;
    const finished: string[] = [];
    const future = Date.now() + 60_000;
    const s = new Scheduler(
      [{ name: "once", once_at: future, target_session: "dm:1", prompt: "提醒喝水" }],
      async () => {
        calls += 1;
        return "sent";
      },
      (task) => finished.push(task.name),
    );
    expect(s.list()[0].next_run_at).toBe(future);
    await s.runTask("once");
    expect(calls).toBe(1);
    expect(finished).toEqual(["once"]);
    expect(s.list()[0].enabled).toBe(false);
    expect(s.list()[0].next_run_at).toBeNull();

    const past = Date.now() - 1000;
    const reloaded = new Scheduler(
      [{ name: "old", once_at: past, target_session: "dm:1", prompt: "x" }],
      async () => "ok",
    );
    expect(reloaded.list()[0].enabled).toBe(false);
    expect(reloaded.list()[0].next_run_at).toBeNull();
  });

  it("retries a failed one-off reminder instead of dropping it", async () => {
    const s = new Scheduler(
      [{ name: "once", once_at: Date.now() + 60_000, target_session: "dm:1", prompt: "x" }],
      async () => {
        throw new Error("llm down");
      },
    );
    await expect(s.runTask("once")).rejects.toThrow("llm down");
    const [task] = s.list();
    expect(task.enabled).toBe(true);
    expect(task.next_run_at).toBeGreaterThan(Date.now());
    expect(task.last_run_status).toContain("llm down");
  });
});
