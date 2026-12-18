import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PluginLoader } from "../src/plugins/loader.js";
import { ToolRegistry } from "../src/registry.js";

const dirs: string[] = [];

function makePluginRoot(name: string, toolName: string): string {
  // Use a repo-local temp dir: the system temp path on this machine is a
  // Windows 8.3 short name (ADMINI~1) that the module loader cannot resolve.
  const tmpRoot = join(dirname(fileURLToPath(import.meta.url)), ".tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const root = mkdtempSync(join(tmpRoot, "plugins-"));
  dirs.push(root);
  const pluginDir = join(root, name);
  mkdirSync(pluginDir);
  writeFileSync(
    join(pluginDir, "plugin.yaml"),
    `name: ${name}\nversion: 0.1.0\nentry: index.mjs\n`,
    "utf8",
  );
  writeFileSync(
    join(pluginDir, "index.mjs"),
    `export function register(api) {
  api.registerTool({
    name: "${toolName}",
    description: "t",
    parameters: { type: "object", properties: {} },
    tiers: ["owner"],
    available: true,
    async handler() { return {}; },
  });
}
`,
    "utf8",
  );
  return root;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("PluginLoader", () => {
  it("loads a plugin and registers its tools", async () => {
    const root = makePluginRoot("demo", "demo_tool");
    const registry = new ToolRegistry();
    const loader = new PluginLoader(registry, root);
    await loader.loadAll();
    expect(registry.list().map((t) => t.name)).toContain("demo_tool");
    expect(loader.list()[0].name).toBe("demo");
  });

  it("unloads a plugin and releases its tools", async () => {
    const root = makePluginRoot("demo", "demo_tool");
    const registry = new ToolRegistry();
    const loader = new PluginLoader(registry, root);
    await loader.loadAll();
    await loader.unload("demo");
    expect(registry.list().map((t) => t.name)).not.toContain("demo_tool");
  });

  it("marks a plugin's tools as coming from that plugin", async () => {
    const root = makePluginRoot("demo", "demo_tool");
    const registry = new ToolRegistry();
    const loader = new PluginLoader(registry, root);
    await loader.loadAll();
    const tool = registry.list().find((t) => t.name === "demo_tool");
    expect(tool?.source).toBe("plugin");
  });

  it("releases tools whose plugin directory was deleted", async () => {
    const root = makePluginRoot("gone", "gone_tool");
    const registry = new ToolRegistry();
    const loader = new PluginLoader(registry, root);
    await loader.loadAll();
    expect(registry.list().map((t) => t.name)).toContain("gone_tool");

    rmSync(join(root, "gone"), { recursive: true, force: true });
    await (loader as unknown as { scan: () => Promise<void> }).scan();

    expect(registry.list().map((t) => t.name)).not.toContain("gone_tool");
    expect(loader.list()).toHaveLength(0);
  });
});
