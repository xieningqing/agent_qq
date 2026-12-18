import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, loadConfig, mergeConfig } from "../src/config.js";

describe("docker config", () => {
  it("expands environment secrets and rejects an unauthenticated NoneBot bridge", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-qq-config-"));
    const previous = process.env.AGENT_QQ_TEST_TOKEN;
    process.env.AGENT_QQ_TEST_TOKEN = "secret";
    try {
      const target = join(dir, "gateway.yaml");
      writeFileSync(target, [
        "server:",
        "  auth_token: ${AGENT_QQ_TEST_TOKEN}",
        "nonebot:",
        "  enabled: true",
        "  token: ${AGENT_QQ_TEST_TOKEN}",
        "",
      ].join("\n"), "utf8");
      expect(loadConfig(target).config.nonebot).toMatchObject({ enabled: true, token: "secret" });
      writeFileSync(target, "nonebot:\n  enabled: true\n  token: ''\n", "utf8");
      expect(() => loadConfig(target)).toThrow("nonebot.token");
    } finally {
      if (previous === undefined) delete process.env.AGENT_QQ_TEST_TOKEN;
      else process.env.AGENT_QQ_TEST_TOKEN = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("config merge", () => {
  it("keeps sibling fields when a nested object is patched", () => {
    const base = defaultConfig();
    const next = mergeConfig(base, { permission: { owner_qq: ["10001"] } } as any);
    // The bug this guards: a shallow spread drops base_tools and group_policy.
    expect(next.permission.owner_qq).toEqual(["10001"]);
    expect(next.permission.base_tools).toEqual(base.permission.base_tools);
    expect(next.permission.group_policy).toEqual({});
  });

  it("keeps group_policy when only owner_qq changes", () => {
    const base = defaultConfig();
    base.permission.group_policy = { "999": { tier: "authorized" } };
    const next = mergeConfig(base, { permission: { owner_qq: ["10001"] } } as any);
    expect(next.permission.group_policy).toEqual({ "999": { tier: "authorized" } });
  });

  it("preserves sibling top-level sections", () => {
    const base = defaultConfig();
    const next = mergeConfig(base, { rate_limit: { max_requests: 5 } } as any);
    expect(next.rate_limit.max_requests).toBe(5);
    expect(next.rate_limit.window_seconds).toBe(base.rate_limit.window_seconds);
    expect(next.onebot.ws_port).toBe(base.onebot.ws_port);
  });

  it("replaces arrays rather than merging them", () => {
    const base = defaultConfig();
    const next = mergeConfig(base, { permission: { base_tools: ["get_weather"] } } as any);
    expect(next.permission.base_tools).toEqual(["get_weather"]);
  });

  it("ignores undefined and null values instead of erasing config", () => {
    const base = defaultConfig();
    const next = mergeConfig(base, { permission: { owner_qq: undefined }, server: null } as any);
    expect(next.permission.owner_qq).toEqual([]);
    expect(next.server.http_port).toBe(base.server.http_port);
  });

  const policyOpts = { replaceFields: new Set(["user_policy", "group_policy"]) };

  it("clears a policy map when the patch sends an empty object", () => {
    // Deleting the last personal override must be saveable; a plain merge
    // treats {} as "no change" and silently kept the old entry.
    const base = defaultConfig();
    base.permission.user_policy = { "1": { disabled_tools: ["send_file"] } };
    base.permission.group_policy = { "999": { tier: "authorized" } };
    const next = mergeConfig(
      base,
      { permission: { user_policy: {}, group_policy: {} } },
      policyOpts,
    );
    expect(next.permission.user_policy).toEqual({});
    expect(next.permission.group_policy).toEqual({});
  });

  it("removes a single entry instead of resurrecting it", () => {
    // The page always submits the whole map, so deleting one group and sending
    // the rest must drop the deleted key. A deep merge kept it forever.
    const base = defaultConfig();
    base.permission.group_policy = {
      "555": { tier: "authorized" },
      "666": { tier: "authorized" },
    };
    const next = mergeConfig(
      base,
      { permission: { group_policy: { "555": { tier: "authorized" } } } },
      policyOpts,
    );
    expect(Object.keys(next.permission.group_policy)).toEqual(["555"]);

    const base2 = defaultConfig();
    base2.permission.user_policy = {
      "1": { disabled_tools: ["send_file"] },
      "2": { disabled_tools: ["get_weather"] },
    };
    const next2 = mergeConfig(
      base2,
      { permission: { user_policy: { "1": { disabled_tools: ["send_file"] } } } },
      policyOpts,
    );
    expect(Object.keys(next2.permission.user_policy)).toEqual(["1"]);
  });

  it("keeps other maps intact when a clearable map is emptied", () => {
    const base = defaultConfig();
    base.permission.user_policy = { "1": { disabled_tools: ["x"] } };
    const next = mergeConfig(
      base,
      { permission: { user_policy: {}, owner_qq: ["5"] } },
      policyOpts,
    );
    expect(next.permission.user_policy).toEqual({});
    expect(next.permission.owner_qq).toEqual(["5"]);
    expect(next.permission.base_tools).toEqual(base.permission.base_tools);
  });

  it("does not treat an unrelated empty section as a wipe", () => {
    // Only the named policy maps are replaced; an empty onebot object must
    // not erase the existing onebot settings.
    const base = defaultConfig();
    base.onebot.access_token = "keep-me";
    const next = mergeConfig(
      base,
      { onebot: {} },
      policyOpts,
    );
    expect(next.onebot.access_token).toBe("keep-me");
  });
});

describe("default ports", () => {
  it("uses explicit non-default ports for the admin gateway", () => {
    const config = defaultConfig();
    expect(config.server.http_port).toBe(8002);
    expect(config.onebot.ws_port).toBe(3001);
  });
});
