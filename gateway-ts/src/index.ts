import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { loadConfig, repoRoot } from "./config.js";
import { buildAdminServer } from "./admin/server.js";
import { AgentClient } from "./agentclient.js";
import { AgentHeartbeat } from "./heartbeat.js";
import { log } from "./logger.js";
import { OneBotClient } from "./onebot/client.js";
import { NoneBotTransport, type OneBotTransport } from "./nonebot/transport.js";
import { Pipeline } from "./pipeline.js";
import { PluginLoader } from "./plugins/loader.js";
import { RateLimiter } from "./ratelimit.js";
import { Scheduler } from "./scheduler.js";
import { ToolRegistry } from "./registry.js";
import { builtinTools } from "./tools/builtin.js";
import { createScheduleTool } from "./tools/schedule.js";
import { RuntimeState } from "./state.js";
import { webPageExtract, createPriceMonitorTool } from "./web/tools.js";
import { fetchProductPrice, evaluatePriceMonitor } from "./web/price.js";

async function main(): Promise<void> {
  const configPath = process.argv[2] ?? "";
  const loaded = loadConfig(configPath || undefined);
  let config = loaded.config;
  let adminRef: ReturnType<typeof buildAdminServer> | null = null;
  const source = loaded.source;
  log.info("gateway starting", { config: source, owner_qq: config.permission.owner_qq.length });

  const state = new RuntimeState();
  const registry = new ToolRegistry();
  for (const tool of builtinTools) registry.register(tool);
  registry.register(webPageExtract);

  const onebot: OneBotTransport = config.nonebot?.enabled
    ? new NoneBotTransport(config.nonebot)
    : new OneBotClient(config.onebot.ws_port, config.onebot.ws_path, config.onebot.access_token);
  const agent = new AgentClient(config);
  const limiter = new RateLimiter(config, state);
  const pipeline = new Pipeline(config, onebot, agent, registry, limiter);
  const heartbeat = new AgentHeartbeat(agent, config);

  async function checkPriceMonitor(monitorId: string): Promise<{ ok: boolean; price?: number; currency?: string; outcome: string; should_notify?: boolean; error?: string }> {
    const monitor = (config.price_monitors ?? []).find(m => m.id === monitorId);
    if (!monitor) throw new Error(`unknown price monitor: ${monitorId}`);
    const check = await fetchProductPrice(monitor.url);
    const current = state.monitorState(monitor.id) as any;
    const evaluated = evaluatePriceMonitor(monitor, check, { ...current, cooldown_minutes: monitor.cooldown_minutes });
    if (check.ok && check.price !== undefined) (evaluated.next as any).last_price = check.price;
    state.setMonitorState(monitor.id, { ...evaluated.next, last_checked_at: Date.now(), last_error: check.ok ? "" : check.error || "" });
    state.addMonitorHistory(monitor.id, { ok: check.ok, price: check.price ?? null, currency: check.currency, outcome: evaluated.outcome });
    if (evaluated.shouldNotify) {
      const target = monitor.target_session || (monitor.created_by ? `dm:${monitor.created_by}` : "");
      if (target) {
        const text = `【价格监控】${monitor.title}\n当前价格：${check.price} ${check.currency}\n目标价格：${monitor.target_price} ${monitor.currency || "CNY"}\n${monitor.url}`;
        const delivered = await pipeline.deliver(target, text);
        if (delivered.status !== "confirmed") {
          state.setMonitorState(monitor.id, { pending_notify: true, pending_since: Date.now() });
          state.addMonitorHistory(monitor.id, { ok: false, outcome: "价格提醒发送失败，已保留待重试" });
          return { ok: false, price: check.price, currency: check.currency, outcome: evaluated.outcome, should_notify: true, error: "价格提醒发送失败，已保留待重试" };
        }
      }
    }
    return { ok: check.ok, price: check.price, currency: check.currency, outcome: evaluated.outcome, should_notify: evaluated.shouldNotify, error: check.error };
  }
  async function runPriceMonitor(monitorId: string): Promise<string> {
    const result = await checkPriceMonitor(monitorId);
    if (!result.ok) throw new Error(result.error || "价格读取失败");
    return result.outcome;
  }
  pipeline.hooks.onMonitorCheck = checkPriceMonitor;
  // Run one monitor check every minute when there are enabled monitors; each monitor is gated by its interval.
  let monitorTimer: ReturnType<typeof setInterval> | null = null;
  if ((config.price_monitors ?? []).length) {
    monitorTimer = setInterval(() => {
      void (async () => {
        for (const monitor of config.price_monitors ?? []) {
          if (monitor.enabled === false) continue;
          const current = state.monitorState(monitor.id) as any;
          const interval = Math.max(1, monitor.interval_minutes ?? 60) * 60_000;
          if (current.last_checked_at && Date.now() - current.last_checked_at < interval && !current.pending_notify) continue;
          try { await runPriceMonitor(monitor.id); } catch (err) { log.warn("price monitor check failed", { id: monitor.id, error: String(err) }); }
        }
      })();
    }, 60_000);
    monitorTimer.unref?.();
  }
  const plugins = new PluginLoader(registry, config.plugins_dir);
  await plugins.loadAll();
  plugins.watch();

  // Scheduled tasks: fixed reminders send directly; AI tasks go through the agent;
  // monitor tasks check a configured price. All record confirmed delivery.
  let schedulerRef: Scheduler | null = null;
  const runScheduledTask = async (targetSession: string, prompt: string): Promise<string> => {
    const groupId = targetSession.startsWith("group:") ? targetSession.slice(6) : null;
    const groupPolicy = groupId ? config.permission.group_policy?.[groupId] : undefined;
    const groupPrompt = groupPolicy?.extra_prompt ?? "";
    const task = schedulerRef?.list().find((t) => t.target_session === targetSession && t.prompt === prompt);
    if (task?.kind === "reminder" || task?.delivery === "text") {
      const result = await pipeline.deliver(targetSession, prompt);
      if (result.status !== "confirmed") throw new Error(result.error || "消息发送失败");
      return prompt;
    }
    if (task?.kind === "monitor") {
      const monitorId = task.monitor_id || prompt;
      return await runPriceMonitor(monitorId);
    }
    const outcome = await agent.turn({
      message: {
        session_key: targetSession,
        surface: targetSession.startsWith("group:") ? "group" : "private",
        requester_qq: config.permission.owner_qq[0] ?? "0",
        tier: "owner",
        allowed_tools: null,
        // Without this the scheduled path bypassed the tool switches for MCP
        // tools, which are filtered agent-side and never saw the list.
        disabled_tools: config.permission.disabled_tools ?? [],
        group_id: groupId,
        message_id: "",
        request_id: randomUUID(),
        text: prompt,
        images: [],
        sender_name: "scheduler",
        mentioned: false,
        group_prompt: groupPrompt,
      },
      tools: registry.schemasFor({
        tier: "owner",
        allowed_tools: null,
        disabled_tools: config.permission.disabled_tools ?? [],
      }),
    });
    // Carry attachments through: a scheduled task may return a generated file
    // or an image, and delivering only the text used to drop them silently.
    limiter.recordTurn(targetSession.startsWith("group:") ? targetSession : targetSession, {
      input_tokens: outcome.input_tokens ?? 0,
      output_tokens: outcome.output_tokens ?? 0,
      tokens: outcome.tokens_used ?? 0,
      failed: !!outcome.error_category,
      duration_ms: 0,
      model: outcome.model || "",
    });
    const files = (outcome.files ?? []).filter(
      (file) => file && typeof file.path === "string" && file.path.trim(),
    );
    if (outcome.error_category) throw new Error(outcome.error || "agent turn failed");
    if (outcome.text?.trim() || files.length || outcome.images?.length) {
      await pipeline.deliver(
        targetSession,
        outcome.text?.trim() ?? "",
        outcome.images,
        files,
      );
    }
    return outcome.text ?? "";
  };
  const scheduler = new Scheduler(config.scheduled_tasks, runScheduledTask, (finished) => {
    if (!finished.once) return;
    const token = config.server.auth_token;
    const scheduled = config.scheduled_tasks.map(task =>
      task.name === finished.name ? { ...task, enabled: false } : task
    );
    if (!adminRef) return;
    void adminRef.inject({
      method: "PUT",
      url: "/v1/config",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: { scheduled_tasks: scheduled },
    }).catch((err) => log.error("failed to persist finished reminder", { error: String(err) }));
  });

  const admin = buildAdminServer({
    config,
    authPath: process.env.ADMIN_AUTH_PATH || resolve(repoRoot, "data", "admin-auth.json"),
    state,
    configPath: configPath || resolve(repoRoot, "config", "gateway.yaml"),
    registry,
    plugins,
    pipeline,
    onConfigChange: (next) => {
      config = next;
      pipeline.updateConfig(next);
      scheduler.update(next.scheduled_tasks);
      heartbeat.update(next);
    },
    scheduler,
    heartbeat,
    startedAt: Date.now(),
  });
  adminRef = admin;
  schedulerRef = scheduler;

  registry.register(createPriceMonitorTool({
    list: () => config.price_monitors ?? [],
    add: async (monitor) => {
      const token = config.server.auth_token;
      const res = await admin.inject({ method: "POST", url: "/v1/price-monitors", headers: token ? { authorization: `Bearer ${token}` } : {}, payload: monitor });
      if (res.statusCode >= 400) throw new Error(String((res.json() as any)?.error || "创建价格监控失败"));
    },
    remove: async (id) => {
      const token = config.server.auth_token;
      const res = await admin.inject({ method: "DELETE", url: `/v1/price-monitors/${encodeURIComponent(id)}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
      return res.statusCode < 400;
    },
    check: async (id) => {
      const token = config.server.auth_token;
      const res = await admin.inject({ method: "POST", url: `/v1/price-monitors/${encodeURIComponent(id)}/check`, headers: token ? { authorization: `Bearer ${token}` } : {} });
      if (res.statusCode >= 400) throw new Error(String((res.json() as any)?.error || "检查失败"));
      return String((res.json() as any)?.outcome || "");
    },
  }));

  registry.register(createScheduleTool({
    list: () => scheduler.list(),
    add: async (task) => {
      const token = config.server.auth_token;
      const res = await admin.inject({
        method: "POST",
        url: "/v1/tasks",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        payload: task,
      });
      if (res.statusCode >= 400) {
        let message = `HTTP ${res.statusCode}`;
        try {
          const body = res.json() as { error?: string };
          if (body?.error) message = body.error;
        } catch { /* keep HTTP status */ }
        throw new Error(message);
      }
    },
    remove: async (name) => {
      const token = config.server.auth_token;
      const res = await admin.inject({
        method: "DELETE",
        url: `/v1/tasks/${encodeURIComponent(name)}`,
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (res.statusCode === 404) return false;
      if (res.statusCode >= 400) {
        let message = `HTTP ${res.statusCode}`;
        try {
          const body = res.json() as { error?: string };
          if (body?.error) message = body.error;
        } catch { /* keep HTTP status */ }
        throw new Error(message);
      }
      return true;
    },
  }));

  pipeline.schedulerRef = scheduler;
  scheduler.start();
  heartbeat.start();

  if (onebot instanceof OneBotClient) {
    onebot.onEvent((event) => void pipeline.handleEvent(event));
    onebot.start();
  }

  await admin.listen({ port: config.server.http_port, host: config.server.host });
  log.info("admin api listening", { url: `http://${config.server.host}:${config.server.http_port}` });
  log.info("ready", { registry_version: registry.version(), tools: registry.list().length });

  const shutdown = async (signal: string) => {
    log.info("shutting down", { signal });
    plugins.stopWatching();
    if (monitorTimer) clearInterval(monitorTimer);
    scheduler.stop();
    heartbeat.stop();
    await admin.close();
    await onebot.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  log.error("fatal", { error: String(err) });
  process.exit(1);
});
