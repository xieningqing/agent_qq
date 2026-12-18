import { describe, expect, it } from "vitest";
import type { ScheduledTaskConfig } from "../src/config.js";
import type { TaskState } from "../src/scheduler.js";
import { createScheduleTool, normalizeSchedule, parseOneOffTime } from "../src/tools/schedule.js";
import type { ToolContext } from "../src/types.js";

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    session_key: "dm:42",
    surface: "private",
    requester_qq: "42",
    tier: "owner",
    allowed_tools: null,
    group_id: null,
    message_id: "m1",
    request_id: "r1",
    ...overrides,
  };
}

function makeTool(initial: ScheduledTaskConfig[] = []) {
  const tasks: TaskState[] = initial.map(task => ({
    ...task,
    enabled: task.enabled !== false,
    last_run_at: null,
    last_run_status: null,
    next_run_at: null,
  }));
  const added: ScheduledTaskConfig[] = [];
  const tool = createScheduleTool({
    list: () => tasks,
    add: async task => {
      added.push(task);
      tasks.push({
        ...task,
        schedule: task.schedule || "",
        once: task.once_at !== undefined,
        once_at: task.once_at ?? null,
        enabled: task.enabled !== false,
        last_run_at: null,
        last_run_status: null,
        next_run_at: null,
      });
    },
    remove: async name => {
      const index = tasks.findIndex(task => task.name === name);
      if (index < 0) return false;
      tasks.splice(index, 1);
      return true;
    },
  });
  return { tool, tasks, added };
}

describe("schedule_task tool", () => {
  it("creates a task for the current private chat by default", async () => {
    const { tool, added } = makeTool();
    const result = await tool.handler(
      { action: "add", name: "喝水提醒", schedule: "0 9 * * *", prompt: "提醒我喝水" },
      context(),
    ) as any;
    expect(result.ok).toBe(true);
    expect(result.task.target_session).toBe("dm:42");
    expect(result.task.next_run).toBeTruthy();
    expect(added).toEqual([{
      name: "喝水提醒",
      schedule: "0 9 * * *",
      target_session: "dm:42",
      prompt: "提醒我喝水",
      enabled: true,
    }]);
  });

  it("defaults group tasks to the current group", async () => {
    const { tool } = makeTool();
    const result = await tool.handler(
      { action: "add", name: "早报", schedule: "30 8 * * 1-5", prompt: "总结今天的新闻" },
      context({ session_key: "group:900", surface: "group", group_id: "900", requester_qq: "42" }),
    ) as any;
    expect(result.task.target_session).toBe("group:900");
  });

  it("rejects invalid cron, duplicate names, and cross-target requests from non-owners", async () => {
    const { tool } = makeTool([{
      name: "已有任务",
      schedule: "0 9 * * *",
      target_session: "dm:42",
      prompt: "x",
      enabled: true,
    }]);
    await expect(tool.handler(
      { action: "add", name: "坏表达式", schedule: "9 0 * *", prompt: "x" },
      context(),
    )).rejects.toThrow("cron");
    await expect(tool.handler(
      { action: "add", name: "已有任务", schedule: "0 9 * * *", prompt: "x" },
      context(),
    )).rejects.toThrow("同名任务");
    await expect(tool.handler(
      { action: "add", name: "发到别处", schedule: "0 9 * * *", prompt: "x", target: "group:123" },
      context({ tier: "authorized" }),
    )).rejects.toThrow("只有主人");
  });

  it("lists and removes tasks", async () => {
    const { tool, tasks } = makeTool([{
      name: "提醒",
      schedule: "0 9 * * *",
      target_session: "dm:42",
      prompt: "喝水",
      enabled: true,
    }]);
    const list = await tool.handler({ action: "list" }, context()) as any;
    expect(list.tasks).toHaveLength(1);
    expect(list.tasks[0].name).toBe("提醒");
    const removed = await tool.handler({ action: "remove", name: "提醒" }, context()) as any;
    expect(removed.ok).toBe(true);
    expect(tasks).toHaveLength(0);
    await expect(tool.handler({ action: "remove", name: "提醒" }, context())).rejects.toThrow("没有找到");
  });

  it("accepts Chinese time expressions and standard cron", () => {
    expect(normalizeSchedule("每天9点")).toBe("0 9 * * *");
    expect(normalizeSchedule("每天早上8:30")).toBe("30 8 * * *");
    expect(normalizeSchedule("每周一9点")).toBe("0 9 * * 1");
    expect(normalizeSchedule("工作日早上9点")).toBe("0 9 * * 1-5");
    expect(normalizeSchedule("每30分钟")).toBe("*/30 * * * *");
    expect(normalizeSchedule("晚上8点")).toBeNull();
    expect(normalizeSchedule("0 9 * * *")).toBe("0 9 * * *");
  });

  it("generates a task name when the model omits it", async () => {
    const { tool, added } = makeTool();
    const result = await tool.handler(
      { action: "add", schedule: "每天9点", prompt: "告诉用户佛山天气" },
      context(),
    ) as any;
    expect(result.ok).toBe(true);
    expect(result.task.schedule).toBe("0 9 * * *");
    expect(result.task.name).toBe("告诉用户佛山天气");
    expect(added[0].target_session).toBe("dm:42");
  });

  it("parses one-off reminder times", () => {
    const now = new Date(2026, 11, 15, 10, 0, 0);
    expect(parseOneOffTime("3小时后", now)).toBe(now.getTime() + 3 * 3600_000);
    expect(parseOneOffTime("明天9点", now)).toBe(new Date(2026, 11, 16, 9, 0, 0).getTime());
    expect(parseOneOffTime("明晚8点", now)).toBe(new Date(2026, 11, 16, 20, 0, 0).getTime());
    expect(parseOneOffTime("2026-12-20 15:30", now)).toBe(new Date(2026, 11, 20, 15, 30, 0).getTime());
    expect(parseOneOffTime("不是时间", now)).toBeNull();
  });

  it("creates a one-off reminder when at is provided", async () => {
    const { tool, added } = makeTool();
    const result = await tool.handler(
      { action: "add", at: "1小时后", prompt: "提醒我喝水" },
      context(),
    ) as any;
    expect(result.ok).toBe(true);
    expect(result.message).toContain("一次性提醒");
    expect(added[0].once_at).toBeGreaterThan(Date.now());
    expect(added[0].schedule).toBeUndefined();
  });

  it("rejects past reminder times and the 50-task cap", async () => {
    const { tool } = makeTool();
    await expect(tool.handler(
      { action: "add", at: "2020-01-01 10:00", prompt: "过期提醒" },
      context(),
    )).rejects.toThrow("已经过去");

    const many = Array.from({ length: 50 }, (_, index) => ({
      name: `任务${index}`,
      schedule: "0 9 * * *",
      target_session: "dm:42",
      prompt: "x",
      enabled: true,
    }));
    const full = makeTool(many);
    await expect(full.tool.handler(
      { action: "add", schedule: "0 9 * * *", prompt: "再来一个" },
      context(),
    )).rejects.toThrow("上限");
  });
});
