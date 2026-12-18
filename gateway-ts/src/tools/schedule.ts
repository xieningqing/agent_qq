import type { ScheduledTaskConfig } from "../config.js";
import { nextRun, validCron, type TaskState } from "../scheduler.js";
import type { ToolContext, ToolDefinition } from "../types.js";

export interface ScheduleOps {
  list(): TaskState[];
  add(task: ScheduledTaskConfig): Promise<void>;
  remove(name: string): Promise<boolean>;
}

const DAY_INDEX: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0,
};

const ACTION_ALIASES: Record<string, string> = {
  add: "add", create: "add", new: "add", "添加": "add", "创建": "add", "建立": "add", "新增": "add",
  list: "list", "查看": "list", "列表": "list",
  remove: "remove", delete: "remove", cancel: "remove", "删除": "remove", "取消": "remove",
};

function formatLocal(ms: number): string {
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

function taskSummary(task: TaskState): Record<string, unknown> {
  return {
    name: task.name,
    schedule: task.schedule,
    once: task.once === true,
    once_at: task.once_at ?? null,
    target_session: task.target_session,
    prompt: task.prompt,
    enabled: task.enabled,
    next_run_at: task.next_run_at,
    next_run: task.next_run_at ? formatLocal(task.next_run_at) : "",
    last_run_at: task.last_run_at,
    last_run_status: task.last_run_status,
  };
}

function defaultTarget(ctx: ToolContext): string {
  if (ctx.surface === "group" && ctx.group_id) return `group:${ctx.group_id}`;
  return `dm:${ctx.requester_qq}`;
}

function toHalfWidth(value: string): string {
  return value
    .replace(/[\uFF10-\uFF19]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/：/g, ":")
    .replace(/\s+/g, " ")
    .trim();
}

function parseClock(text: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2})(?:(?:[:点时])(\d{1,2})?分?)?整?$/.exec(text);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = match[2] === undefined ? 0 : Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/**
 * Accepts a five-field cron expression or a common Chinese time phrase such as
 * "每天9点", "每天早上8:30", "每周一9点", "工作日9点" or "每30分钟".
 */
export function normalizeSchedule(raw: string): string | null {
  const text = toHalfWidth(raw);
  if (validCron(text)) return text.replace(/\s+/g, " ");
  const compact = text.replace(/\s+/g, "");

  if (/^(每小时|每1小时|每个小时)(一次)?$/.test(compact)) return "0 * * * *";
  let match = /^每(\d+)小时(?:一次)?$/.exec(compact);
  if (match) {
    const count = Number(match[1]);
    return count >= 1 && count <= 23 ? `0 */${count} * * *` : null;
  }
  match = /^每(\d+)分钟(?:一次)?$/.exec(compact);
  if (match) {
    const count = Number(match[1]);
    if (count === 60) return "0 * * * *";
    return count >= 1 && count < 60 ? `*/${count} * * * *` : null;
  }

  let rest = compact;
  let dayField = "*";
  let weekdayField = "*";

  match = /^每(?:个)?月(\d{1,2})(?:号|日)/.exec(rest);
  if (match) {
    const day = Number(match[1]);
    if (day < 1 || day > 31) return null;
    dayField = String(day);
    rest = rest.slice(match[0].length);
  } else {
    match = /^(?:每个?)?工作日/.exec(rest);
    if (match) {
      weekdayField = "1-5";
      rest = rest.slice(match[0].length);
    } else {
      match = /^(?:每周|每星期|周|星期)([一二三四五六日天])(?:到|至|~|-)(?:周|星期)?([一二三四五六日天])/.exec(rest);
      if (match) {
        const start = DAY_INDEX[match[1]];
        const end = DAY_INDEX[match[2]];
        if (start <= end) {
          weekdayField = `${start}-${end}`;
        } else {
          const days: number[] = [];
          for (let day = start; day <= 6; day++) days.push(day);
          for (let day = 0; day <= end; day++) days.push(day);
          weekdayField = days.join(",");
        }
        rest = rest.slice(match[0].length);
      } else {
        match = /^(?:每个?|每)?(?:周|星期)([一二三四五六日天])/.exec(rest);
        if (match) {
          weekdayField = String(DAY_INDEX[match[1]]);
          rest = rest.slice(match[0].length);
        } else {
          match = /^(?:每天|每日)/.exec(rest);
          if (match) rest = rest.slice(match[0].length);
          else return null;
        }
      }
    }
  }

  const periodMatch = /^(凌晨|早上|上午|中午|下午|傍晚|晚上)/.exec(rest);
  const period = periodMatch ? periodMatch[1] : "";
  const clock = parseClock(period ? rest.slice(period.length) : rest);
  if (!clock) return null;
  let hour = clock.hour;
  if (["下午", "傍晚", "晚上"].includes(period) && hour < 12) hour += 12;
  if (period === "中午" && hour >= 1 && hour < 11) hour += 12;
  if (period === "凌晨" && hour === 12) hour = 0;
  if (hour > 23) return null;
  return `${clock.minute} ${hour} ${dayField} * ${weekdayField}`;
}

