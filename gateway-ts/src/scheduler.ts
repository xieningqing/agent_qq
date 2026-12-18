import { log } from "./logger.js";
import { RuntimeState } from "./state.js";
import type { Pipeline } from "./pipeline.js";
import type { ScheduledTaskConfig } from "./config.js";

export interface TaskHistoryEntry {
  at: number;
  status: string;
  ok: boolean;
  detail?: string;
}

export interface TaskState {
  name: string;
  schedule: string;
  once?: boolean;
  once_at?: number | null;
  target_session: string;
  prompt: string;
  enabled: boolean;
  last_run_at: number | null;
  last_run_status: string | null;
  next_run_at: number | null;
  kind?: "reminder" | "ai" | "monitor";
  delivery?: "text" | "ai";
  owner_qq?: string;
  notify_on?: string;
  monitor_id?: string;
  retry_count?: number;
  max_retries?: number;
  retry_delay_seconds?: number;
  history?: TaskHistoryEntry[];
  last_error?: string;
  outcome?: string;
}

type Runner = (targetSession: string, prompt: string) => Promise<string>;

export function validCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  const limits = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  return fields.length === 5 && fields.every((field, index) => field.split(",").every(part => {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match || (match[2] !== undefined && Number(match[2]) < 1)) return false;
    if (match[1] === "*") return true;
    const [low, high = low] = match[1].split("-").map(Number);
    return low >= limits[index][0] && high <= limits[index][1] && high >= low;
  }));
}

/**
 * Minimal five-field cron scheduler (minute hour day month weekday).
 * Supports *, lists (1,2), ranges (1-5), and steps (every N).
 * Local time, which is what a personal assistant's schedule means in practice.
 */
function matchesField(field: string, value: number, min: number, max: number): boolean {
  if (field === "*") return true;
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isFinite(step) || step <= 0) continue;
    let low = min;
    let high = max;
    if (rangePart !== "*") {
      const bounds = rangePart.split("-").map(Number);
      if (bounds.some((b) => !Number.isFinite(b))) continue;
      low = bounds[0];
      high = bounds.length > 1 ? bounds[1] : bounds[0];
    }
    if (value < low || value > high) continue;
    if ((value - low) % step === 0) return true;
  }
  return false;
}

export function cronMatches(expr: string, when: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minute, hour, day, month, weekday] = fields;
  return (
    matchesField(minute, when.getMinutes(), 0, 59) &&
    matchesField(hour, when.getHours(), 0, 23) &&
    matchesField(day, when.getDate(), 1, 31) &&
    matchesField(month, when.getMonth() + 1, 1, 12) &&
    matchesField(weekday, when.getDay(), 0, 6)
  );
}

export function nextRun(expr: string, from: Date): number | null {
  if (!validCron(expr)) return null;
  const probe = new Date(from.getTime());
  probe.setSeconds(0, 0);
  probe.setMinutes(probe.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(expr, probe)) return probe.getTime();
    probe.setMinutes(probe.getMinutes() + 1);
  }
  return null;
}

export class Scheduler {
  private tasks = new Map<string, TaskState>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = new Set<string>();
  private attemptedMinute = "";
  private attemptedThisMinute = new Set<string>();

  private readonly state?: RuntimeState;

  constructor(
    configs: ScheduledTaskConfig[],
    private readonly run: Runner,
    private readonly onTaskFinished?: (task: TaskState) => void,
    state?: RuntimeState,
  ) {
    this.state = state;
    this.update(configs);
  }

  update(configs: ScheduledTaskConfig[]): void {
    const next = new Map<string, TaskState>();
    for (const cfg of configs) {
      const onceAt = typeof cfg.once_at === "number" && Number.isFinite(cfg.once_at)
        ? cfg.once_at
        : null;
      const schedule = cfg.schedule || "";
      if (onceAt === null && !validCron(schedule)) {
        throw new Error(`任务 ${cfg.name} 的 cron 表达式无效`);
      }
      const previous = this.tasks.get(cfg.name);
      const expired = onceAt !== null && onceAt <= Date.now();
      next.set(cfg.name, {
        name: cfg.name,
        schedule,
        once: onceAt !== null,
        once_at: onceAt,
        target_session: cfg.target_session,
        prompt: cfg.prompt,
        enabled: !expired && (cfg.enabled ?? true),
        last_run_at: previous?.last_run_at ?? null,
        last_run_status: previous?.last_run_status ?? null,
        next_run_at: onceAt !== null ? (expired ? null : onceAt) : nextRun(schedule, new Date()),
        kind: cfg.kind ?? "ai",
        delivery: cfg.delivery ?? (cfg.kind === "reminder" ? "text" : "ai"),
        owner_qq: cfg.owner_qq,
        notify_on: cfg.notify_on,
        monitor_id: cfg.monitor_id,
        max_retries: cfg.max_retries ?? 2,
        retry_delay_seconds: cfg.retry_delay_seconds ?? 60,
        history: previous?.history ?? this.state?.taskHistory(cfg.name) ?? [],
        last_error: previous?.last_error,
        outcome: previous?.outcome,
      });
    }
    this.tasks = next;
  }

