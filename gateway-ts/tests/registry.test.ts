import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../src/registry.js";
import type { Principal } from "../src/permission.js";
import type { ToolContext, ToolDefinition } from "../src/types.js";

const ctx: ToolContext = {
  session_key: "dm:1",
  surface: "private",
  requester_qq: "1",
  tier: "public",
  allowed_tools: ["get_weather"],
  group_id: null,
  message_id: "1",
  request_id: "r1",
};

function tool(name: string, tiers: ToolDefinition["tiers"], handler?: ToolDefinition["handler"]): ToolDefinition {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    tiers,
    source: "builtin",
    available: true,
    handler: handler ?? (async () => ({ ok: 1 })),
  };
}

const publicPrincipal: Principal = { tier: "public", allowed_tools: ["get_weather"] };
const ownerPrincipal: Principal = { tier: "owner", allowed_tools: null };

describe("ToolRegistry", () => {
  it("filters schemas by tier so the model never sees a forbidden tool", () => {
    const r = new ToolRegistry();
    r.register(tool("get_weather", ["owner", "authorized", "public"]));
    r.register(tool("shell_exec", ["owner"]));
    const visible = r.schemasFor(publicPrincipal).map((t) => t.name);
    expect(visible).toEqual(["get_weather"]);
    expect(visible).not.toContain("shell_exec");
  });

  it("narrows by the caller allowlist inside a tier", () => {
    const r = new ToolRegistry();
    r.register(tool("get_weather", ["public"]));
    r.register(tool("get_time", ["public"]));
    const visible = r.schemasFor({ tier: "public", allowed_tools: ["get_time"] }).map((t) => t.name);
    expect(visible).toEqual(["get_time"]);
  });

  it("denies execution for a tool outside the caller tier", async () => {
    const r = new ToolRegistry();
    r.register(tool("shell_exec", ["owner"]));
    const res = await r.execute("shell_exec", {}, ctx, publicPrincipal);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("permission denied");
  });

  it("reports unavailable tools instead of executing them", async () => {
    const r = new ToolRegistry();
    r.register({ ...tool("flaky", ["owner"]), available: false });
    const res = await r.execute("flaky", {}, ctx, ownerPrincipal);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("unavailable");
  });

  it("changes version when a tool is added so the agent re-pulls", () => {
    const r = new ToolRegistry();
    const before = r.version();
    r.register(tool("get_weather", ["public"]));
    expect(r.version()).not.toBe(before);
  });
});

describe("hot unload", () => {
  it("waits for in-flight calls before releasing the tool", async () => {
    const r = new ToolRegistry();
    let released = false;
    r.register(
      tool("slow", ["owner"], async () => {
        await new Promise((res) => setTimeout(res, 120));
        released = true;
        return { done: true };
      }),
    );
    const call = r.execute("slow", {}, ctx, ownerPrincipal);
    await new Promise((res) => setTimeout(res, 20));
    const drained = r.drainAndUnregister("slow");
    await call;
    expect(released).toBe(true);
    expect(await drained).toBe(true);
    expect(r.list().map((t) => t.name)).not.toContain("slow");
  });

  it("refuses new calls once draining starts", async () => {
    const r = new ToolRegistry();
    r.register(
      tool("slow", ["owner"], async () => {
        await new Promise((res) => setTimeout(res, 120));
        return {};
      }),
    );
    const first = r.execute("slow", {}, ctx, ownerPrincipal);
    await new Promise((res) => setTimeout(res, 20));
    const draining = r.drainAndUnregister("slow");
    const second = await r.execute("slow", {}, ctx, ownerPrincipal);
    expect(second.ok).toBe(false);
    await first;
    await draining;
  });
});
