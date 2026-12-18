import type { AgentClient } from "./agentclient.js";
import type { GatewayConfig } from "./config.js";
import { log } from "./logger.js";

export interface AgentHeartbeatConfig {
  interval_seconds: number;
  failure_threshold: number;
}

export type AgentHeartbeatState = "starting" | "healthy" | "unhealthy";

export interface AgentHeartbeatStatus {
  status: AgentHeartbeatState;
  running: boolean;
  interval_seconds: number;
  failure_threshold: number;
  consecutive_failures: number;
  last_checked_at: number | null;
  last_healthy_at: number | null;
  last_error: string | null;
}

/**
 * Polls agent-py so the gateway notices a crashed or hung process even when
 * no QQ message is being processed.
 */
export class AgentHeartbeat {
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  private state: AgentHeartbeatState = "starting";
  private intervalMs: number;
  private failureThreshold: number;
  private consecutiveFailures = 0;
  private lastCheckedAt: number | null = null;
  private lastHealthyAt: number | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly agent: AgentClient,
    config: Pick<GatewayConfig, "agent">,
  ) {
    const heartbeat = config.agent.heartbeat;
    this.intervalMs = (heartbeat?.interval_seconds ?? 5) * 1000;
    this.failureThreshold = heartbeat?.failure_threshold ?? 3;
  }

  update(config: Pick<GatewayConfig, "agent">): void {
    const previousIntervalMs = this.intervalMs;
    this.readConfig(config);
    if (!this.timer || this.intervalMs === previousIntervalMs) return;

    clearInterval(this.timer);
    this.timer = setInterval(() => void this.check(), this.intervalMs);
    this.timer.unref?.();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.intervalMs);
    this.timer.unref?.();
    void this.check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): AgentHeartbeatStatus {
    return {
      status: this.state,
      running: this.state === "healthy",
      interval_seconds: Math.round(this.intervalMs / 1000),
      failure_threshold: this.failureThreshold,
      consecutive_failures: this.consecutiveFailures,
      last_checked_at: this.lastCheckedAt,
      last_healthy_at: this.lastHealthyAt,
      last_error: this.lastError,
    };
  }

  async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      const health = await this.agent.health(this.intervalMs);
      if (health.ok === false) throw new Error("agent health returned ok:false");
      this.recordSuccess();
    } catch (err) {
      this.recordFailure(err);
    } finally {
      this.checking = false;
    }
  }

  private readConfig(config: Pick<GatewayConfig, "agent">): void {
    const heartbeat = config.agent.heartbeat;
    this.intervalMs = (heartbeat?.interval_seconds ?? 5) * 1000;
    this.failureThreshold = heartbeat?.failure_threshold ?? 3;
  }

  private recordSuccess(): void {
    const wasUnhealthy = this.state === "unhealthy";
    this.state = "healthy";
    this.consecutiveFailures = 0;
    this.lastCheckedAt = Date.now();
    this.lastHealthyAt = this.lastCheckedAt;
    this.lastError = null;
    if (wasUnhealthy) {
      log.warn("agent heartbeat recovered", { ...this.status() });
    }
  }

  private recordFailure(err: unknown): void {
    this.consecutiveFailures += 1;
    this.lastCheckedAt = Date.now();
    this.lastError = String(err);

    if (this.consecutiveFailures < this.failureThreshold) {
      log.debug("agent heartbeat failed", this.failureFields());
      return;
    }

    if (this.state !== "unhealthy") {
      this.state = "unhealthy";
      log.error("agent heartbeat lost", this.failureFields());
    }
  }

  private failureFields(): Record<string, unknown> {
    return {
      consecutive_failures: this.consecutiveFailures,
      failure_threshold: this.failureThreshold,
      error: this.lastError,
    };
  }
}