/**
 * Parses a one-off reminder time. Supports relative durations ("3小时后"),
 * Chinese day phrases ("明天9点", "明晚8点") and absolute dates
 * ("2026-12-16 15:00"). Returns epoch milliseconds or null.
 */
export function parseOneOffTime(raw: string, now: Date = new Date()): number | null {
  let text = toHalfWidth(raw);
  text = text
    .replace(/^明早/, "明天早上")
    .replace(/^明晚/, "明天晚上")
    .replace(/^今早/, "今天早上")
    .replace(/^今晚/, "今天晚上");
  const compact = text.replace(/\s+/g, "");

  let match = /^(\d+)(分钟|小时|天)后$/.exec(compact);
  if (match) {
    const count = Number(match[1]);
    if (count <= 0) return null;
    const unit = match[2];
    const step = unit === "分钟" ? 60_000 : unit === "小时" ? 3_600_000 : 86_400_000;
    return now.getTime() + count * step;
  }

  match = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T]?(\d{1,2})(?::|点|时)(\d{1,2})?分?)?$/.exec(text);
  if (match) {
    const hour = match[4] !== undefined ? Number(match[4]) : 0;
    const minute = match[5] !== undefined ? Number(match[5]) : 0;
    const date = new Date(
      Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour, minute, 0, 0,
    );
    return Number.isNaN(date.getTime()) ? null : date.getTime();
  }

  match = /^(今天|明天|后天)(凌晨|早上|上午|中午|下午|傍晚|晚上)?(.+)$/.exec(compact);
  if (!match) return null;
  const offset = match[1] === "今天" ? 0 : match[1] === "明天" ? 1 : 2;
  const period = match[2] || "";
  const clock = parseClock(match[3]);
  if (!clock) return null;
  let hour = clock.hour;
  if (["下午", "傍晚", "晚上"].includes(period) && hour < 12) hour += 12;
  if (period === "中午" && hour >= 1 && hour < 11) hour += 12;
  if (period === "凌晨" && hour === 12) hour = 0;
  if (hour > 23) return null;
  return new Date(
    now.getFullYear(), now.getMonth(), now.getDate() + offset, hour, clock.minute, 0, 0,
  ).getTime();
}

