import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { repoRoot } from "./config.js";

export interface ModelUsage {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  failed: number;
  duration_ms: number;
}

export interface MeterUsage {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  failed: number;
  duration_ms: number;
  models?: Record<string, ModelUsage>;
}

export interface TaskHistoryEntry {
  at: number;
  status: string;
  ok: boolean;
  detail?: string;
}

export interface MonitorRuntimeState {
  last_checked_at?: number;
  last_price?: number;
  last_error?: string;
  armed?: boolean;
  last_notified_at?: number;
  last_notified_price?: number;
  pending_notify?: boolean;
  pending_since?: number;
}

type Data = {
  version: 1;
  usage: Record<string, Record<string, MeterUsage>>;
  task_history: Record<string, TaskHistoryEntry[]>;
  monitor_state: Record<string, MonitorRuntimeState>;
  monitor_history: Record<string, Array<Record<string, unknown>>>;
};

function emptyData(): Data {
  return { version: 1, usage: {}, task_history: {}, monitor_state: {}, monitor_history: {} };
}

function localDay(at = new Date()): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, "0");
  const d = String(at.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function currentLocalDay(at = new Date()): string {
  return localDay(at);
}

function mergeUsage(target: MeterUsage, source: Partial<MeterUsage>): void {
  target.requests += Number(source.requests) || 0;
  target.input_tokens += Number(source.input_tokens) || 0;
  target.output_tokens += Number(source.output_tokens) || 0;
  target.failed += Number(source.failed) || 0;
  target.duration_ms += Number(source.duration_ms) || 0;
  if (source.models && typeof source.models === "object") {
    target.models ??= {};
    for (const [key, value] of Object.entries(source.models)) {
      const item = target.models[key] ?? {
        requests: 0,
        input_tokens: 0,
        output_tokens: 0,
        failed: 0,
        duration_ms: 0,
      };
      item.requests += Number(value.requests) || 0;
      item.input_tokens += Number(value.input_tokens) || 0;
      item.output_tokens += Number(value.output_tokens) || 0;
      item.failed += Number(value.failed) || 0;
      item.duration_ms += Number(value.duration_ms) || 0;
      target.models[key] = item;
    }
  }
}

/**
 * Small JSON-backed runtime state. Keeps token usage and task/monitor history
 * outside the YAML config so configuration saves cannot erase them and a
 * restart does not reset the daily quota.
 */
export class RuntimeState {
  private data: Data;
  private readonly path: string | null;

  constructor(path?: string) {
    const configured = path ?? process.env.GATEWAY_STATE_PATH ?? resolve(repoRoot, "data", "gateway-state.json");
    this.path = configured === ":memory:" ? null : configured;
    this.data = emptyData();
    this.load();
  }

  private load(): void {
    if (!this.path || !existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<Data>;
      if (parsed && typeof parsed === "object") {
        this.data = {
          version: 1,
          usage: parsed.usage && typeof parsed.usage === "object" ? parsed.usage : {},
          task_history: parsed.task_history && typeof parsed.task_history === "object" ? parsed.task_history : {},
          monitor_state: parsed.monitor_state && typeof parsed.monitor_state === "object" ? parsed.monitor_state : {},
          monitor_history: parsed.monitor_history && typeof parsed.monitor_history === "object" ? parsed.monitor_history : {},
        };
      }
    } catch {
      this.data = emptyData();
    }
  }

  private persist(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.data), "utf8");
      renameSync(tmp, this.path);
    } catch {
      try { writeFileSync(tmp, ""); } catch { /* ignore cleanup */ }
      // Keep the in-memory value usable even if the disk temporarily fails.
    }
  }

  usageDay(day = localDay()): Record<string, MeterUsage> {
    return this.data.usage[day] ?? {};
  }

  usageForMeter(meter: string, day = localDay()): MeterUsage {
    return this.usageDay(day)[meter] ?? {
      requests: 0, input_tokens: 0, output_tokens: 0, failed: 0, duration_ms: 0, models: {},
    };
  }

  recordUsage(
    meter: string,
    patch: {
      input_tokens?: number;
      output_tokens?: number;
      tokens?: number;
      failed?: boolean;
      requests?: number;
      duration_ms?: number;
      model?: string;
    },
    day = localDay(),
  ): void {
    this.data.usage[day] ??= {};
    const bucket = this.data.usage[day][meter] ?? {
      requests: 0, input_tokens: 0, output_tokens: 0, failed: 0, duration_ms: 0, models: {},
    };
    const input = Math.max(0, Math.trunc(Number(patch.input_tokens) || 0));
    const output = Math.max(0, Math.trunc(Number(patch.output_tokens) || 0));
    const tokens = input + output > 0 ? input + output : Math.max(0, Math.trunc(Number(patch.tokens) || 0));
    const requests = Math.max(0, Math.trunc(Number(patch.requests) || 0));
    bucket.requests += requests || (tokens > 0 || patch.failed ? 1 : 0);
    bucket.input_tokens += input;
    bucket.output_tokens += output;
    if (patch.failed) bucket.failed += 1;
    bucket.duration_ms += Math.max(0, Math.trunc(Number(patch.duration_ms) || 0));
    if (patch.model) {
      bucket.models ??= {};
      const item = bucket.models[patch.model] ?? {
        requests: 0, input_tokens: 0, output_tokens: 0, failed: 0, duration_ms: 0,
      };
      item.requests += 1;
      item.input_tokens += input;
      item.output_tokens += output;
      if (patch.failed) item.failed += 1;
      item.duration_ms += Math.max(0, Math.trunc(Number(patch.duration_ms) || 0));
      bucket.models[patch.model] = item;
    }
    this.data.usage[day][meter] = bucket;
    this.pruneUsage();
    this.persist();
  }

  addUsageImport(day: string, usage: Record<string, MeterUsage>): void {
    this.data.usage[day] ??= {};
    for (const [meter, value] of Object.entries(usage)) {
      this.data.usage[day][meter] ??= {
        requests: 0, input_tokens: 0, output_tokens: 0, failed: 0, duration_ms: 0, models: {},
      };
      mergeUsage(this.data.usage[day][meter], value);
    }
    this.persist();
  }

  private pruneUsage(): void {
    const days = Object.keys(this.data.usage).sort();
    while (days.length > 60) {
      const old = days.shift();
      if (old) delete this.data.usage[old];
    }
  }

  usageSnapshot(days = 14): {
    today: string;
    days: Record<string, Record<string, MeterUsage>>;
    totals: Record<string, MeterUsage>;
  } {
    const today = localDay();
    const allDays = Object.keys(this.data.usage).sort().slice(-Math.max(1, days));
    const result: Record<string, Record<string, MeterUsage>> = {};
    const totals: Record<string, MeterUsage> = {};
    for (const day of allDays) {
      result[day] = this.data.usage[day];
      for (const [meter, item] of Object.entries(this.data.usage[day])) {
        totals[meter] ??= {
          requests: 0, input_tokens: 0, output_tokens: 0, failed: 0, duration_ms: 0, models: {},
        };
        mergeUsage(totals[meter], item);
      }
    }
    return { today, days: result, totals };
  }

  taskHistory(name: string): TaskHistoryEntry[] {
    return this.data.task_history[name] ?? [];
  }

  addTaskHistory(name: string, entry: TaskHistoryEntry): void {
    const list = this.data.task_history[name] ?? [];
    list.push(entry);
    if (list.length > 80) list.splice(0, list.length - 80);
    this.data.task_history[name] = list;
    this.persist();
  }

  allTaskHistory(): Record<string, TaskHistoryEntry[]> {
    return this.data.task_history;
  }

  monitorState(id: string): MonitorRuntimeState {
    return this.data.monitor_state[id] ?? {};
  }

  setMonitorState(id: string, patch: MonitorRuntimeState): void {
    this.data.monitor_state[id] = { ...this.monitorState(id), ...patch };
    this.persist();
  }

  monitorHistory(id: string): Array<Record<string, unknown>> {
    return this.data.monitor_history[id] ?? [];
  }

  addMonitorHistory(id: string, entry: Record<string, unknown>): void {
    const list = this.data.monitor_history[id] ?? [];
    list.push({ at: Date.now(), ...entry });
    if (list.length > 80) list.splice(0, list.length - 80);
    this.data.monitor_history[id] = list;
    this.persist();
  }
}
