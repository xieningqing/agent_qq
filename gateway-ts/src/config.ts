import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { Tier } from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = process.env.AGENT_QQ_ROOT || resolve(here, "..", "..");

export interface GroupPolicy {
  tier: Tier;
  tools?: string[];
  enabled?: boolean;
  trigger?: "mention" | "keyword" | "always";
  keywords?: string[];
  extra_prompt?: string;
  role?: string;
  model_id?: string;
  follow_up_seconds?: number;
  quiet_hours?: { start: string; end: string } | null;
  daily_token_budget?: number;
  command_trigger?: boolean;
}

export interface GroupRole {
  name: string;
  description?: string;
  identity?: string;
  style?: string;
  reply_length?: "short" | "normal" | "detailed";
  model_id?: string;
  skill_ids?: string[];
  tools?: string[];
  trigger?: "mention" | "keyword" | "always";
  keywords?: string[];
  follow_up_seconds?: number;
  quiet_hours?: { start: string; end: string } | null;
  daily_token_budget?: number;
}

export interface ChatBehaviorConfig {
  merge_window_ms: number;
  group_follow_up_seconds: number;
  progress_after_ms: number;
  progress_interval_ms: number;
  queue_max_pending: number;
  cancel_keywords: string[];
}

export interface ModelRouteConfig {
  candidates: string[];
  enabled?: boolean;
}

export interface ModelRoutingConfig {
  enabled: boolean;
  routes: {
    chat?: ModelRouteConfig;
    reasoning?: ModelRouteConfig;
    vision?: ModelRouteConfig;
    tools?: ModelRouteConfig;
    long_context?: ModelRouteConfig;
    memory_extract?: ModelRouteConfig;
  };
  fallback_to_default: boolean;
  classifier_enabled?: boolean;
}

export interface PriceMonitorConfig {
  id: string;
  title: string;
  url: string;
  target_price: number;
  currency?: string;
  interval_minutes?: number;
  enabled?: boolean;
  target_session?: string;
  created_by?: string;
  cooldown_minutes?: number;
}

/**
 * Per-person narrowing, keyed by QQ number.
 *
 * A denylist rather than the group policy's allowlist: owner and authorized
 * start out unrestricted, so "everything except these" cannot be expressed as
 * a list of allowed names without enumerating every tool that exists.
 */
export interface UserPolicy {
  disabled_tools?: string[];
}

export interface McpServerConfig {
  name: string;
  transport: "stdio" | "sse" | "http";
  endpoint?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  auth_ref?: string;
  allowed_tiers?: Tier[];
  group_visibility?: "private_reply" | "public";
  enabled?: boolean;
}

export interface ScheduledTaskConfig {
  name: string;
  schedule?: string;
  once_at?: number;
  target_session: string;
  prompt: string;
  enabled?: boolean;
  kind?: "reminder" | "ai" | "monitor";
  delivery?: "text" | "ai";
  owner_qq?: string;
  notify_on?: string;
  monitor_id?: string;
  max_retries?: number;
  retry_delay_seconds?: number;
}

export interface GatewayConfig {
  agent: {
    base_url: string;
    timeout_ms: number;
    auth_token: string;
    heartbeat?: { interval_seconds: number; failure_threshold: number };
  };
  onebot: { ws_port: number; ws_path: string; access_token: string };
  server: { http_port: number; host: string; auth_token: string };
  permission: {
    owner_qq: string[];
    whitelist: string[];
    base_tools: string[];
    /**
     * Tools switched off for every tier. A denylist rather than an allowlist
     * because owner/authorized default to "everything", and the tool set grows
     * at runtime (plugins, MCP servers) - an allowlist could not express
     * "all of them, except these".
     */
    disabled_tools: string[];
    group_policy: Record<string, GroupPolicy>;
    /** Per-QQ narrowing, applied on top of the global denylist. */
    user_policy: Record<string, UserPolicy>;
  };
  rate_limit: { window_seconds: number; max_requests: number };
  daily_token_budget: number;
  session_idle_timeout: { private_seconds: number; group_seconds: number };
  chat?: ChatBehaviorConfig;
  group_roles?: Record<string, GroupRole>;
  model_routing?: ModelRoutingConfig;
  price_monitors?: PriceMonitorConfig[];
  mcp_servers: McpServerConfig[];
  scheduled_tasks: ScheduledTaskConfig[];
  plugins_dir: string;
  nonebot?: {
    enabled: boolean;
    url: string;
    token: string;
  };
}

