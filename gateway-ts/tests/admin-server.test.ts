import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildAdminServer } from "../src/admin/server.js";
import { defaultConfig, type GatewayConfig } from "../src/config.js";
import type { AgentHeartbeat } from "../src/heartbeat.js";
import type { Pipeline } from "../src/pipeline.js";
import type { PluginLoader } from "../src/plugins/loader.js";
import type { ToolRegistry } from "../src/registry.js";
import type { Scheduler } from "../src/scheduler.js";

let app: FastifyInstance | null = null;

afterEach(async () => {
  await app?.close();
  app = null;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function buildHarness(authToken = "", nonebot?: GatewayConfig["nonebot"], configPath = "", authPath = "") {
  const config = defaultConfig();
  config.server.auth_token = authToken;
  if (nonebot) config.nonebot = nonebot;
  const calls: Array<{ page: number; pageSize: number; userId?: string }> = [];

  const pipeline = {
    agentMemoryPage: async (params: { page: number; pageSize: number; userId?: string }) => {
      calls.push(params);
      return {
        entries: [{ id: "m1", user_id: params.userId ?? "10001" }],
        page: params.page,
        page_size: params.pageSize,
        total: 1,
        total_pages: 1,
      };
    },
    agentSessionWindow: async (sessionKey: string) => ({
      key: sessionKey,
      surface: "private",
      messages: [{ role: "user", content: "hello" }],
    }),
    // /health reads these; a bare stub Object would 500 the probe.
    onebotConnected: () => true,
    loginInfo: async () => null,
  } as unknown as Pipeline;

  const registry = { list: () => [], version: () => "test" } as unknown as ToolRegistry;
  const heartbeat = { status: () => ({ status: "healthy" }) } as unknown as AgentHeartbeat;

  app = buildAdminServer({
    config,
    configPath,
    authPath: authPath || join(mkdtempSync(join(tmpdir(), "agent-qq-auth-")), "admin-auth.json"),
    registry,
    plugins: {} as PluginLoader,
    pipeline,
    scheduler: {} as Scheduler,
    heartbeat,
    onConfigChange: () => {},
    startedAt: Date.now(),
  });
  return { app, calls };
}

describe("admin memory pagination route", () => {
  it("serves the bare memory path with page query parameters", async () => {
    const harness = buildHarness();
    const res = await harness.app.inject({
      method: "GET",
      url: "/v1/agent/memory?page=2&page_size=5&user_id=10001",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ page: 2, page_size: 5, total: 1, total_pages: 1 });
    expect(harness.calls).toEqual([{ page: 2, pageSize: 5, userId: "10001" }]);
  });

  it("rejects an invalid page size instead of passing it to the agent", async () => {
    const harness = buildHarness();
    const res = await harness.app.inject({
      method: "GET",
      url: "/v1/agent/memory?page=1&page_size=999",
    });

    expect(res.statusCode).toBe(400);
    expect(harness.calls).toEqual([]);
  });
});

describe("admin session window route", () => {
  it("passes the URL-encoded session key through to the agent", async () => {
    const harness = buildHarness();
    const res = await harness.app.inject({
      method: "GET",
      url: "/v1/agent/sessions/dm%3A10001",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      key: "dm:10001",
      messages: [{ role: "user", content: "hello" }],
    });
  });
});

describe("admin auth token", () => {
  it("leaves the API open when no token is configured", async () => {
    const harness = buildHarness("");
    const res = await harness.app.inject({ method: "GET", url: "/v1/config" });
    expect(res.statusCode).toBe(200);
  });

  it("rejects API calls without the token once one is set", async () => {
    const harness = buildHarness("s3cret");
    const res = await harness.app.inject({ method: "GET", url: "/v1/config" });
    expect(res.statusCode).toBe(401);
  });

  it("accepts the bearer token the admin page sends", async () => {
    // The page reads ?access_token=… , stores it, and sends it as a header.
    // Without this the whole UI 401s the moment auth_token is configured.
    const harness = buildHarness("s3cret");
    const res = await harness.app.inject({
      method: "GET",
      url: "/v1/config",
      headers: { authorization: "Bearer s3cret" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("keeps /health open for probes", async () => {
    const harness = buildHarness("s3cret");
    const res = await harness.app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
  });
});

describe("admin account authentication", () => {
  it("initializes once and uses an HttpOnly session cookie", async () => {
    const harness = buildHarness("internal-service-token");
    const before = await harness.app.inject({ url: "/v1/admin/auth/state" });
    expect(before.json()).toMatchObject({ initialized: false, authenticated: false, bootstrap_required: true });
    const setup = await harness.app.inject({
      method: "POST",
      url: "/v1/admin/auth/setup",
      payload: { username: "owner", password: "long-password-123" },
    });
    expect(setup.statusCode).toBe(200);
    const cookie = String(setup.headers["set-cookie"]);
    expect(cookie).toContain("agent_qq_admin=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const state = await harness.app.inject({
      url: "/v1/admin/auth/state",
      headers: { cookie: cookie.split(";")[0] },
    });
    expect(state.json()).toMatchObject({ initialized: true, authenticated: true, username: "owner" });
    const api = await harness.app.inject({
      url: "/v1/config",
      headers: { cookie: cookie.split(";")[0] },
    });
    expect(api.statusCode).toBe(200);
    const duplicate = await harness.app.inject({
      method: "POST",
      url: "/v1/admin/auth/setup",
      payload: { username: "other", password: "another-password-123" },
    });
    expect(duplicate.statusCode).toBe(409);
  });

  it("rejects bad passwords and supports a clean logout", async () => {
    const harness = buildHarness("");
    const setup = await harness.app.inject({
      method: "POST",
      url: "/v1/admin/auth/setup",
      payload: { username: "owner", password: "long-password-123" },
    });
    const cookie = String(setup.headers["set-cookie"]).split(";")[0];
    const wrong = await harness.app.inject({
      method: "POST",
      url: "/v1/admin/auth/login",
      payload: { username: "owner", password: "wrong-password" },
    });
    expect(wrong.statusCode).toBe(401);
    const logout = await harness.app.inject({
      method: "POST",
      url: "/v1/admin/auth/logout",
      headers: { cookie },
    });
    expect(logout.headers["set-cookie"]).toContain("Max-Age=0");
  });

  it("does not silently treat a corrupt admin file as a fresh setup", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-qq-auth-corrupt-"));
    const authPath = join(root, "admin-auth.json");
    writeFileSync(authPath, "{not-json", "utf8");
    try {
      const harness = buildHarness("", undefined, "", authPath);
      const state = await harness.app.inject({ url: "/v1/admin/auth/state" });
      expect(state.json()).toMatchObject({ initialized: true, authenticated: false });
      expect(state.json().error).toContain("无法读取");
      const login = await harness.app.inject({
        method: "POST",
        url: "/v1/admin/auth/login",
        payload: { username: "owner", password: "long-password-123" },
      });
      expect(login.statusCode).toBe(503);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("setup status", () => {
  it("reports admin initialization and keeps partial failures visible", async () => {
    const harness = buildHarness("");
    const before = await harness.app.inject({ url: "/v1/setup/status" });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({
      completed: false,
      steps: expect.arrayContaining([
        expect.objectContaining({ id: "admin", done: false }),
        expect.objectContaining({ id: "model", done: false }),
        expect.objectContaining({ id: "qq", done: false }),
      ]),
    });
    await harness.app.inject({
      method: "POST",
      url: "/v1/admin/auth/setup",
      payload: { username: "owner", password: "long-password-123" },
    });
    const after = await harness.app.inject({ url: "/v1/setup/status" });
    expect(after.json().steps).toContainEqual(expect.objectContaining({ id: "admin", done: true }));
  });

  it("does not mark setup complete until an owner is configured", async () => {
    const harness = buildHarness("");
    const initial = await harness.app.inject({ url: "/v1/setup/status" });
    expect(initial.json().completed).toBe(false);
    expect(initial.json().steps).toContainEqual(expect.objectContaining({ id: "owner", done: false }));
  });
});

describe("NapCat QR-code proxy", () => {
  it("returns the newly refreshed QR without requiring another upstream read", async () => {
    vi.stubEnv("NAPCAT_WEBUI_URL", "http://napcat:6099");
    vi.stubEnv("NAPCAT_WEBUI_TOKEN", "test-webui-token");
    vi.stubEnv("NAPCAT_WEBUI_CONFIG", "");
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/login")) return Response.json({ code: 0, data: { Credential: "session" } });
      expect(url).toBe("http://napcat:6099/api/QQLogin/RefreshQRcode");
      return Response.json({ code: 0, data: { qrcodeurl: "https://example.invalid/new-qr" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const harness = buildHarness();
    const res = await harness.app.inject({ method: "POST", url: "/v1/napcat/qrcode/refresh" });
    expect(res.json()).toMatchObject({ ok: true, restarting: false, svg: expect.stringContaining("<svg") });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports QQ login separately from the OneBot connection", async () => {
    vi.stubEnv("NAPCAT_WEBUI_URL", "http://napcat:6099");
    vi.stubEnv("NAPCAT_WEBUI_TOKEN", "test-webui-token");
    vi.stubEnv("NAPCAT_WEBUI_CONFIG", "");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/auth/login")) return Response.json({ code: 0, data: { Credential: "session" } });
      if (url.endsWith("/GetQQLoginQrcode")) return Response.json({ code: -1, message: "QQ Is Logined" });
      expect(url).toBe("http://napcat:6099/api/QQLogin/CheckLoginStatus");
      return Response.json({ code: 0, data: { isLogin: true } });
    }));
    const res = await buildHarness().app.inject({ url: "/v1/napcat/qrcode" });
    expect(res.json()).toMatchObject({ ok: false, state: "logged_in" });
  });

  it("treats a logged-in but offline QQ as logged in instead of showing a QR", async () => {
    vi.stubEnv("NAPCAT_WEBUI_URL", "http://napcat:6099");
    vi.stubEnv("NAPCAT_WEBUI_TOKEN", "test-webui-token");
    vi.stubEnv("NAPCAT_WEBUI_CONFIG", "");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/auth/login")) return Response.json({ code: 0, data: { Credential: "session" } });
      if (url.endsWith("/CheckLoginStatus")) {
        return Response.json({ code: 0, data: { isLogin: false, isOffline: true, loginPhase: "offline" } });
      }
      if (url.endsWith("/GetQQLoginQrcode")) {
        return Response.json({ code: -1, message: "QQ Is Logined" });
      }
      throw new Error(`unexpected url ${url}`);
    }));
    const harness = buildHarness();
    const login = await harness.app.inject({ url: "/v1/napcat/login-status" });
    expect(login.json()).toMatchObject({
      ok: true,
      isLogin: false,
      isOffline: true,
      loggedIn: true,
      state: "offline",
    });
    const qr = await harness.app.inject({ url: "/v1/napcat/qrcode" });
    expect(qr.json()).toMatchObject({ ok: false, state: "offline" });
    expect(qr.json().error).toContain("自动重连");
    expect(qr.json().error).toContain("不需要重新扫码");
  });
  it("exchanges the WebUI token server-side and renews rejected credentials", async () => {
    vi.stubEnv("NAPCAT_WEBUI_URL", "http://napcat:6099");
    vi.stubEnv("NAPCAT_WEBUI_TOKEN", "test-webui-token");
    vi.stubEnv("NAPCAT_WEBUI_CONFIG", "");
    let logins = 0;
    let reads = 0;
    const fetchMock = vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith("/api/auth/login")) {
        expect(options.headers).not.toHaveProperty("Authorization");
        expect(JSON.parse(String(options.body))).toEqual({
          hash: createHash("sha256").update("test-webui-token.napcat").digest("hex"),
        });
        return Response.json({ code: 0, data: { Credential: `session-${++logins}` } });
      }
      expect(url).toBe("http://napcat:6099/api/QQLogin/GetQQLoginQrcode");
      expect(options.headers).toMatchObject({ Authorization: `Bearer session-${logins}` });
      if (++reads === 2) return Response.json({ code: -1, message: "Unauthorized" });
      return Response.json({ code: 0, data: { qrcode: "https://example.invalid/qr" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const harness = buildHarness("s3cret");
    const url = "/v1/napcat/qrcode";
    const headers = { authorization: "Bearer s3cret" };
    expect((await harness.app.inject({ url })).statusCode).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    for (const attempt of [1, 2]) {
      const res = await harness.app.inject({ url, headers });
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.json()).toEqual({ ok: true, svg: expect.stringContaining("<svg") });
      expect(logins).toBe(attempt);
    }
    expect(reads).toBe(3);
  });

  it("distinguishes a rejected WebUI token from a missing QR code", async () => {
    vi.stubEnv("NAPCAT_WEBUI_URL", "http://napcat:6099");
    vi.stubEnv("NAPCAT_WEBUI_TOKEN", "test-webui-token");
    vi.stubEnv("NAPCAT_WEBUI_CONFIG", "");
    const fetchMock = vi.fn(async () => Response.json({ code: -1, message: "token is invalid" }));
    vi.stubGlobal("fetch", fetchMock);
    const harness = buildHarness();
    const res = await harness.app.inject({ url: "/v1/napcat/qrcode" });
    expect(res.json()).toMatchObject({ ok: false, state: "error" });
    expect(res.json().error).toContain("Token 不匹配");
    expect(res.body).not.toContain("test-webui-token");
    await harness.app.inject({ url: "/v1/napcat/qrcode" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("system status", () => {
  it("uses the NoneBot OneBot health route and reports Docker deployment", async () => {
    vi.stubEnv("ENABLE_DOCKER_CONTROLS", "false");
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("http://nonebot:8080/onebot/health");
      return Response.json({ ok: true, onebot_connected: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const harness = buildHarness("test-admin-token", {
      enabled: true, url: "http://nonebot:8080", token: "test-bridge-token",
    });
    const url = "/v1/system/status";
    expect((await harness.app.inject({ url })).statusCode).toBe(401);
    const res = await harness.app.inject({ url, headers: { authorization: "Bearer test-admin-token" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().nonebot).toMatchObject({ configured: true, reachable: true, connected: true });
    expect(res.json().docker).toMatchObject({ controls: false, containers: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("configuration persistence failures", () => {
  it("keeps live permissions unchanged when writing fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-qq-save-"));
    const target = join(root, "directory");
    mkdirSync(target);
    try {
      const harness = buildHarness("", undefined, target);
      const saved = await harness.app.inject({
        method: "PUT", url: "/v1/config", payload: { permission: { whitelist: ["20002"] } },
      });
      expect(saved.statusCode).toBe(500);
      const current = await harness.app.inject({ url: "/v1/config" });
      expect(current.json().permission.whitelist).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
