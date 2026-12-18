import { z } from "zod";
import type { GatewayConfig } from "./config.js";
import { validCron } from "./scheduler.js";

/**
 * Validation for config patches. A typo like tier:"authorised" would otherwise
 * be accepted and silently downgrade a group to public.
 */
const tier = z.enum(["owner", "authorized", "public"]);

const groupPolicy = z.object({
  tier: z.enum(["authorized", "public"]),
  tools: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  trigger: z.enum(["mention", "keyword", "always"]).optional(),
  keywords: z.array(z.string()).optional(),
  extra_prompt: z.string().max(2000).optional(),
  role: z.string().optional(),
  model_id: z.string().optional(),
  follow_up_seconds: z.number().int().min(0).max(3600).optional(),
  quiet_hours: z.object({ start: z.string(), end: z.string() }).nullable().optional(),
  daily_token_budget: z.number().int().positive().optional(),
  command_trigger: z.boolean().optional(),
});

const quietHours = z.object({ start: z.string(), end: z.string() }).nullable().optional();
const groupRole = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  identity: z.string().max(2000).optional(),
  style: z.string().max(2000).optional(),
  reply_length: z.enum(["short", "normal", "detailed"]).optional(),
  model_id: z.string().optional(),
  skill_ids: z.array(z.string()).optional(),
  tools: z.array(z.string()).optional(),
  trigger: z.enum(["mention", "keyword", "always"]).optional(),
  keywords: z.array(z.string()).optional(),
  follow_up_seconds: z.number().int().min(0).max(3600).optional(),
  quiet_hours: quietHours,
  daily_token_budget: z.number().int().positive().optional(),
});

const modelRoute = z.object({
  candidates: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
});

const priceMonitor = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(200),
  url: z.string().url(),
  target_price: z.number().positive(),
  currency: z.string().max(10).optional(),
  interval_minutes: z.number().int().min(1).max(10080).optional(),
  enabled: z.boolean().optional(),
  target_session: z.string().regex(/^(dm|group):.+$/).optional(),
  created_by: z.string().optional(),
  cooldown_minutes: z.number().int().min(0).max(43200).optional(),
});

const userPolicy = z.object({
  disabled_tools: z.array(z.string()).optional(),
}).strict();

const mcpServer = z.object({
  name: z.string().min(1),
  transport: z.enum(["stdio", "sse", "http"]),
  // Either an explicit command+args, or a node script endpoint. args carries
  // the filesystem sandbox root for stdio servers, so dropping it here would
  // silently widen what the server may touch.
  endpoint: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  auth_ref: z.string().optional(),
  allowed_tiers: z.array(tier).optional(),
  group_visibility: z.enum(["private_reply", "public"]).optional(),
  enabled: z.boolean().optional(),
});

const scheduledTask = z.object({
  name: z.string().min(1),
  schedule: z.string().optional(),
  once_at: z.number().int().positive().optional(),
  target_session: z.string().regex(/^(dm|group):.+$/, "必须是 dm:{id} 或 group:{id}"),
  prompt: z.string().min(1),
  enabled: z.boolean().optional(),
  kind: z.enum(["reminder", "ai", "monitor"]).optional(),
  delivery: z.enum(["text", "ai"]).optional(),
  owner_qq: z.string().optional(),
  notify_on: z.string().optional(),
  monitor_id: z.string().optional(),
  max_retries: z.number().int().min(0).max(10).optional(),
  retry_delay_seconds: z.number().int().min(0).max(86400).optional(),
}).refine(
  task => task.once_at !== undefined || (typeof task.schedule === "string" && validCron(task.schedule)),
  { message: "需要有效的五段 cron 表达式或一次性执行时间 once_at", path: ["schedule"] },
);

const agentHeartbeat = z.object({
  interval_seconds: z.number().int().positive().optional(),
  failure_threshold: z.number().int().positive().optional(),
});

export const patchSchema = z
  .object({
    agent: z
      .object({ base_url: z.string().url().optional(), timeout_ms: z.number().int().positive().optional() })
      .extend({ heartbeat: agentHeartbeat.optional() })
      .partial()
      .optional(),
    onebot: z
      .object({
        ws_port: z.number().int().min(1).max(65535).optional(),
        ws_path: z.string().optional(),
        access_token: z.string().optional(),
      })
      .partial()
      .optional(),
    server: z
      .object({
        http_port: z.number().int().min(1).max(65535).optional(),
        host: z.string().optional(),
      })
      .partial()
      .optional(),
    permission: z
      .object({
        owner_qq: z.array(z.string()).optional(),
        whitelist: z.array(z.string()).optional(),
        base_tools: z.array(z.string()).optional(),
        disabled_tools: z.array(z.string()).optional(),
        group_policy: z.record(z.string(), groupPolicy).optional(),
        user_policy: z.record(z.string(), userPolicy).optional(),
      })
      .partial()
      .optional(),
    rate_limit: z
      .object({
        window_seconds: z.number().int().positive().optional(),
        max_requests: z.number().int().positive().optional(),
      })
      .partial()
      .optional(),
    daily_token_budget: z.number().int().positive().optional(),
    session_idle_timeout: z
      .object({
        private_seconds: z.number().int().positive().optional(),
        group_seconds: z.number().int().positive().optional(),
      })
      .partial()
      .optional(),
    chat: z
      .object({
        merge_window_ms: z.number().int().min(0).max(60000).optional(),
        group_follow_up_seconds: z.number().int().min(0).max(3600).optional(),
        progress_after_ms: z.number().int().min(0).max(600000).optional(),
        progress_interval_ms: z.number().int().min(100).max(600000).optional(),
        queue_max_pending: z.number().int().min(1).max(1024).optional(),
        cancel_keywords: z.array(z.string().min(1)).optional(),
      })
      .partial()
      .optional(),
    group_roles: z.record(z.string(), groupRole).optional(),
    model_routing: z
      .object({
        enabled: z.boolean().optional(),
        routes: z
          .object({
            chat: modelRoute.optional(),
            reasoning: modelRoute.optional(),
            vision: modelRoute.optional(),
            tools: modelRoute.optional(),
            long_context: modelRoute.optional(),
            memory_extract: modelRoute.optional(),
          })
          .optional(),
        fallback_to_default: z.boolean().optional(),
        classifier_enabled: z.boolean().optional(),
      })
      .partial()
      .optional(),
    price_monitors: z.array(priceMonitor).refine(monitors => new Set(monitors.map(m => m.id)).size === monitors.length, "监控 ID 不能重复").optional(),
    mcp_servers: z.array(mcpServer).optional(),
    scheduled_tasks: z.array(scheduledTask).refine(tasks => new Set(tasks.map(task => task.name)).size === tasks.length, "任务名称不能重复").optional(),
    plugins_dir: z.string().optional(),
    nonebot: z
      .object({
        enabled: z.boolean().optional(),
        url: z.string().url().optional(),
        token: z.string().optional(),
      })
      .partial()
      .optional(),
  })
  .strict();

export type PatchResult =
  | { ok: true; patch: Partial<GatewayConfig> }
  | { ok: false; error: string };

export function validatePatch(body: unknown): PatchResult {
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue.path.join(".") || "body";
    return { ok: false, error: `${where}: ${issue.message}` };
  }
  return { ok: true, patch: parsed.data as Partial<GatewayConfig> };
}
