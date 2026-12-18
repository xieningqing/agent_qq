import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.js";
import {
  isToolAllowed,
  resolveGroupPrincipalFor,
  resolvePrivatePrincipal,
} from "../src/permission.js";
import { sendFile } from "../src/tools/builtin.js";

function configWith(overrides: { owner?: string[]; whitelist?: string[]; groups?: Record<string, any> }) {
  const cfg = defaultConfig();
  cfg.permission.owner_qq = overrides.owner ?? [];
  cfg.permission.whitelist = overrides.whitelist ?? [];
  cfg.permission.group_policy = overrides.groups ?? {};
  return cfg;
}

describe("private principals", () => {
  it("matches owner by QQ number, not nickname", () => {
    const cfg = configWith({ owner: ["10001"] });
    expect(resolvePrivatePrincipal("10001", cfg).tier).toBe("owner");
    expect(resolvePrivatePrincipal("99999", cfg).tier).toBe("public");
  });

  it("gives whitelisted users authorized tier", () => {
    const cfg = configWith({ whitelist: ["20002"] });
    expect(resolvePrivatePrincipal("20002", cfg).tier).toBe("authorized");
  });

  it("restricts public callers to base tools", () => {
    const cfg = configWith({});
    const p = resolvePrivatePrincipal("30003", cfg);
    expect(p.tier).toBe("public");
    expect(p.allowed_tools).toEqual(["get_weather", "get_time"]);
  });

  it("leaves owner and authorized unrestricted", () => {
    const cfg = configWith({ owner: ["1"], whitelist: ["2"] });
    expect(resolvePrivatePrincipal("1", cfg).allowed_tools).toBeNull();
    expect(resolvePrivatePrincipal("2", cfg).allowed_tools).toBeNull();
  });
});

describe("group principals", () => {
  it("defaults unknown groups to public", () => {
    const cfg = configWith({});
    const p = resolveGroupPrincipalFor("555", "30003", cfg);
    expect(p.tier).toBe("public");
    expect(p.allowed_tools).toEqual(["get_weather", "get_time"]);
  });

  it("upgrades a configured group and can narrow its tools", () => {
    const cfg = configWith({ groups: { "555": { tier: "authorized", tools: ["get_weather"] } } });
    const p = resolveGroupPrincipalFor("555", "30003", cfg);
    expect(p.tier).toBe("authorized");
    expect(p.allowed_tools).toEqual(["get_weather"]);
  });

  it("does not leak another group's policy", () => {
    const cfg = configWith({ groups: { "555": { tier: "authorized" } } });
    expect(resolveGroupPrincipalFor("666", "30003", cfg).tier).toBe("public");
  });

  it("keeps the owner's global tier inside a group", () => {
    const cfg = configWith({ owner: ["10001"] });
    const p = resolveGroupPrincipalFor("555", "10001", cfg);
    expect(p.tier).toBe("owner");
    expect(p.allowed_tools).toBeNull();
  });

  it("does not let a group policy downgrade the owner", () => {
    const cfg = configWith({
      owner: ["10001"],
      groups: { "555": { tier: "public", tools: ["get_weather"] } },
    });
    const p = resolveGroupPrincipalFor("555", "10001", cfg);
    expect(p.tier).toBe("owner");
    expect(p.allowed_tools).toBeNull();
  });

  it("still applies the group policy to non-owners", () => {
    const cfg = configWith({
      owner: ["10001"],
      groups: { "555": { tier: "authorized", tools: ["get_weather"] } },
    });
    const p = resolveGroupPrincipalFor("555", "30003", cfg);
    expect(p.tier).toBe("authorized");
    expect(p.allowed_tools).toEqual(["get_weather"]);
  });

  it("sends files to the group when an authorized owner uses send_file", () => {
    expect(sendFile.group_visibility).toBe("public");
  });
});