function autoTaskName(prompt: string, existing: TaskState[]): string {
  const base = prompt
    .replace(/\s+/g, " ")
    .replace(/[，。,.!?！？:：;；"'“”‘’]/g, "")
    .slice(0, 16)
    .trim() || "定时任务";
  const names = new Set(existing.map(task => task.name));
  if (!names.has(base)) return base;
  for (let index = 2; index < 1000; index++) {
    const candidate = `${base}-${index}`;
    if (!names.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export function createScheduleTool(ops: ScheduleOps): ToolDefinition {
  return {
    name: "schedule_task",
    description:
      "创建、查看或删除定时任务和一次性提醒（按服务器本地时间，仅主人和授权用户可用）。重复任务传 schedule（五段 cron 或“每天9点”等）；一次性提醒传 at（“明天9点”“3小时后”“2026-12-16 15:00”）。创建用 action=add，查看用 list，删除用 remove。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add", "list", "remove"],
          description: "add 创建任务，list 查看任务，remove 删除任务",
        },
        name: { type: "string", description: "任务名称；remove 必填；add 时留空会自动生成" },
        schedule: {
          type: "string",
          description: "五段 cron（分 时 日 月 周）或时间表达，如“每天9点”“每周一9点”；本地时间",
        },
        at: {
          type: "string",
          description: "一次性提醒时间，如“明天9点”“3小时后”“明晚8点”“2026-12-16 15:00”；与 schedule 二选一",
        },
        prompt: { type: "string", description: "到点后交给机器人执行的内容；add 必填" },
        target: {
          type: "string",
          description: "发送目标 dm:{QQ} 或 group:{群号}；留空则使用当前私聊或群聊",
        },
        enabled: { type: "boolean", description: "是否启用，默认 true" },
        kind: { type: "string", enum: ["ai", "reminder"], description: "reminder 表示到点直接发送固定提醒内容，不调用模型；ai 表示交给机器人执行" },
      },
      required: ["action"],
    },
    tiers: ["owner", "authorized"],
    source: "builtin",
    available: true,
    async handler(args, ctx) {
      const rawAction = String(args.action ?? "").trim().toLowerCase();
      const action = ACTION_ALIASES[rawAction] ?? rawAction;
      if (action === "list") {
        return { tasks: ops.list().map(taskSummary) };
      }

      const nameValue = args.name ?? args.task_name ?? args.title;
      const name = String(nameValue ?? "").trim();

      if (action === "remove") {
        if (!name) throw new Error("删除任务需要提供任务名称 name");
        if (!(await ops.remove(name))) {
          throw new Error(`没有找到名为「${name}」的定时任务`);
        }
        return { ok: true, removed: name };
      }
      if (action !== "add") {
        throw new Error("action 只能是 add、list 或 remove");
      }

      const rawAt = args.at ?? args.once_at ?? args.when;
      let onceAt: number | null = null;
      let schedule = "";
      if (rawAt !== undefined && String(rawAt).trim() !== "") {
        onceAt = parseOneOffTime(String(rawAt));
        if (onceAt === null) {
          throw new Error("无法识别一次性时间 at；可用“明天9点”“3小时后”“2026-12-16 15:00”等格式");
        }
      } else {
        schedule = normalizeSchedule(String(args.schedule ?? args.cron ?? args.time ?? "")) || "";
        if (!schedule) {
          throw new Error("无法识别时间；请用五段 cron（如每天 9:00 是 `0 9 * * *`）、“每天9点”，或一次性时间 at（如“明天9点”）");
        }
      }
      const promptValue = args.prompt ?? args.content ?? args.message ?? args.task;
      const prompt = String(promptValue ?? "").trim();
      if (!prompt) throw new Error("缺少任务内容 prompt（到点后要执行什么）");

      const current = defaultTarget(ctx);
      const targetValue = args.target ?? args.target_session ?? args.session;
      const target = String(targetValue ?? "").trim() || current;
      if (!/^(dm|group):.+$/.test(target)) {
        throw new Error("target 必须是 dm:{QQ} 或 group:{群号}");
      }
      if (target !== current && ctx.tier !== "owner") {
        throw new Error("只有主人可以把任务发送到其他会话；请省略 target 使用当前会话");
      }
      const existing = ops.list();
      if (existing.length >= 50) {
        throw new Error("定时任务数量已达上限 50 个，请先删除不需要的任务");
      }
      if (onceAt !== null && onceAt <= Date.now()) {
        throw new Error("提醒时间已经过去，请换一个将来的时间");
      }
      const finalName = name || autoTaskName(prompt, existing);
      if (existing.some(task => task.name === finalName)) {
        throw new Error(`已存在同名任务「${finalName}」，请换一个名称或先删除旧任务`);
      }

      const task: ScheduledTaskConfig = {
        name: finalName,
        ...(onceAt !== null ? { once_at: onceAt } : { schedule }),
        target_session: target,
        prompt,
        enabled: args.enabled !== false,
        ...(args.kind === "reminder" ? { kind: "reminder" as const, delivery: "text" as const } : {}),
      };
      await ops.add(task);
      const next = onceAt !== null ? onceAt : nextRun(schedule, new Date());
      const when = next ? formatLocal(next) : "";
      return {
        ok: true,
        task: { ...task, next_run_at: next, next_run: when },
        message: onceAt !== null
          ? `已创建一次性提醒「${finalName}」，将于：${when}`
          : (next
            ? `已创建定时任务「${finalName}」，下次执行：${when}`
            : `已创建定时任务「${finalName}」`),
      };
    },
  };
}