  list(): TaskState[] {
    for (const task of this.tasks.values()) {
      if (!task.history || !task.history.length) {
        task.history = this.state?.taskHistory(task.name) ?? [];
      }
    }
    return [...this.tasks.values()];
  }

  start(): void {
    if (this.timer) return;
    // Tick every 20s and de-duplicate by minute, so a task still fires exactly
    // once even if a tick is late.
    this.timer = setInterval(() => void this.tick(), 20000);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    const now = new Date();
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (this.attemptedMinute !== minuteKey) {
      this.attemptedMinute = minuteKey;
      this.attemptedThisMinute.clear();
    }
    for (const task of this.tasks.values()) {
      if (!task.enabled || task.next_run_at === null) continue;
      if (now.getTime() < task.next_run_at) continue;
      const key = `${task.name}@${minuteKey}`;
      if (this.attemptedThisMinute.has(key)) continue;
      if (this.running.has(task.name)) continue;
      this.attemptedThisMinute.add(key);
      try {
        await this.runTask(task.name);
      } catch (err) {
        log.error("scheduled task failed", { task: task.name, error: String(err) });
      }
    }
  }

  /** Runs a task immediately, used by the admin API and by manual retries. */
  async runTask(name: string, opts?: { manual?: boolean }): Promise<string> {
    const task = this.tasks.get(name);
    if (!task) throw new Error(`unknown task: ${name}`);
    if (this.running.has(name)) throw new Error(`task already running: ${name}`);
    this.running.add(name);
    const started = Date.now();
    try {
      const status = await this.run(task.target_session, task.prompt);
      const ok = !/^error\b/i.test(status || "");
      if (!ok) throw new Error(status || "task returned error");
      task.last_run_at = Date.now();
      task.last_run_status = status.slice(0, 200);
      task.last_error = "";
      this.finishRun(task, true, opts?.manual ?? false);
      this.recordHistory(task, { at: task.last_run_at, status: task.last_run_status, ok: true });
      log.info("scheduled task ran", { task: name, status: task.last_run_status });
      return status;
    } catch (err) {
      task.last_run_at = Date.now();
      task.last_run_status = `error: ${String(err)}`.slice(0, 200);
      task.last_error = String(err).slice(0, 300);
      this.recordHistory(task, { at: task.last_run_at, status: task.last_run_status, ok: false, detail: String(err) });
      this.finishRun(task, false, opts?.manual ?? false);
      throw err;
    } finally {
      this.running.delete(name);
    }
  }

  private recordHistory(task: TaskState, entry: TaskHistoryEntry): void {
    task.history ??= [];
    task.history.push(entry);
    if (task.history.length > 80) task.history.splice(0, task.history.length - 80);
    this.state?.addTaskHistory(task.name, entry);
  }

  private finishRun(task: TaskState, ok: boolean, manual = false): void {
    if (task.once) {
      if (ok) {
        task.enabled = false;
        task.next_run_at = null;
        this.onTaskFinished?.(task);
        return;
      }
      task.retry_count = (task.retry_count ?? 0) + 1;
      const maxRetries = task.max_retries ?? 2;
      if (manual || task.retry_count > maxRetries) {
        task.enabled = false;
        task.next_run_at = null;
      } else {
        task.next_run_at = Date.now() + Math.max(5, task.retry_delay_seconds ?? 60) * 1000;
      }
      return;
    }
    if (!ok) {
      // Keep normal cron tasks alive; the next scheduled run is the retry.
      task.next_run_at = nextRun(task.schedule, new Date());
      return;
    }
    task.retry_count = 0;
    task.next_run_at = nextRun(task.schedule, new Date());
  }
}