describe("global tool switches", () => {
  it("switches a tool off for every tier at once", () => {
    const cfg = configWith({ owner: ["1"], whitelist: ["2"] });
    cfg.permission.disabled_tools = ["send_file"];
    for (const qq of ["1", "2", "3"]) {
      expect(resolvePrivatePrincipal(qq, cfg).disabled_tools).toContain("send_file");
    }
  });

  it("does not disable a tool that is not listed", () => {
    const cfg = configWith({ owner: ["1"] });
    cfg.permission.disabled_tools = ["send_file"];
    const p = resolvePrivatePrincipal("1", cfg);
    expect(isToolAllowed("get_weather", ["owner"], p)).toBe(true);
    expect(isToolAllowed("send_file", ["owner"], p)).toBe(false);
  });

  it("overrides even an owner's unrestricted tier", () => {
    const cfg = configWith({ owner: ["1"] });
    cfg.permission.disabled_tools = ["sysfile__write_file"];
    const p = resolvePrivatePrincipal("1", cfg);
    // owner has allowed_tools === null, so only the global switch can stop it.
    expect(p.allowed_tools).toBeNull();
    expect(isToolAllowed("sysfile__write_file", ["owner"], p)).toBe(false);
  });

  it("applies inside groups as well", () => {
    const cfg = configWith({
      owner: ["1"],
      groups: { "555": { tier: "authorized", tools: ["get_weather"] } },
    });
    cfg.permission.disabled_tools = ["get_weather"];
    const p = resolveGroupPrincipalFor("555", "1", cfg);
    expect(isToolAllowed("get_weather", ["owner"], p)).toBe(false);
  });

  it("defaults to an empty list, keeping everything on", () => {
    const cfg = configWith({});
    expect(cfg.permission.disabled_tools).toEqual([]);
    expect(resolvePrivatePrincipal("9", cfg).disabled_tools).toEqual([]);
  });
});

describe("per-user tool switches", () => {
  it("applies only to the person it names", () => {
    const cfg = configWith({ owner: ["1"], whitelist: ["2"] });
    cfg.permission.user_policy = { "1": { disabled_tools: ["send_file"] } };
    const alice = resolvePrivatePrincipal("1", cfg);
    const bob = resolvePrivatePrincipal("2", cfg);
    expect(isToolAllowed("send_file", ["owner"], alice)).toBe(false);
    expect(isToolAllowed("send_file", ["authorized"], bob)).toBe(true);
  });

  it("stacks with the global list instead of replacing it", () => {
    const cfg = configWith({ owner: ["1"] });
    cfg.permission.disabled_tools = ["get_weather"];
    cfg.permission.user_policy = { "1": { disabled_tools: ["send_file"] } };
    const p = resolvePrivatePrincipal("1", cfg);
    expect(p.disabled_tools).toContain("get_weather");
    expect(p.disabled_tools).toContain("send_file");
  });

  it("does not duplicate a tool disabled in both places", () => {
    const cfg = configWith({ owner: ["1"] });
    cfg.permission.disabled_tools = ["send_file"];
    cfg.permission.user_policy = { "1": { disabled_tools: ["send_file"] } };
    const p = resolvePrivatePrincipal("1", cfg);
    expect(p.disabled_tools.filter(n => n === "send_file")).toHaveLength(1);
  });

  it("follows the sender into groups", () => {
    const cfg = configWith({
      owner: ["1"],
      groups: { "555": { tier: "authorized" } },
    });
    cfg.permission.user_policy = { "1": { disabled_tools: ["send_file"] } };
    // An owner who disabled a tool must not regain it by speaking in a group.
    const p = resolveGroupPrincipalFor("555", "1", cfg);
    expect(isToolAllowed("send_file", ["owner"], p)).toBe(false);
  });

  it("leaves other groups' members untouched", () => {
    const cfg = configWith({ groups: { "555": { tier: "authorized" } } });
    cfg.permission.user_policy = { "1": { disabled_tools: ["send_file"] } };
    const other = resolveGroupPrincipalFor("555", "2", cfg);
    expect(isToolAllowed("send_file", ["authorized"], other)).toBe(true);
  });

  it("defaults to no personal policy", () => {
    const cfg = configWith({ owner: ["1"] });
    expect(cfg.permission.user_policy).toEqual({});
    expect(resolvePrivatePrincipal("1", cfg).disabled_tools).toEqual([]);
  });
});

describe("scheduled tasks respect the switches", () => {
  /**
   * The scheduler builds its own message instead of going through the pipeline.
   * It used to pass the denylist only to the schema query, so MCP tools - which
   * are filtered agent-side from the message - stayed available to a task even
   * when the operator had switched them off.
   */
  const source = readFileSync(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );

  it("passes the denylist to the tool query", () => {
    expect(source).toMatch(/schemasFor\(\{[\s\S]{0,240}?disabled_tools/);
  });

  it("passes the denylist on the message the agent filters against", () => {
    expect(source).toMatch(/disabled_tools:\s*config\.permission\.disabled_tools/);
  });
});
