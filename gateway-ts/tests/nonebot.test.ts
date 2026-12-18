import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildAdminServer } from "../src/admin/server.js";
import { defaultConfig } from "../src/config.js";
import { buildTextMessage } from "../src/onebot/client.js";
import { NoneBotTransport } from "../src/nonebot/transport.js";
import type { Pipeline } from "../src/pipeline.js";
import type { PluginLoader } from "../src/plugins/loader.js";
import type { Scheduler } from "../src/scheduler.js";
import type { ToolRegistry } from "../src/registry.js";
import type { AgentHeartbeat } from "../src/heartbeat.js";

let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

function harness() {
  const config = defaultConfig();
  config.server.auth_token = "bridge-secret";
  config.nonebot = { enabled: true, url: "http://nonebot:8080", token: "bridge-secret" };
  const events: unknown[] = [];
  const heartbeats: unknown[] = [];
  const pipeline = {
    onebotConnected: () => true,
    loginInfo: async () => ({ user_id: "10001", nickname: "tester" }),
    handleEvent: async (event: unknown) => { events.push(event); },
    markHeartbeat: (connected: boolean, login: unknown) => { heartbeats.push({ connected, login }); },
  } as unknown as Pipeline;
  app = buildAdminServer({
    config,
    configPath: "",
    registry: { list: () => [], version: () => "test" } as unknown as ToolRegistry,
    plugins: {} as PluginLoader,
    pipeline,
    scheduler: {} as Scheduler,
    heartbeat: { status: () => ({ status: "healthy" }) } as unknown as AgentHeartbeat,
    onConfigChange: () => {},
    startedAt: Date.now(),
  });
  return { app, events, heartbeats };
}

describe("NoneBot bridge", () => {
  it("requires the configured admin token", async () => {
    const { app } = harness();
    const res = await app.inject({ method: "POST", url: "/v1/nonebot/event", payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it("accepts the bridge token when the admin token is empty", async () => {
    const config = defaultConfig();
    config.nonebot = { enabled: true, url: "http://nonebot:8080", token: "bridge-only" };
    const pipeline = { onebotConnected: () => false, loginInfo: async () => null, handleEvent: async () => {} } as unknown as Pipeline;
    app = buildAdminServer({
      config, configPath: "", pipeline,
      registry: { list: () => [], version: () => "test" } as unknown as ToolRegistry,
      plugins: {} as PluginLoader, scheduler: {} as Scheduler,
      heartbeat: { status: () => ({ status: "healthy" }) } as unknown as AgentHeartbeat,
      onConfigChange: () => {}, startedAt: Date.now(),
    });
    const event = { post_type: "message", message_type: "private", user_id: 1, message: "hello" };
    expect((await app.inject({ method: "POST", url: "/v1/nonebot/event", payload: event })).statusCode).toBe(401);
    expect((await app.inject({
      method: "POST", url: "/v1/nonebot/event", payload: event,
      headers: { authorization: "Bearer bridge-only" },
    })).statusCode).toBe(200);
  });

  it("forwards a valid OneBot event to the pipeline", async () => {
    const { app, events } = harness();
    const event = { post_type: "message", message_type: "private", user_id: 10001, message: "hello" };
    const res = await app.inject({
      method: "POST",
      url: "/v1/nonebot/event",
      headers: { authorization: "Bearer bridge-secret" },
      payload: event,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(events).toEqual([event]);
  });

  it("rejects malformed events", async () => {
    const { app } = harness();
    const res = await app.inject({
      method: "POST",
      url: "/v1/nonebot/event",
      headers: { authorization: "Bearer bridge-secret" },
      payload: [],
    });
    expect(res.statusCode).toBe(400);
  });

  it("accepts NoneBot heartbeat state", async () => {
    const { app, heartbeats } = harness();
    const login = { user_id: 10001, nickname: "tester" };
    const res = await app.inject({
      method: "POST",
      url: "/v1/nonebot/heartbeat",
      headers: { authorization: "Bearer bridge-secret" },
      payload: { connected: true, login },
    });
    expect(res.statusCode).toBe(200);
    expect(heartbeats).toEqual([{ connected: true, login: { user_id: "10001", nickname: "tester" } }]);
  });

  it("reports bridge mode in the account status", async () => {
    const { app } = harness();
    const res = await app.inject({
      method: "GET",
      url: "/v1/napcat/status",
      headers: { authorization: "Bearer bridge-secret" },
    });
    expect(res.json()).toMatchObject({ mode: "nonebot", installed: true, running: true, onebot_connected: true });
  });
});

describe("NoneBotTransport", () => {
  it("sends authenticated OneBot actions to NoneBot", async () => {
    const original = globalThis.fetch;
    let captured: { url: string; headers: Headers; body: any } | null = null;
    globalThis.fetch = async (url, init) => {
      captured = { url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
      return new Response(JSON.stringify({ ok: true, data: { message_id: 42 } }), { status: 200 });
    };
    try {
      const transport = new NoneBotTransport({ enabled: true, url: "http://nonebot:8080/", token: "secret" });
      expect(await transport.sendPrivate("10001", "hello")).toBe("42");
      expect(captured).toMatchObject({
        url: "http://nonebot:8080/onebot/action",
        body: { action: "send_private_msg", params: { user_id: 10001, message: "hello" } },
      });
      expect(captured!.headers.get("authorization")).toBe("Bearer secret");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("expires heartbeat connectivity and uses the heartbeat login", async () => {
    const transport = new NoneBotTransport({ enabled: true, url: "http://nonebot:8080", token: "secret" });
    expect(transport.connected).toBe(false);
    transport.markHeartbeat(true, { user_id: "10001", nickname: "tester" });
    expect(transport.connected).toBe(true);
    expect(await transport.loginInfo()).toEqual({ user_id: "10001", nickname: "tester" });
    transport.markHeartbeat(false);
    expect(transport.connected).toBe(false);
  });

  it("keeps a space between the at segment and group reply text", async () => {
    const original = globalThis.fetch;
    let captured: any = null;
    globalThis.fetch = async (_url, init) => {
      captured = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ ok: true, data: { message_id: 9 } }), { status: 200 });
    };
    try {
      const transport = new NoneBotTransport({ enabled: true, url: "http://nonebot:8080", token: "secret" });
      expect(await transport.sendGroup("12345", "你好", "42")).toBe("9");
      expect(captured.params.message).toEqual([
        { type: "at", data: { qq: "42" } },
        { type: "text", data: { text: " 你好" } },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("OneBot direct reply formatting", () => {
  it("adds a single leading space after an at mention without doubling existing spaces", () => {
    expect(buildTextMessage("你好", "42")).toEqual([
      { type: "at", data: { qq: "42" } },
      { type: "text", data: { text: " 你好" } },
    ]);
    expect(buildTextMessage(" 你好", "42")).toEqual([
      { type: "at", data: { qq: "42" } },
      { type: "text", data: { text: " 你好" } },
    ]);
    expect(buildTextMessage("看图", "42", "http://img")).toEqual([
      { type: "image", data: { url: "http://img" } },
      { type: "at", data: { qq: "42" } },
      { type: "text", data: { text: " 看图" } },
    ]);
    expect(buildTextMessage("你好")).toBe("你好");
  });
});
