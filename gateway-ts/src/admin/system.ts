import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { log } from "../logger.js";

const execFileAsync = promisify(execFile);

export class ServiceController {
  private readonly controlsEnabled = process.env.ENABLE_DOCKER_CONTROLS === "true";
  private readonly allowed = new Set(["nonebot", "napcat", "agent-py", "gateway"]);

  available(): boolean {
    return !!process.env.ENABLE_DOCKER_CONTROLS || process.platform !== "win32";
  }

  async probe(url: string, timeoutMs = 2500): Promise<boolean> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async nonebotStatus(url: string): Promise<{ reachable: boolean; connected?: boolean; error?: string }> {
    try {
      const response = await fetch(`${url.replace(/\/$/, "")}/onebot/health`, {
        signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) return { reachable: false, error: `HTTP ${response.status}` };
      const body = await response.json() as { onebot_connected?: boolean };
      return { reachable: true, connected: !!body.onebot_connected };
    } catch {
      return { reachable: false, error: "无法连接 NoneBot 健康检查接口" };
    }
  }

  async containers(): Promise<Array<Record<string, unknown>>> {
    const rows: Array<Record<string, unknown>> = [];
    for (const service of this.allowed) {
      try {
        const { stdout } = await this.docker(["inspect", this.containerName(service)]);
        const item = JSON.parse(stdout)[0];
        rows.push({
          Service: service,
          State: item.State?.Status || "unknown",
          Status: item.State?.Running ? "running" : item.State?.Status || "unknown",
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/No such (object|container)/i.test(message)) throw new Error("无法读取 Docker 状态，请检查 Docker CLI、socket 和访问权限");
        rows.push({ Service: service, State: "not_found", Status: "container not found" });
      }
    }
    return rows;
  }

  async control(service: string, action: "start" | "stop" | "restart"): Promise<string> {
    if (!this.controlsEnabled) throw new Error("Docker 服务控制未启用，请设置 ENABLE_DOCKER_CONTROLS=true");
    if (!this.allowed.has(service)) throw new Error("不允许操作该服务");
    if (service === "gateway" && action !== "start") {
      throw new Error("不能从管理台停止或重启 Gateway 自身，请使用 docker compose 命令");
    }
    const { stdout } = await this.docker([action, this.containerName(service)], 35_000);
    return stdout.trim();
  }

  async logs(service: string): Promise<string> {
    if (!this.allowed.has(service)) throw new Error("不允许查看该服务日志");
    const { stdout, stderr } = await this.docker(["logs", "--tail=120", this.containerName(service)], 10_000);
    return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
  }

  private containerName(service: string): string {
    const name = service === "agent-py" ? "agent" : service;
    return (process.env.DOCKER_CONTAINER_PREFIX || "agent-qq-") + name;
  }

  private async docker(args: string[], timeoutMs = 12_000): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync("docker", args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
  }
}
