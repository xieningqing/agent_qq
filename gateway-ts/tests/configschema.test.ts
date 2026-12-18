import { describe, expect, it } from "vitest";
import { validatePatch } from "../src/configschema.js";

describe("mcp server config validation", () => {
  it("keeps args, which define the filesystem sandbox root", () => {
    const result = validatePatch({
      mcp_servers: [
        {
          name: "sysfile",
          transport: "stdio",
          endpoint: "mcp-servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js",
          args: ["data/sandbox"],
          allowed_tiers: ["owner"],
          group_visibility: "private_reply",
          enabled: true,
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const server = (result.patch.mcp_servers as any[])[0];
      expect(server.args).toEqual(["data/sandbox"]);
      expect(server.group_visibility).toBe("private_reply");
      expect(server.allowed_tiers).toEqual(["owner"]);
    }
  });

  it("keeps command/cwd form as well as endpoint form", () => {
    const result = validatePatch({
      mcp_servers: [
        { name: "custom", transport: "stdio", command: "npx", args: ["-y", "some-server"], cwd: "tools" },
      ],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const server = (result.patch.mcp_servers as any[])[0];
      expect(server.command).toBe("npx");
      expect(server.cwd).toBe("tools");
    }
  });

  it("rejects an unknown tier on an mcp server", () => {
    const result = validatePatch({
      mcp_servers: [
        { name: "x", transport: "stdio", endpoint: "a.js", allowed_tiers: ["admin"] },
      ],
    });
    expect(result.ok).toBe(false);
  });
});