export function defaultConfig(): GatewayConfig {
  return {
    agent: {
      base_url: "http://127.0.0.1:8000",
      timeout_ms: 60000,
      auth_token: "",
      heartbeat: { interval_seconds: 5, failure_threshold: 3 },
    },
    onebot: { ws_port: 3001, ws_path: "/onebot", access_token: "" },
    server: { http_port: 8002, host: "127.0.0.1", auth_token: "" },
    permission: {
      owner_qq: [],
      whitelist: [],
      base_tools: ["get_weather", "get_time"],
      disabled_tools: [],
      group_policy: {},
      user_policy: {},
    },
    rate_limit: { window_seconds: 60, max_requests: 20 },
    daily_token_budget: 200000,
    session_idle_timeout: { private_seconds: 1800, group_seconds: 600 },
    chat: {
      merge_window_ms: 0,
      group_follow_up_seconds: 0,
      progress_after_ms: 8000,
      progress_interval_ms: 12000,
      queue_max_pending: 12,
      cancel_keywords: ["停止", "取消", "算了", "别查了", "stop", "cancel"],
    },
    group_roles: {},
    model_routing: { enabled: false, routes: {}, fallback_to_default: true },
    price_monitors: [],
    mcp_servers: [],
    scheduled_tasks: [],
    plugins_dir: "plugins",
    nonebot: { enabled: false, url: "http://127.0.0.1:8080", token: "" },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface MergeOptions {
  /**
   * Field names whose object value replaces the existing one instead of being
   * deep-merged into it.
   *
   * The admin page always submits these maps in full, so a deep merge could only
   * ever add or change entries - never remove one. Deleting a group policy or a
   * personal override silently kept the old entry, because the merge had no way
   * to express "this key is gone".
   *
   * Deliberately scoped to named fields: most sections are patched partially
   * (e.g. `onebot: { access_token }`), where replacing would wipe the rest of
   * the section. File loading passes no options, so a partially written file
   * still inherits defaults.
   */
  replaceFields?: ReadonlySet<string>;
}

/**
 * Recursive merge used for both file loading and the admin PUT handler.
 * A shallow spread here would silently drop sibling keys inside a section,
 * which previously erased base_tools and group_policy on a partial update.
 */
export function mergeConfig<T>(base: T, override: unknown, opts: MergeOptions = {}): T {
  if (!isPlainObject(override)) return base;
  const out: Record<string, unknown> = { ...(base as unknown as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined || value === null) continue;
    if (opts.replaceFields?.has(key)) {
      out[key] = value;
      continue;
    }
    const current = out[key];
    out[key] =
      isPlainObject(current) && isPlainObject(value)
        ? mergeConfig(current, value, opts)
        : value;
  }
  return out as unknown as T;
}

/** Config file is optional. Without one, every message lands in the public tier. */
export function loadConfig(path?: string): { config: GatewayConfig; source: string } {
  const target = path ?? resolve(repoRoot, "config", "gateway.yaml");
  if (!existsSync(target)) return { config: defaultConfig(), source: "defaults" };
  const parsed = parseYaml(expandEnv(readFileSync(target, "utf8"))) ?? {};
  const config = mergeConfig(defaultConfig(), parsed);
  if (config.nonebot?.enabled && !config.nonebot.token?.trim()) {
    throw new Error("nonebot.enabled 必须配置 nonebot.token（使用 GATEWAY_AUTH_TOKEN）");
  }
  if (config.server.auth_token === "replace-with-a-long-random-token") {
    throw new Error("请先把 deploy/.env 的 GATEWAY_AUTH_TOKEN 改为随机口令，不能保留示例值");
  }
  return { config, source: target };
}

function expandEnv(text: string): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) =>
    process.env[name] ?? "",
  );
}
