import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { writeFileSync, readFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve, dirname } from "node:path";
import { stringify as stringifyYaml, parse as parseYaml } from "yaml";
import type { GatewayConfig } from "../config.js";
import { mergeConfig, repoRoot } from "../config.js";
import {
  resolveGroupPrincipalFor,
  resolvePrivatePrincipal,
} from "../permission.js";
import { validatePatch } from "../configschema.js";
import type { AgentHeartbeat } from "../heartbeat.js";
import { log } from "../logger.js";
import type { Pipeline } from "../pipeline.js";
import type { PluginLoader } from "../plugins/loader.js";
import type { ToolRegistry } from "../registry.js";
import type { Scheduler } from "../scheduler.js";
import type { ToolContext } from "../types.js";
import type { OneBotEvent } from "../onebot/types.js";
import { ServiceController } from "./system.js";
import { NapCatWebui } from "./napcat-webui.js";
import { RuntimeState } from "../state.js";
import { extractWebPage } from "../web/extract.js";
import { fetchProductPrice, evaluatePriceMonitor } from "../web/price.js";
import { AdminAuth, clearSessionCookie } from "./auth.js";

interface Deps {
  config: GatewayConfig;
  configPath: string;
  registry: ToolRegistry;
  plugins: PluginLoader;
  pipeline: Pipeline;
  scheduler: Scheduler;
  heartbeat: AgentHeartbeat;
  onConfigChange: (next: GatewayConfig) => void;
  startedAt: number;
  state?: RuntimeState;
  revision?: number;
  authPath?: string;
}

