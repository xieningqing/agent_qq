import { createHash } from "node:crypto";
import { log } from "./logger.js";
import { isToolAllowed, type Principal } from "./permission.js";
import type { ToolContext, ToolDefinition, ToolSchema } from "./types.js";

/**
 * Central tool registry. Agent-py holds the definition of record for schemas;
 * this registry owns execution and reports a version hash so the agent knows
 * when to re-pull the list.
 */
export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private inFlight = new Map<string, number>();
  private draining = new Set<string>();

  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`tool already registered: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    log.debug("tool registered", { tool: tool.name, source: tool.source });
  }

  /** Unregisters instantly, used for tests and startup resets. */
  unregister(name: string): void {
    this.tools.delete(name);
    this.inFlight.delete(name);
  }

  /**
   * Graceful removal: stop accepting new calls, wait for in-flight ones, then
   * release. Without this, hot-reload can pull a plugin out from under a call.
   */
  async drainAndUnregister(name: string, timeoutMs = 10000): Promise<boolean> {
    if (!this.tools.has(name)) return true;
    this.draining.add(name);
    const deadline = Date.now() + timeoutMs;
    while ((this.inFlight.get(name) ?? 0) > 0) {
      if (Date.now() > deadline) {
        log.warn("drain timeout", { tool: name, in_flight: this.inFlight.get(name) });
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const pending = this.inFlight.get(name) ?? 0;
    this.draining.delete(name);
    this.unregister(name);
    log.info("tool unregistered", { tool: name, abandoned_calls: pending });
    return pending === 0;
  }

  async drainAndUnregisterPlugin(pluginName: string, timeoutMs = 10000): Promise<void> {
    const owned = [...this.tools.values()].filter((t) => t.plugin === pluginName);
    for (const tool of owned) await this.drainAndUnregister(tool.name, timeoutMs);
  }

  list(): ToolSchema[] {
    return [...this.tools.values()].map(({ handler, ...rest }) => {
      void handler;
      return rest;
    });
  }

  version(): string {
    const payload = this.list()
      .map((t) => `${t.name}:${t.available}:${JSON.stringify(t.parameters)}`)
      .sort()
      .join("|");
    return createHash("sha256").update(payload).digest("hex").slice(0, 16);
  }

  /** Schemas visible to a caller. Tier filtering happens before the model sees them. */
  schemasFor(principal: Principal): ToolSchema[] {
    return this.list().filter((t) => t.available && isToolAllowed(t.name, t.tiers, principal));
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
    principal: Principal,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, error: `unknown tool: ${name}` };
    if (!tool.available) return { ok: false, error: `tool unavailable: ${name}` };
    if (this.draining.has(name)) return { ok: false, error: `tool is shutting down: ${name}` };
    if (!isToolAllowed(name, tool.tiers, principal)) {
      log.warn("tool denied", { tool: name, tier: principal.tier, requester: ctx.requester_qq });
      return { ok: false, error: `permission denied: ${name}` };
    }
    this.inFlight.set(name, (this.inFlight.get(name) ?? 0) + 1);
    try {
      const result = await tool.handler(args, ctx);
      return { ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error("tool failed", { tool: name, error: message });
      return { ok: false, error: message };
    } finally {
      const left = (this.inFlight.get(name) ?? 1) - 1;
      if (left <= 0) this.inFlight.delete(name);
      else this.inFlight.set(name, left);
    }
  }
}
