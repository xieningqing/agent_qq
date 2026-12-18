import { log } from "../logger.js";
import type { GatewayConfig } from "../config.js";
import { classifyActionResponse, classifyTransportError } from "../delivery.js";
import type { DeliveryResult } from "../types.js";

export type NonebotConfig = NonNullable<GatewayConfig["nonebot"]>;

export interface OneBotTransport {
  readonly connected: boolean;
  call(action: string, params: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  loginInfo(): Promise<{ user_id: string; nickname: string } | null>;
  sendPrivate(userId: string, text: string, imageUrl?: string): Promise<string | null>;
  sendPrivateFile(userId: string, file: string, name?: string): Promise<boolean>;
  sendGroup(groupId: string, text: string, atUserId?: string, imageUrl?: string): Promise<string | null>;
  sendGroupFile(groupId: string, file: string, name?: string, folder?: string): Promise<boolean>;
  markEvent?(): void;
  update?(config: NonebotConfig): void;
  stop(): Promise<void>;
}

export class NoneBotTransport implements OneBotTransport {
  private lastEventAt = 0;
  private lastHeartbeatAt = 0;
  private heartbeatConnected = false;
  private heartbeatLogin: { user_id: string; nickname: string } | null = null;
  private lastDelivery: DeliveryResult | null = null;

  constructor(private config: NonebotConfig) {}

  update(config: NonebotConfig): void {
    this.config = config;
  }

  get connected(): boolean {
    return this.heartbeatConnected && Date.now() - this.lastHeartbeatAt < 35_000;
  }

  lastResult(): DeliveryResult | null {
    return this.lastDelivery;
  }

  markEvent(): void {
    this.lastEventAt = Date.now();
  }

  markHeartbeat(connected: boolean, login?: { user_id: string; nickname: string } | null): void {
    this.lastHeartbeatAt = Date.now();
    this.heartbeatConnected = connected;
    this.heartbeatLogin = connected ? login ?? null : null;
  }

  async call(action: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.config.url.replace(/\/$/, "")}/onebot/action`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.config.token}`,
        },
        body: JSON.stringify({ action, params }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`nonebot http ${res.status}`);
      const body = await res.json() as { ok?: boolean; error?: string; data?: any };
      if (body.ok === false || body.error) throw new Error(body.error || "nonebot action failed");
      return { status: "ok", retcode: 0, data: body.data };
    } finally {
      clearTimeout(timer);
    }
  }

  async loginInfo(): Promise<{ user_id: string; nickname: string } | null> {
    if (this.heartbeatLogin) return this.heartbeatLogin;
    const res = await this.call("get_login_info", {});
    const data = res?.data;
    if (!data || data.user_id === undefined || data.user_id === null) return null;
    return { user_id: String(data.user_id), nickname: String(data.nickname ?? "") };
  }

  async sendPrivate(userId: string, text: string, imageUrl?: string): Promise<string | null> {
    const message = imageUrl
      ? [{ type: "text", data: { text } }, { type: "image", data: { file: imageUrl } }]
      : text;
    const result = await this.track("send_private_msg", `dm:${userId}`, async () => {
      const res = await this.call("send_private_msg", { user_id: Number(userId), message });
      return classifyActionResponse("send_private_msg", `dm:${userId}`, res);
    });
    return result.status === "confirmed" ? result.message_id ?? null : null;
  }

  async sendPrivateFile(userId: string, file: string, name?: string): Promise<boolean> {
    const result = await this.track("upload_private_file", `dm:${userId}`, async () => {
      const res = await this.call("upload_private_file", {
        user_id: Number(userId), file, ...(name ? { name } : {}),
      });
      return classifyActionResponse("upload_private_file", `dm:${userId}`, res);
    });
    return result.status === "confirmed";
  }

  async sendGroup(groupId: string, text: string, atUserId?: string, imageUrl?: string): Promise<string | null> {
    // QQ renders the at segment directly against the next text segment, so
    // keep one space between the mention and the reply text.
    const body = atUserId && text && !/^\s/.test(text) ? ` ${text}` : text;
    const message = [
      ...(atUserId ? [{ type: "at", data: { qq: atUserId } }] : []),
      ...(imageUrl ? [{ type: "image", data: { file: imageUrl } }] : []),
      { type: "text", data: { text: body } },
    ];
    const result = await this.track("send_group_msg", `group:${groupId}`, async () => {
      const res = await this.call("send_group_msg", { group_id: Number(groupId), message });
      return classifyActionResponse("send_group_msg", `group:${groupId}`, res);
    });
    return result.status === "confirmed" ? result.message_id ?? null : null;
  }

  async sendGroupFile(groupId: string, file: string, name?: string, folder = ""): Promise<boolean> {
    const result = await this.track("upload_group_file", `group:${groupId}`, async () => {
      const res = await this.call("upload_group_file", {
        group_id: Number(groupId), file, folder, ...(name ? { name } : {}),
      });
      return classifyActionResponse("upload_group_file", `group:${groupId}`, res);
    });
    return result.status === "confirmed";
  }

  async stop(): Promise<void> {
    this.lastEventAt = 0;
    this.lastHeartbeatAt = 0;
    this.heartbeatConnected = false;
    this.heartbeatLogin = null;
  }

  private async track(action: string, target: string, run: () => Promise<DeliveryResult>): Promise<DeliveryResult> {
    try {
      const result = await run();
      this.lastDelivery = result;
      return result;
    } catch (err) {
      const result = classifyTransportError(action, target, err);
      this.lastDelivery = result;
      return result;
    }
  }
}