export function buildAdminServer(deps: Deps): FastifyInstance {
  const app = Fastify({ logger: false });
  let config = deps.config;
  let revision = deps.revision ?? 1;
  const state = deps.state ?? new RuntimeState(":memory:");
  const applyMergedConfig = (merged: GatewayConfig): void => {
    persistGatewayConfig(deps.configPath, merged);
    deps.onConfigChange(merged);
    config = merged;
    revision += 1;
  };
  const services = new ServiceController();
  const napcat = new NapCatWebui();
  const auth = new AdminAuth(
    deps.authPath ?? process.env.ADMIN_AUTH_PATH ?? resolve(repoRoot, "data", "admin-auth.json"),
    config.server.auth_token,
  );

  // The admin page is served from the same origin as the API, so it needs no
  // CORS setup and no separate dev server.
    const uiRoot = fileURLToPath(new URL("../../public", import.meta.url));
  void app.register(fastifyStatic, { root: uiRoot, prefix: "/admin/" });

  /**
   * The admin API can rewrite config and execute tools, so it requires the
   * configured token. /health stays open for probes.
   */
  app.addHook("onRequest", async (req, reply) => {
    const pathname = req.url.split("?")[0];
    if (pathname === "/" || pathname === "/admin") return reply.redirect("/admin/");
    const expected = config.server.auth_token;
    if (!expected) return;
    if (
      req.url.startsWith("/admin/")
      || req.url === "/health"
      || pathname.startsWith("/v1/admin/auth/")
    ) return;
    if (!auth.authenticate(req.headers as Record<string, unknown>)) {
      return reply.code(401).send({ ok: false, error: "unauthorized" });
    }
  });

  app.get("/v1/admin/auth/state", async req => ({
    ...(() => {
      try {
        const state = auth.state(req.headers as Record<string, unknown>);
        return { ...state, bootstrap_required: !state.initialized };
      } catch (error) {
        return {
          initialized: true,
          authenticated: false,
          bootstrap_required: false,
          error: String((error as Error).message || error),
        };
      }
    })(),
  }));

  app.post("/v1/admin/auth/setup", async (req, reply) => {
    const body = (req.body || {}) as { username?: string; password?: string };
    try {
      const session = auth.setup(String(body.username || ""), String(body.password || ""));
      reply.header("set-cookie", session.cookie);
      return { ok: true, username: session.username, expires_at: session.expiresAt };
    } catch (error) {
      return reply.code((error as { statusCode?: number }).statusCode || 400)
        .send({ ok: false, error: String((error as Error).message || error) });
    }
  });

  app.post("/v1/admin/auth/login", async (req, reply) => {
    const body = (req.body || {}) as { username?: string; password?: string };
    try {
      const session = auth.login(String(body.username || ""), String(body.password || ""), req.ip);
      reply.header("set-cookie", session.cookie);
      return { ok: true, username: session.username, expires_at: session.expiresAt };
    } catch (error) {
      return reply.code((error as { statusCode?: number }).statusCode || 400)
        .send({ ok: false, error: String((error as Error).message || error) });
    }
  });

  app.post("/v1/admin/auth/logout", async (_req, reply) => {
    reply.header("set-cookie", clearSessionCookie());
    return { ok: true };
  });

  /** Reports who the protocol side is logged in as, or null when offline. */
  app.get("/v1/qq/status", async () => {
    const login = await deps.pipeline.loginInfo();
    return { connected: deps.pipeline.onebotConnected(), login };
  });

  app.get("/health", async () => ({
    ok: true,
    uptime_s: Math.round((Date.now() - deps.startedAt) / 1000),
    tools: deps.registry.list().length,
    registry_version: deps.registry.version(),
    onebot_connected: deps.pipeline.onebotConnected(),
    agent_heartbeat: deps.heartbeat.status(),
  }));

  app.get("/v1/system/status", async () => {
    const bridge = config.nonebot?.enabled ? config.nonebot : null;
    const nonebot = bridge ? await services.nonebotStatus(bridge.url) : { reachable: false };
    const agentOk = deps.heartbeat.status().status === "healthy";
    const onebot = deps.pipeline.onebotConnected();
    const docker: { available: boolean; controls: boolean; containers: Array<Record<string, unknown>>; error?: string } = {
      available: process.env.ENABLE_DOCKER_CONTROLS === "true" || existsSync("/var/run/docker.sock"),
      controls: process.env.ENABLE_DOCKER_CONTROLS === "true", containers: [],
    };
    if (docker.available) {
      try {
        docker.containers = await services.containers();
      } catch (err) {
        docker.error = String(err);
      }
    }
    return {
      ok: true,
      gateway: { reachable: true, uptime_s: Math.round((Date.now() - deps.startedAt) / 1000) },
      agent: { reachable: agentOk, heartbeat: deps.heartbeat.status() },
      nonebot: bridge ? { configured: true, ...nonebot } : { configured: false, reachable: false },
      napcat: { onebot_connected: onebot, login: await deps.pipeline.loginInfo() },
      docker,
    };
  });

  app.post<{ Params: { service: string; action: string } }>("/v1/system/services/:service/:action", async (req, reply) => {
    const { service, action } = req.params;
    if (action !== "start" && action !== "stop" && action !== "restart") {
      return reply.code(400).send({ ok: false, error: "不支持的操作" });
    }
    try {
      const output = await services.control(service, action);
      return { ok: true, service, action, output };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  app.get<{ Params: { service: string } }>("/v1/system/services/:service/logs", async (req, reply) => {
    try {
      return { ok: true, service: req.params.service, logs: await services.logs(req.params.service) };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  /**
   * NapCat is the QQ protocol side. Its WebUI is a separate app on port 6099
   * with its own token, which is why it looked like a different product.
   * These endpoints let the admin page manage it from one place instead.
   */
  app.get("/v1/napcat/status", async () => {
    const webui = readWebuiConfig();
    const listening = await isWebuiReachable();
    const bridge = !!config.nonebot?.enabled;
    const connected = deps.pipeline.onebotConnected();
    return {
      installed: bridge || existsSync(resolve(napcatRoot, "launcher-win10.bat")),
      running: bridge ? listening || connected : listening,
      mode: bridge ? "nonebot" : "websocket",
      connected,
      started_at: napcatStartedAt || null,
      webui: {
        port: webui.port,
        url: listening || process.env.NAPCAT_WEBUI_URL
          ? `http://localhost:${webui.port}/webui`
          : null,
      },
      onebot_connected: connected,
      login: await deps.pipeline.loginInfo(),
    };
  });

  app.post("/v1/napcat/start", async (_req, reply) => {
    if (config.nonebot?.enabled) {
      return { ok: true, already: true, note: "Docker 模式请使用 docker compose up -d 启动协议端" };
    }
    if (!existsSync(resolve(napcatRoot, "launcher-win10.bat"))) {
      return reply.code(400).send({ ok: false, error: "未找到 NapCat，请先运行 scripts/setup-napcat.ps1" });
    }
    if (await isPortListening(readWebuiConfig().port)) {
      return { ok: true, already: true };
    }
    try {
      // A normal QQ already running holds the install and blocks injection.
      // NapCat cannot take over until it is closed.
      await killNormalQQ();

      // The launcher self-elevates (UAC) and then exits, so its pid is not the
      // QQ process. Start it detached and poll the WebUI port instead.
      //
      // NOTE: launcher-win10.bat self-elevates via `powershell -Command
      // Start-Process`, which fails when the machine's execution policy blocks
      // scripts (0xc0000142). Elevate with a VBScript shell instead, which does
      // not depend on PowerShell.
      const elevFile = resolve(napcatRoot, "_elevate.vbs");
      // Elevate a small .bat that replicates launcher-win10.bat *after* its
      // elevation step. The launcher's own step uses PowerShell, which fails
      // when the execution policy blocks scripts (0xc0000142).
      const bootFile = resolve(napcatRoot, "_boot-napcat.bat");
      writeFileSync(
        bootFile,
        [
          "@echo off",
          "chcp 65001 >nul",
          `cd /d "${napcatRoot}"`,
          "set NAPCAT_PATCH_PACKAGE=%cd%\\qqnt.json",
          "set NAPCAT_LOAD_PATH=%cd%\\loadNapCat.js",
          "set NAPCAT_INJECT_PATH=%cd%\\NapCatWinBootHook.dll",
          "set NAPCAT_LAUNCHER_PATH=%cd%\\NapCatWinBootMain.exe",
          "set NAPCAT_MAIN_PATH=%cd%\\napcat.mjs",
          'for /f "tokens=2*" %%a in (\'reg query "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ" /v UninstallString\') do set "RetString=%%~b"',
          'for %%a in ("%RetString%") do set "pathWithoutUninstall=%%~dpa"',
          'set "NAPCAT_MAIN_PATH=%NAPCAT_MAIN_PATH:\\=/%"',
          'echo (async () =^> {await import("file:///%NAPCAT_MAIN_PATH%")})() > "%NAPCAT_LOAD_PATH%"',
          '"%NAPCAT_LAUNCHER_PATH%" "%pathWithoutUninstall%QQ.exe" "%NAPCAT_INJECT_PATH%"',
          "pause",
        ].join("\r\n"),
        "utf8",
      );
      writeFileSync(
        elevFile,
        [
          'Set sh = CreateObject("Shell.Application")',
          `sh.ShellExecute "${bootFile}", "", "", "runas", 1`,
          "",
        ].join("\r\n"),
        "utf8",
      );
      const child = spawn("cscript.exe", ["//nologo", elevFile], {
        cwd: napcatRoot,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      napcatStartedAt = Date.now();

      const port = readWebuiConfig().port;
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        if (await isPortListening(port)) return { ok: true, started: true };
        await new Promise((r) => setTimeout(r, 1500));
      }
      return {
        ok: false,
        error:
          "已请求启动，但 45 秒内未检测到 NapCat。常见原因：网关不是管理员权限，或普通 QQ 正在运行。请以管理员身份运行 start.bat 后重试。",
      };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: String(err) });
    }
  });

  app.post("/v1/napcat/stop", async () => {
    if (config.nonebot?.enabled) {
      return { ok: true, note: "Docker 模式请使用 docker compose stop napcat" };
    }
    // NapCat runs inside QQ.exe; it can only be stopped from outside this
    // process (and may need admin rights), so we report the real limitation.
    return {
      ok: true,
      note: "NapCat 运行在 QQ.exe 内，请在任务管理器结束 QQ.exe，或运行 napcat/shell/KillQQ.bat。",
    };
  });

  /**
   * NapCat exposes the login QR code through its own WebUI API. We proxy it
   * here and render it as SVG, so the operator logs in from the admin page
   * instead of a separate, differently-styled window.
   */
  app.get("/v1/napcat/qrcode", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    const webui = readWebuiConfig();
    const base = readWebuiBase();
    const local = base.includes("127.0.0.1") || base.includes("localhost");
    if (local && !(await isPortListening(webui.port))) {
      return { ok: false, state: "not_running", error: "协议端未运行，请先点击「启动协议端」" };
    }
    try {
      const data = await napcat.post<{ qrcode?: string }>(base, webui.token, "/QQLogin/GetQQLoginQrcode");
      const qr = data?.qrcode;
      if (!qr) {
        const status = await napcat.post<{
          isLogin?: boolean;
          isOffline?: boolean;
          loginPhase?: string;
        }>(base, webui.token, "/QQLogin/CheckLoginStatus");
        if (status?.isLogin) return { ok: false, state: "logged_in", error: "QQ 已登录，正在等待 OneBot 连接" };
        if (status?.isOffline || status?.loginPhase === "offline" || status?.loginPhase === "reconnecting") {
          return {
            ok: false,
            state: status.loginPhase || "offline",
            error: status.isOffline
              ? "账号仍保持登录，当前网络离线，正在自动重连，不需要重新扫码"
              : "QQ 登录服务正在重连，稍等片刻会自动恢复",
          };
        }
        return { ok: false, state: status?.loginPhase || "no_qrcode", error: "二维码正在生成，请稍后刷新" };
      }
      const svg = await QRCode.toString(qr, { type: "svg", margin: 1, width: 260 });
      return { ok: true, svg };
    } catch (err) {
      return reply.code(200).send({ ok: false, state: "error", error: String(err) });
    }
  });

  app.get("/v1/napcat/login-status", async () => {
    const webui = readWebuiConfig();
    const base = readWebuiBase();
    const local = base.includes("127.0.0.1") || base.includes("localhost");
    if (local && !(await isPortListening(webui.port))) return { ok: true, state: "not_running" };
    try {
      const body = await napcat.post<{
        isLogin?: boolean;
        isOffline?: boolean;
        loginPhase?: string;
        loginError?: string;
        coreReady?: boolean;
        qrLoginAccepted?: boolean;
      }>(
        base, webui.token, "/QQLogin/CheckLoginStatus",
      ) ?? {};
      return {
        ok: true,
        state: body.loginPhase ?? (body.isLogin ? "ready" : "waiting_qrcode"),
        isLogin: !!body.isLogin,
        isOffline: !!body.isOffline,
        // NapCat reports login and being online separately: after a network
        // drop the account is still logged in (isOffline) and automatically
        // reconnects, so showing a QR code here would be misleading.
        loggedIn: !!(body.isLogin || body.isOffline),
        coreReady: !!body.coreReady,
        qrLoginAccepted: !!body.qrLoginAccepted,
        loginError: body.loginError ?? "",
        onebot_connected: deps.pipeline.onebotConnected(),
        login: await deps.pipeline.loginInfo(),
      };
    } catch (err) {
      return { ok: false, state: "error", error: String(err) };
    }
  });

  app.post("/v1/napcat/qrcode/refresh", async () => {
    const webui = readWebuiConfig();
    try {
      const result = await napcat.post<{ qrcodeurl?: string; restarting?: boolean }>(readWebuiBase(), webui.token, "/QQLogin/RefreshQRcode");
      const svg = result?.qrcodeurl
        ? await QRCode.toString(result.qrcodeurl, { type: "svg", margin: 1, width: 260 }) : undefined;
      return { ok: true, svg, restarting: !!result?.restarting };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  app.get("/v1/tools", async () => ({
    tools: deps.registry.list(),
    registry_version: deps.registry.version(),
  }));

  app.post("/v1/nonebot/event", async (req, reply) => {
    if (!config.nonebot?.enabled) {
      return reply.code(404).send({ ok: false, error: "NoneBot bridge is disabled" });
    }
    if (!validBridgeToken(req, config.nonebot.token)) {
      return reply.code(401).send({ ok: false, error: "invalid NoneBot bridge token" });
    }
    const event = req.body as OneBotEvent;
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      return reply.code(400).send({ ok: false, error: "invalid OneBot event" });
    }
    try {
      await deps.pipeline.handleEvent(event);
      return { ok: true };
    } catch (err) {
      log.error("nonebot event failed", { error: String(err) });
      return reply.code(502).send({ ok: false, error: "event processing failed" });
    }
  });

  app.post("/v1/nonebot/heartbeat", async (req, reply) => {
    if (!config.nonebot?.enabled) {
      return reply.code(404).send({ ok: false, error: "NoneBot bridge is disabled" });
    }
    if (!validBridgeToken(req, config.nonebot.token)) {
      return reply.code(401).send({ ok: false, error: "invalid NoneBot bridge token" });
    }
    const body = (req.body ?? {}) as {
      connected?: boolean;
      login?: { user_id?: string | number; nickname?: string } | null;
    };
    const rawLogin = body?.login;
    const login = rawLogin && rawLogin.user_id !== undefined && rawLogin.user_id !== null
      ? { user_id: String(rawLogin.user_id), nickname: String(rawLogin.nickname ?? "") }
      : null;
    const transport = deps.pipeline;
    if ("markHeartbeat" in transport) {
      (transport as unknown as {
        markHeartbeat(connected: boolean, login: { user_id: string; nickname: string } | null): void;
      }).markHeartbeat(!!body?.connected, login);
    }
    return { ok: true };
  });

  /**
   * Agent-py calls this to execute a tool.
   *
   * The caller's tier is NOT read from the request: it is recomputed from this
   * gateway's own config using the requester's QQ number. Trusting the claim
   * would let any caller name itself owner.
   */
  app.post("/v1/tool-call", async (req, reply) => {
    const body = req.body as { tool?: string; args?: Record<string, unknown>; context?: ToolContext };
    if (!body?.tool || !body.context?.requester_qq) {
      return reply.code(400).send({ ok: false, error: "tool and context.requester_qq are required" });
    }

    const claimed = body.context;
    const principal =
      claimed.surface === "group" && claimed.group_id
        ? resolveGroupPrincipalFor(claimed.group_id, claimed.requester_qq, config)
        : resolvePrivatePrincipal(claimed.requester_qq, config);

    if (claimed.tier && claimed.tier !== principal.tier) {
      log.warn("tool-call tier mismatch, using derived tier", {
        claimed: claimed.tier,
        derived: principal.tier,
        requester: claimed.requester_qq,
      });
    }

    // The context passed to the handler carries the authoritative tier.
    const context = { ...claimed, tier: principal.tier, allowed_tools: principal.allowed_tools };
    return deps.registry.execute(body.tool, body.args ?? {}, context, principal);
  });

  /** Agent status, proxied so the admin page has one origin to talk to. */
  app.get("/v1/agent/status", async (_req, reply) => {
    try {
      const [health, mcp] = await Promise.all([
        deps.pipeline.agentHealth(),
        deps.pipeline.agentMcpStatus(),
      ]);
      return { ok: true, health, mcp, heartbeat: deps.heartbeat.status() };
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.post("/v1/agent/mcp/reload", async (_req, reply) => {
    try {
      return await deps.pipeline.reloadAgentMcp();
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/agent/secrets", async (_req, reply) => {
    try {
      return await deps.pipeline.agentSecrets();
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.post("/v1/agent/secrets/migrate", async (_req, reply) => {
    try {
      return await deps.pipeline.migrateAgentSecrets();
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/agent/memory", async (req, reply) => {
    const query = req.query as { page?: string; page_size?: string; user_id?: string };
    const page = Number(query.page ?? "1");
    const pageSize = Number(query.page_size ?? "20");
    const userId = String(query.user_id ?? "").trim();
    if (!Number.isInteger(page) || page < 1) {
      return reply.code(400).send({ ok: false, error: "page must be a positive integer" });
    }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
      return reply.code(400).send({ ok: false, error: "page_size must be between 1 and 200" });
    }
    try {
      return await deps.pipeline.agentMemoryPage({
        page,
        pageSize,
        userId: userId || undefined,
      });
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/agent/memory/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    try {
      return await deps.pipeline.agentMemory(userId);
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.delete("/v1/agent/memory/:userId/:entryId", async (req, reply) => {
    const { userId, entryId } = req.params as { userId: string; entryId: string };
    try {
      return await deps.pipeline.agentDeleteMemory(userId, entryId);
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  /** Agent-side configuration, proxied so the admin page has one origin. */
  app.get("/v1/agent/config", async (_req, reply) => {
    try {
      return await deps.pipeline.agentConfig();
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.put("/v1/agent/config", async (req, reply) => {
    try {
      return await deps.pipeline.updateAgentConfig(req.body as Record<string, unknown>);
    } catch (err) {
      const msg = String(err);
      return reply.code(msg.includes("409") ? 409 : 502).send({ ok: false, error: msg });
    }
  });

  app.post("/v1/agent/config/test-llm", async (req, reply) => {
    try {
      return await deps.pipeline.testLlm((req.body as Record<string, unknown>) ?? {});
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.post("/v1/agent/config/models", async (req, reply) => {
    try {
      return await deps.pipeline.fetchChannelModels((req.body as Record<string, unknown>) ?? {});
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/agent/sessions", async (_req, reply) => {
    try {
      return await deps.pipeline.agentSessions();
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/agent/recent", async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const limit = Math.max(1, Math.min(80, Number(query.limit) || 50));
    try {
      const data = await deps.pipeline.agentRecent(limit);
      return { ...data, daily_token_budget: config.daily_token_budget };
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/agent/sessions/:sessionKey", async (req, reply) => {
    const { sessionKey } = req.params as { sessionKey: string };
    try {
      return await deps.pipeline.agentSessionWindow(sessionKey);
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/skills", async (_req, reply) => {
    try {
      return await deps.pipeline.agentSkills();
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.post("/v1/skills", async (req, reply) => {
    try {
      return await deps.pipeline.agentCreateSkill((req.body as Record<string, unknown>) ?? {});
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.post("/v1/skills/import", async (req, reply) => {
    try {
      return await deps.pipeline.agentImportSkill((req.body as Record<string, unknown>) ?? {});
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.put<{ Params: { id: string } }>("/v1/skills/:id", async (req, reply) => {
    try {
      return await deps.pipeline.agentUpdateSkill(req.params.id, (req.body as Record<string, unknown>) ?? {});
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.delete<{ Params: { id: string } }>("/v1/skills/:id", async (req, reply) => {
    try {
      return await deps.pipeline.agentDeleteSkill(req.params.id);
    } catch (err) {
      return reply.code(502).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/plugins", async () => ({ plugins: deps.plugins.list() }));

  app.post("/v1/plugins/reload", async (_req, reply) => {
    try {
      await deps.plugins.loadAll();
      return { ok: true, plugins: deps.plugins.list(), registry_version: deps.registry.version() };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: String(err) });
    }
  });

  app.post("/v1/plugins/install", async (req, reply) => {
    const body = (req.body ?? {}) as { filename?: string; data_base64?: string };
    try {
      const name = await deps.plugins.installZip(String(body.filename ?? ""), String(body.data_base64 ?? ""));
      return {
        ok: true,
        name,
        plugins: deps.plugins.list(),
        registry_version: deps.registry.version(),
      };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  app.post<{ Params: { name: string } }>("/v1/plugins/:name/enable", async (req, reply) => {
    try {
      const plugin = await deps.plugins.setEnabled(req.params.name, true);
      return { ok: true, plugin, plugins: deps.plugins.list() };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  app.post<{ Params: { name: string } }>("/v1/plugins/:name/disable", async (req, reply) => {
    try {
      const plugin = await deps.plugins.setEnabled(req.params.name, false);
      return { ok: true, plugin, plugins: deps.plugins.list() };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  app.delete<{ Params: { name: string } }>("/v1/plugins/:name", async (req, reply) => {
    try {
      await deps.plugins.remove(req.params.name);
      return { ok: true, plugins: deps.plugins.list() };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/config", async () => ({ ...config, _revision: revision }));

  app.put("/v1/config", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body._base_revision !== undefined && Number(body._base_revision) !== revision) {
      return reply.code(409).send({ ok: false, error: "配置已被其他操作更新，请重新读取后再保存", revision });
    }
    const { _base_revision: _ignored, ...patchBody } = body;
    const checked = validatePatch(patchBody);
    if (!checked.ok) {
      return reply.code(400).send({ ok: false, error: checked.error });
    }
    // Deep merge: a partial patch must not erase sibling fields. The two policy
    // maps are the exception - the page submits them whole, so they replace
    // rather than merge. Deep-merging them made deletions impossible to save.
    const merged = mergeConfig(config, checked.patch, {
      replaceFields: new Set(["user_policy", "group_policy", "group_roles", "model_routing", "chat"]),
    }) as GatewayConfig;
    // MCP servers live in the gateway config; the agent must re-read and
    // reconnect. Do it here (awaited) so the admin page gets the real result
    // instead of firing a second concurrent reload immediately afterwards.
    const mcpChanged =
      stableJson(merged.mcp_servers ?? []) !== stableJson(config.mcp_servers ?? []);
    try {
      applyMergedConfig(merged);
      let mcpReload: { ok: boolean; error?: string; tools?: unknown[] } | undefined;
      if (mcpChanged) {
        try {
          const result = await deps.pipeline.reloadAgentMcp();
          mcpReload = { ok: result.ok !== false, error: result.ok === false ? "部分 MCP 服务连接失败" : undefined, tools: result.tools };
        } catch (err) {
          mcpReload = { ok: false, error: String(err) };
        }
      }
      return { ok: true, config, revision, ...(mcpReload ? { mcp_reload: mcpReload } : {}) };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: String(err) });
    }
  });

  app.get("/v1/tasks", async () => ({ tasks: deps.scheduler.list(), history: state.allTaskHistory() }));

  app.get("/v1/setup/status", async (req) => {
    let agentHealth: Record<string, unknown> = {};
    let agentError = "";
    try {
      agentHealth = await deps.pipeline.agentHealth();
    } catch (error) {
      agentError = String(error);
    }
    const llmConfigured = !!(agentHealth as any).llm_configured;
    const models = Number((agentHealth as any).llm_models || 0);
    let login: { nickname?: string; user_id?: string } | null = null;
    let qqError = "";
    try {
      login = await deps.pipeline.loginInfo();
    } catch (error) {
      qqError = String(error);
    }
    const authState = auth.state(req.headers as Record<string, unknown>);
    return {
      steps: [
        { id: "admin", label: "创建管理员", done: authState.initialized, detail: authState.initialized ? "管理员账号已创建" : "首次部署时创建管理台账号" },
        { id: "gateway", label: "网关服务", done: true, detail: "管理 API 已运行" },
        { id: "model", label: "配置 AI 模型", done: llmConfigured && models > 0, detail: agentError ? "Agent 状态读取失败，请检查服务状态后重试" : llmConfigured ? `${models} 个模型可用` : "尚未配置可用模型或密钥" },
        { id: "qq", label: "登录 QQ", done: deps.pipeline.onebotConnected() && !!login, detail: qqError ? "QQ 登录状态读取失败，请检查 NoneBot 与协议端" : login ? `${login.nickname || ""} (${login.user_id || ""})` : "等待 OneBot 连接并扫码登录" },
        { id: "owner", label: "设置主人 QQ", done: config.permission.owner_qq.length > 0, detail: config.permission.owner_qq.length ? `已设置 ${config.permission.owner_qq.length} 位主人` : "设置后才可以管理权限与工具" },
        { id: "permission", label: "检查权限与工具", done: config.permission.owner_qq.length > 0 && deps.registry.list().length > 0, detail: `${deps.registry.list().length} 个工具已加载` },
      ],
      completed: llmConfigured && models > 0 && deps.pipeline.onebotConnected() && !!login && config.permission.owner_qq.length > 0,
      errors: { agent: agentError, qq: qqError },
    };
  });

  app.get("/v1/usage", async () => ({
    ...state.usageSnapshot(14),
    daily_token_budget: config.daily_token_budget,
  }));

  app.get("/v1/models", async (_req, reply) => {
    try { return await deps.pipeline.agentModels(); } catch (err) { return reply.code(502).send({ ok: false, error: String(err) }); }
  });

  app.get("/v1/model-health", async (_req, reply) => {
    try { return await deps.pipeline.agentModelHealth(); } catch (err) { return reply.code(502).send({ ok: true, health: {}, error: String(err) }); }
  });

  app.get("/v1/route/preview", async (req) => {
    const q = req.query as Record<string, unknown>;
    const last = deps.pipeline.lastRoute();
    return { task_type: String(q.task_type || last?.task_type || "chat"), candidates: last?.candidates ?? [], reasons: last?.reasons ?? [], note: "最近一次路由结果" };
  });

  app.post("/v1/web/extract", async (req, reply) => {
    const body = (req.body ?? {}) as { url?: string };
    if (!body.url) return reply.code(400).send({ ok: false, error: "url is required" });
    const page = await extractWebPage(body.url);
    return page;
  });

  app.get("/v1/price-monitors", async () => ({ monitors: config.price_monitors ?? [], states: Object.fromEntries((config.price_monitors ?? []).map(m => [m.id, state.monitorState(m.id)])), history: Object.fromEntries((config.price_monitors ?? []).map(m => [m.id, state.monitorHistory(m.id)])) }));

  app.post("/v1/price-monitors", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const monitor = {
      id: String(body.id ?? `price-${Date.now().toString(36)}`).trim(),
      title: String(body.title ?? "").trim(),
      url: String(body.url ?? "").trim(),
      target_price: Number(body.target_price),
      currency: String(body.currency ?? "CNY").toUpperCase(),
      interval_minutes: Math.max(5, Number(body.interval_minutes) || 60),
      enabled: body.enabled !== false,
      target_session: String(body.target_session ?? "").trim() || undefined,
      created_by: String(body.created_by ?? config.permission.owner_qq[0] ?? "").trim() || undefined,
      cooldown_minutes: Number(body.cooldown_minutes ?? 360),
    };
    if (!monitor.title || !monitor.url || !Number.isFinite(monitor.target_price) || monitor.target_price <= 0) {
      return reply.code(400).send({ ok: false, error: "title, url, target_price 必填，target_price 必须大于 0" });
    }
    const nextList = [...(config.price_monitors ?? []).filter(m => m.id !== monitor.id), monitor];
    const checked = validatePatch({ price_monitors: nextList });
    if (!checked.ok) return reply.code(400).send({ ok: false, error: checked.error });
    const merged = mergeConfig(config, checked.patch, { replaceFields: new Set(["price_monitors"]) }) as GatewayConfig;
    try { applyMergedConfig(merged); return { ok: true, monitor, revision }; } catch (err) { return reply.code(500).send({ ok: false, error: String(err) }); }
  });

  app.delete<{ Params: { id: string } }>("/v1/price-monitors/:id", async (req, reply) => {
    if (!(config.price_monitors ?? []).some(m => m.id === req.params.id)) return reply.code(404).send({ ok: false, error: "监控不存在" });
    const merged = { ...config, price_monitors: (config.price_monitors ?? []).filter(m => m.id !== req.params.id) } as GatewayConfig;
    try { applyMergedConfig(merged); return { ok: true, removed: req.params.id }; } catch (err) { return reply.code(500).send({ ok: false, error: String(err) }); }
  });

  app.post<{ Params: { id: string } }>("/v1/price-monitors/:id/check", async (req, reply) => {
    const monitor = (config.price_monitors ?? []).find(m => m.id === req.params.id);
    if (!monitor) return reply.code(404).send({ ok: false, error: "监控不存在" });
    try {
      if (deps.pipeline.hooks.onMonitorCheck) {
        const result = await deps.pipeline.hooks.onMonitorCheck(monitor.id);
        return { ok: result.ok, price: result.price ?? null, currency: result.currency ?? "CNY", outcome: result.outcome ?? "", should_notify: !!result.should_notify, error: result.error };
      }
      const check = await fetchProductPrice(monitor.url);
      const current = state.monitorState(monitor.id) as any;
      const evaluated = evaluatePriceMonitor(monitor, check, { ...current, cooldown_minutes: monitor.cooldown_minutes });
      if (check.ok && check.price !== undefined) evaluated.next.last_price = check.price;
      state.setMonitorState(monitor.id, { ...evaluated.next, last_checked_at: Date.now(), last_error: check.ok ? "" : check.error || "价格读取失败" });
      state.addMonitorHistory(monitor.id, { ok: check.ok, price: check.price ?? null, currency: check.currency, outcome: evaluated.outcome });
      return { ok: check.ok, price: check.price ?? null, currency: check.currency, outcome: evaluated.outcome, should_notify: evaluated.shouldNotify };
    } catch (err) { return reply.code(500).send({ ok: false, error: String(err) }); }
  });

  app.get("/v1/trace/:requestId", async (req) => ({ request_id: (req.params as any).requestId, events: deps.pipeline.traceEvents((req.params as any).requestId) }));
  app.get("/v1/traces", async (req) => ({ events: deps.pipeline.recentTraces(Number((req.query as any)?.limit) || 50) }));

  app.post("/v1/debug/run", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = String(body.text ?? "").trim();
    const surface = body.surface === "group" ? "group" : "private";
    const qq = String(body.requester_qq ?? config.permission.owner_qq[0] ?? "10001");
    const groupId = surface === "group" ? String(body.group_id ?? "") || null : null;
    if (!text) return reply.code(400).send({ ok: false, error: "text is required" });
    try {
      const result = await deps.pipeline.debugTurn({ text, surface, requesterQq: qq, groupId, modelId: String(body.model_id ?? ""), tier: String(body.tier ?? "") });
      return result;
    } catch (err) { return reply.code(500).send({ ok: false, error: String(err) }); }
  });

  app.post("/v1/tasks", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const candidate = {
      name: String(body.name ?? "").trim(),
      schedule: String(body.schedule ?? "").trim(),
      target_session: String(body.target_session ?? "").trim(),
      prompt: String(body.prompt ?? "").trim(),
      enabled: body.enabled !== false,
      kind: body.kind === "reminder" || body.kind === "monitor" ? body.kind : "ai",
      delivery: body.delivery === "text" ? "text" : "ai",
      ...(body.owner_qq ? { owner_qq: String(body.owner_qq) } : {}),
      ...(body.notify_on ? { notify_on: String(body.notify_on) } : {}),
      ...(body.monitor_id ? { monitor_id: String(body.monitor_id) } : {}),
      ...(Number(body.once_at) > 0 ? { once_at: Math.trunc(Number(body.once_at)) } : {}),
    };
    const nextList = [...config.scheduled_tasks, candidate];
    if (config.scheduled_tasks.length >= 50) {
      return reply.code(409).send({ ok: false, error: "定时任务数量已达上限 50 个，请先删除不需要的任务" });
    }
    if (config.scheduled_tasks.some(task => task.name === candidate.name)) {
      return reply.code(409).send({ ok: false, error: `任务名称已存在：${candidate.name}` });
    }
    const checked = validatePatch({ scheduled_tasks: nextList });
    if (!checked.ok) {
      return reply.code(400).send({ ok: false, error: checked.error });
    }
    const merged = mergeConfig(config, checked.patch, {
      replaceFields: new Set(["user_policy", "group_policy"]),
    }) as GatewayConfig;
    try {
      applyMergedConfig(merged);
      return { ok: true, task: candidate, config };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  app.patch<{ Params: { name: string } }>("/v1/tasks/:name", async (req, reply) => {
    const { name } = req.params;
    const current = config.scheduled_tasks.find(t => t.name === name);
    if (!current) return reply.code(404).send({ ok: false, error: `任务不存在：${name}` });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const updated = { ...current, ...(body.schedule !== undefined ? { schedule: String(body.schedule) } : {}), ...(body.prompt !== undefined ? { prompt: String(body.prompt) } : {}), ...(body.target_session !== undefined ? { target_session: String(body.target_session) } : {}), ...(body.enabled !== undefined ? { enabled: !!body.enabled } : {}) };
    if (updated.schedule) updated.once_at = undefined;
    const nextList = config.scheduled_tasks.map(t => t.name === name ? updated : t);
    const checked = validatePatch({ scheduled_tasks: nextList });
    if (!checked.ok) return reply.code(400).send({ ok: false, error: checked.error });
    const merged = mergeConfig(config, checked.patch, { replaceFields: new Set(["user_policy", "group_policy"]) }) as GatewayConfig;
    try { applyMergedConfig(merged); return { ok: true, task: updated, revision }; } catch (err) { return reply.code(500).send({ ok: false, error: String(err) }); }
  });

  app.delete<{ Params: { name: string } }>("/v1/tasks/:name", async (req, reply) => {
    const name = req.params.name;
    if (!config.scheduled_tasks.some(task => task.name === name)) {
      return reply.code(404).send({ ok: false, error: `任务不存在：${name}` });
    }
    const merged = {
      ...config,
      scheduled_tasks: config.scheduled_tasks.filter(task => task.name !== name),
    } as GatewayConfig;
    try {
      applyMergedConfig(merged);
      return { ok: true, removed: name };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  app.post("/v1/tasks/:name/run", async (req, reply) => {
    const { name } = req.params as { name: string };
    try {
      const status = await deps.scheduler.runTask(name, { manual: true });
      return { ok: true, status };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: String(err) });
    }
  });

  /** Internal entry for scheduled tasks, which are not triggered by QQ messages. */
  app.post("/v1/deliver", async (req, reply) => {
    const body = req.body as { target_session?: string; text?: string };
    if (!body?.target_session || !body?.text) {
      return reply.code(400).send({ ok: false, error: "target_session and text are required" });
    }
    try {
      await deps.pipeline.deliver(body.target_session, body.text);
      return { ok: true };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: String(err) });
    }
  });

  return app;
}

export function persistGatewayConfig(path: string, config: GatewayConfig): void {
  const target = path || resolve(repoRoot, "config", "gateway.yaml");
  mkdirSync(dirname(target), { recursive: true });
  const base = existsSync(target) ? (parseYaml(readFileSync(target, "utf8")) ?? {}) : {};
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const merged = mergeConfig(base, restoreEnvSecrets(config), {
      replaceFields: new Set(["group_policy", "user_policy"]),
    });
    writeFileSync(temporary, stringifyYaml(merged), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  log.info("config persisted", { path: target });
}

function restoreEnvSecrets<T>(value: T, field = ""): T {
  if (typeof value === "string") {
    if (!/(?:api_key|access_token|auth_token|^token$)/i.test(field)) return value;
    for (const [name, secret] of Object.entries(process.env)) {
      if (secret && value === secret) return `\${${name}}` as T;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => restoreEnvSecrets(item, field)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, restoreEnvSecrets(item, key)]),
    ) as T;
  }
  return value;
}

function validBridgeToken(req: { headers: Record<string, unknown> }, expected: string): boolean {
  const authorization = String(req.headers.authorization ?? "");
  const presented = authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : "";
  return !!expected && presented === expected;
}

/** Key-order-independent JSON so a save that only reorders keys is not treated as a change. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort()
      .filter(key => record[key] !== undefined)
      .map(key => JSON.stringify(key) + ":" + stableJson(record[key]))
      .join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

const napcatRoot = resolve(repoRoot, "napcat", "shell");
let napcatStartedAt = 0;
function readWebuiConfig(): { port: number; token: string } {
  const dockerFile = process.env.NAPCAT_WEBUI_CONFIG;
  const file = dockerFile || resolve(napcatRoot, "config", "webui.json");
  const fallback = {
    port: Number(process.env.NAPCAT_WEBUI_PORT) || 6099,
    token: process.env.NAPCAT_WEBUI_TOKEN || "",
  };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { port?: number; token?: string };
    return {
      port: dockerFile ? fallback.port : Number(raw.port) || fallback.port,
      token: dockerFile ? raw.token || fallback.token : fallback.token || raw.token || "",
    };
  } catch {
    return fallback;
  }
}

function readWebuiBase(): string {
  return process.env.NAPCAT_WEBUI_URL?.trim() || `http://127.0.0.1:${readWebuiConfig().port}`;
}

async function isWebuiReachable(): Promise<boolean> {
  const base = readWebuiBase();
  const local = base.includes("127.0.0.1") || base.includes("localhost");
  if (!local) {
    try {
      const res = await fetch(base, { signal: AbortSignal.timeout(1500) });
      return res.status < 500;
    } catch {
      return false;
    }
  }
  return isPortListening(readWebuiConfig().port);
}

/**
 * Closes a plain QQ started by the user. NapCat injects into QQ.exe, so a
 * running normal QQ blocks it. Only kills QQ.exe processes not started by
 * NapCatWinBoot and not the Chromium helper children (--type=...).
 */
async function killNormalQQ(): Promise<void> {
  if (process.platform !== "win32") return;
  const ps = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='QQ.exe'\" | " +
        "Where-Object { $_.CommandLine -notlike '*NapCatWinBoot*' -and $_.CommandLine -notlike '*--type=*' } | " +
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  await new Promise<void>((done) => {
    ps.on("exit", () => done());
    ps.on("error", () => done());
    setTimeout(done, 5000);
  });
  await new Promise((r) => setTimeout(r, 1500));
}


async function isPortListening(port: number): Promise<boolean> {
  const { connect } = await import("node:net");
  return new Promise((resolvePort) => {
    const socket = connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      resolvePort(true);
    });
    socket.on("error", () => resolvePort(false));
    socket.setTimeout(800, () => {
      socket.destroy();
      resolvePort(false);
    });
  });
}
import QRCode from "qrcode";
