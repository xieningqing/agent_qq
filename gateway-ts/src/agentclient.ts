import { log } from "./logger.js";
import type { GatewayConfig } from "./config.js";
import type { InboundMessage } from "./types.js";

export interface AgentTurnRequest {
  message: InboundMessage;
  tools: unknown[];
  memory?: unknown;
}

export interface AgentTurnResponse {
  text: string;
  tokens_used?: number;
  input_tokens?: number;
  output_tokens?: number;
  model?: string;
  model_id?: string;
  channel_id?: string;
  route_type?: string;
  attempts?: number;
  error?: string;
  error_category?: string;
  cancelled?: boolean;
  estimated_cost?: number | null;
  currency?: string;
  tool_calls?: Array<{ tool: string; args: Record<string, unknown>; group_visibility?: string | null }>;
  images?: string[];
  files?: Array<{ path: string; name?: string; folder?: string }>;
}

/**
 * HTTP client for the Python agent. The gateway never calls an LLM itself.
 * Tool execution flows the other way: agent-py calls the gateway back.
 */
export class AgentClient {
  constructor(private config: Pick<GatewayConfig, "agent">) {}

  update(config: Pick<GatewayConfig, "agent">): void {
    this.config = config;
  }

  private async failure(res: Response): Promise<Error> {
    let detail = "";
    try {
      const body = (await res.json()) as { detail?: string; error?: string };
      detail = String(body?.detail || body?.error || "");
    } catch {
      // Non-JSON error bodies keep the bare status code.
    }
    return new Error(detail ? `agent http ${res.status}: ${detail}` : `agent http ${res.status}`);
  }

  async turn(req: AgentTurnRequest, timeoutMs?: number, signal?: AbortSignal): Promise<AgentTurnResponse> {
    return this.post<AgentTurnResponse>("/v1/turn", req, "POST", timeoutMs, signal);
  }

  /** Asks the agent to re-read MCP config and reconnect its servers. */
  async reloadMcp(): Promise<{ ok: boolean; tools?: unknown[] }> {
    return this.post<{ ok: boolean; tools?: unknown[] }>("/v1/mcp/reload", {});
  }

  async mcpStatus(): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>("/v1/mcp");
  }

  async health(timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>("/health", timeoutMs);
  }

  async memory(userId: string): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>(`/v1/memory/${encodeURIComponent(userId)}`);
  }

  async memoryPage(params: {
    page: number;
    pageSize: number;
    userId?: string;
  }): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({
      page: String(params.page),
      page_size: String(params.pageSize),
    });
    if (params.userId) query.set("user_id", params.userId);
    return this.get<Record<string, unknown>>(`/v1/memory?${query.toString()}`);
  }

  async deleteMemory(userId: string, entryId: string): Promise<Record<string, unknown>> {
    const url = new URL(
      `/v1/memory/${encodeURIComponent(userId)}/${encodeURIComponent(entryId)}`,
      this.config.agent.base_url,
    ).toString();
    const res = await fetch(url, { method: "DELETE", headers: this.headers() });
    if (!res.ok) throw await this.failure(res);
    return (await res.json()) as Record<string, unknown>;
  }

  async sessions(): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>("/v1/sessions");
  }

  async skills(): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>("/v1/skills");
  }

  async createSkill(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>("/v1/skills", payload);
  }

  async updateSkill(skillId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>(
      `/v1/skills/${encodeURIComponent(skillId)}`, payload, "PUT",
    );
  }

  async deleteSkill(skillId: string): Promise<Record<string, unknown>> {
    const url = new URL(`/v1/skills/${encodeURIComponent(skillId)}`, this.config.agent.base_url).toString();
    const res = await fetch(url, { method: "DELETE", headers: this.headers() });
    if (!res.ok) throw await this.failure(res);
    return (await res.json()) as Record<string, unknown>;
  }

  async importSkill(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>("/v1/skills/import", payload);
  }

  async deleteSession(sessionKey: string, surface: string): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>(`/v1/sessions/${encodeURIComponent(sessionKey)}/reset`, { surface });
  }

  async forgetMemory(userId: string): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>(`/v1/memory/${encodeURIComponent(userId)}/forget`, {});
  }

  async sessionWindow(sessionKey: string): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>(
      `/v1/sessions/${encodeURIComponent(sessionKey)}`,
    );
  }

  async agentRecent(limit = 50): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>(`/v1/recent?limit=${limit}`);
  }

  async models(): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>("/v1/models");
  }

  async modelHealth(): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>("/v1/model-health");
  }

  async routePreview(taskType: string): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>(`/v1/route?task_type=${encodeURIComponent(taskType)}`);
  }

  async agentConfig(): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>("/v1/config");
  }

  async updateAgentConfig(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>("/v1/config", patch, "PUT");
  }

  async testLlm(payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>("/v1/config/test-llm", payload);
  }

  async fetchChannelModels(payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>("/v1/config/models", payload);
  }

  async secrets(): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>("/v1/secrets");
  }

  async migrateSecrets(): Promise<Record<string, unknown>> {
    return this.post<Record<string, unknown>>("/v1/secrets/migrate", {});
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.config.agent.auth_token) {
      h.authorization = `Bearer ${this.config.agent.auth_token}`;
    }
    return h;
  }

  private async get<T>(path: string, timeoutMs = this.config.agent.timeout_ms): Promise<T> {
    const url = new URL(path, this.config.agent.base_url).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: this.headers(), signal: controller.signal });
      if (!res.ok) throw await this.failure(res);
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private async post<T>(path: string, body: unknown, method = "POST", timeoutOverrideMs?: number, externalSignal?: AbortSignal): Promise<T> {
    const url = new URL(path, this.config.agent.base_url).toString();
    const controller = new AbortController();
    const timeout = timeoutOverrideMs && timeoutOverrideMs > 0 ? timeoutOverrideMs : this.config.agent.timeout_ms;
    const timer = setTimeout(() => controller.abort(), timeout);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const res = await fetch(url, {
        method,
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) throw await this.failure(res);
      return (await res.json()) as T;
    } catch (err) {
      log.error("agent call failed", { path, error: String(err) });
      throw err;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
