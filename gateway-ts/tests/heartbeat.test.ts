import { describe, expect, it, vi } from "vitest";
import type { AgentClient } from "../src/agentclient.js";
import { AgentHeartbeat } from "../src/heartbeat.js";

function config(heartbeat?: { interval_seconds: number; failure_threshold: number }) {
  return {
    agent: {
      base_url: "http://127.0.0.1:8000",
      timeout_ms: 1000,
      auth_token: "",
      heartbeat,
    },
  };
}

function client(
  health: (timeoutMs?: number) => Promise<Record<string, unknown>>,
) {
  return { health: vi.fn(health) } as unknown as AgentClient;
}

describe("AgentHeartbeat", () => {
  it("becomes healthy after the first successful probe", async () => {
    const heartbeat = new AgentHeartbeat(client(async () => ({ ok: true })), config());
    await heartbeat.check();

    expect(heartbeat.status()).toMatchObject({
      status: "healthy",
      running: true,
      consecutive_failures: 0,
      last_error: null,
    });
  });

  it("requires consecutive failures before reporting unhealthy", async () => {
    const heartbeat = new AgentHeartbeat(
      client(async () => {
        throw new Error("connection refused");
      }),
      config({ interval_seconds: 5, failure_threshold: 3 }),
    );

    await heartbeat.check();
    expect(heartbeat.status().status).toBe("starting");

    await heartbeat.check();
    expect(heartbeat.status()).toMatchObject({
      status: "starting",
      consecutive_failures: 2,
    });

    await heartbeat.check();
    expect(heartbeat.status()).toMatchObject({
      status: "unhealthy",
      running: false,
      consecutive_failures: 3,
      last_error: "Error: connection refused",
    });
  });

  it("recovers on the first successful probe after an outage", async () => {
    let healthy = true;
    const health = vi.fn(async () => {
      if (!healthy) throw new Error("down");
      return { ok: true };
    });
    const heartbeat = new AgentHeartbeat(client(health), config({
      interval_seconds: 5,
      failure_threshold: 2,
    }));

    await heartbeat.check();
    healthy = false;
    await heartbeat.check();
    await heartbeat.check();
    expect(heartbeat.status().status).toBe("unhealthy");

    healthy = true;
    await heartbeat.check();
    expect(heartbeat.status()).toMatchObject({
      status: "healthy",
      running: true,
      consecutive_failures: 0,
      last_error: null,
    });
  });

  it("applies a heartbeat interval update", () => {
    const heartbeat = new AgentHeartbeat(client(async () => ({ ok: true })), config({
      interval_seconds: 5,
      failure_threshold: 3,
    }));

    heartbeat.update(config({ interval_seconds: 15, failure_threshold: 4 }));

    expect(heartbeat.status()).toMatchObject({
      interval_seconds: 15,
      failure_threshold: 4,
    });
  });
});
